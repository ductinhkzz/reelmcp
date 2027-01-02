import type {
  AuditFinding,
  CapabilitiesSnapshot,
  McpAuditReport,
  McpLockCheckReport,
  McpLockEntry,
  McpLockfileV1,
  ServerAuditSummary,
  ServerLockCheckResult,
  Sha256Hex,
  ToolTokenBreakdown,
} from '@ghost-alpha/reelmcp-contracts';
import { canonicalJson } from './canonical.js';
import type { CryptoPrfPort } from './ports.js';
import {
  detectPoisoningIndicator,
  diffCapabilities,
  estimateCapabilitiesTokens,
  estimateToolTokens,
  type DiffOptions,
} from './schema-differ.js';

export type AuditServerInput =
  | {
      readonly ok: true;
      readonly name: string;
      readonly transport: 'stdio' | 'streamable-http';
      readonly serverInfo: { readonly name: string; readonly version: string };
      readonly capabilitiesSnapshot: CapabilitiesSnapshot;
    }
  | {
      readonly ok: false;
      readonly name: string;
      readonly transport: 'stdio' | 'streamable-http';
      readonly error: string;
    };

export interface AuditOptions {
  readonly maxTotalTokens?: number;
  readonly maxToolTokens?: number;
  readonly crypto?: CryptoPrfPort;
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

const UTF8_ENCODER = new TextEncoder();

/** Computes a deterministic SHA-256 digest over canonicalized MCP capabilities. */
function computeCapabilitiesDigest(
  snapshot: CapabilitiesSnapshot,
  crypto: CryptoPrfPort,
): Sha256Hex {
  return crypto.sha256Hex(UTF8_ENCODER.encode(canonicalJson(snapshot)));
}

/**
 * Audits one or more live MCP capability snapshots completely offline:
 * - Ranks tools by upfront context-window token cost
 * - Detects cross-server tool-name shadowing collisions
 * - Scans tool/resource/prompt descriptions for rug-pull / prompt-injection patterns
 * - Flags missing `readOnlyHint`/`destructiveHint`/`effectHint` safety annotations
 * - Checks optional total and per-tool context token budgets
 */
export function auditCapabilities(
  inputs: readonly AuditServerInput[],
  options: AuditOptions = {},
): McpAuditReport {
  const servers: ServerAuditSummary[] = [];
  const topTools: ToolTokenBreakdown[] = [];
  const findings: AuditFinding[] = [];
  const toolOwners = new Map<string, string[]>();
  let totalEstimatedTokens = 0;

  for (const input of inputs) {
    if (!input.ok) {
      servers.push({
        name: input.name,
        transport: input.transport,
        serverInfo: { name: input.name, version: 'unknown' },
        toolCount: 0,
        resourceCount: 0,
        promptCount: 0,
        estimatedTokens: 0,
        error: input.error,
      });
      findings.push({
        severity: 'high',
        kind: 'server-error',
        server: input.name,
        message: input.error,
      });
      continue;
    }

    const snap = input.capabilitiesSnapshot;
    const estTokens = estimateCapabilitiesTokens(snap);
    totalEstimatedTokens += estTokens;
    const digest =
      options.crypto !== undefined ? computeCapabilitiesDigest(snap, options.crypto) : undefined;

    servers.push({
      name: input.name,
      transport: input.transport,
      serverInfo: input.serverInfo,
      toolCount: snap.tools.length,
      resourceCount: snap.resources.length,
      promptCount: snap.prompts.length,
      estimatedTokens: estTokens,
      ...(digest !== undefined ? { capabilityDigest: digest } : {}),
    });

    for (const tool of snap.tools) {
      const hasReadOnlyHint = tool.annotations?.readOnlyHint !== undefined;
      const hasDestructiveHint = tool.annotations?.destructiveHint !== undefined;
      const effectHint = tool.annotations?.effectHint;
      const toolTokens = estimateToolTokens(tool);
      topTools.push({
        server: input.name,
        tool: tool.name,
        estimatedTokens: toolTokens,
        hasReadOnlyHint,
        hasDestructiveHint,
        ...(effectHint !== undefined ? { effectHint } : {}),
      });

      if (options.maxToolTokens !== undefined && toolTokens > options.maxToolTokens) {
        findings.push({
          severity: 'high',
          kind: 'tool-token-budget-exceeded',
          server: input.name,
          tool: tool.name,
          message: `Tool "${tool.name}" upfront context tokens (${toolTokens}) exceed per-tool budget (${options.maxToolTokens})`,
        });
      }

      let owners = toolOwners.get(tool.name);
      if (owners === undefined) {
        owners = [];
        toolOwners.set(tool.name, owners);
      }
      if (!owners.includes(input.name)) owners.push(input.name);

      if (tool.description !== undefined) {
        const indicator = detectPoisoningIndicator(tool.description);
        if (indicator !== null) {
          findings.push({
            severity: 'high',
            kind: 'poisoning-indicator',
            server: input.name,
            tool: tool.name,
            message: `Tool description contains suspicious ${indicator}`,
          });
        }
      }
      if (!hasReadOnlyHint && !hasDestructiveHint && effectHint === undefined) {
        findings.push({
          severity: 'low',
          kind: 'missing-annotations',
          server: input.name,
          tool: tool.name,
          message: 'Tool is missing readOnlyHint/destructiveHint/effectHint annotations',
        });
      }
    }

    for (const resource of snap.resources) {
      if (resource.description !== undefined) {
        const indicator = detectPoisoningIndicator(resource.description);
        if (indicator !== null) {
          findings.push({
            severity: 'high',
            kind: 'poisoning-indicator',
            server: input.name,
            tool: resource.uri,
            message: `Resource description contains suspicious ${indicator}`,
          });
        }
      }
    }

    for (const prompt of snap.prompts) {
      if (prompt.description !== undefined) {
        const indicator = detectPoisoningIndicator(prompt.description);
        if (indicator !== null) {
          findings.push({
            severity: 'high',
            kind: 'poisoning-indicator',
            server: input.name,
            tool: prompt.name,
            message: `Prompt description contains suspicious ${indicator}`,
          });
        }
      }
    }
  }

  for (const [toolName, owners] of toolOwners.entries()) {
    if (owners.length > 1) {
      const sortedOwners = [...owners].toSorted(compareStrings);
      findings.push({
        severity: 'high',
        kind: 'tool-shadowing',
        server: sortedOwners.join(', '),
        tool: toolName,
        message: `Tool "${toolName}" is exposed by multiple servers (${sortedOwners.join(', ')}) — risk of shadowing/routing collision`,
      });
    }
  }

  if (options.maxTotalTokens !== undefined && totalEstimatedTokens > options.maxTotalTokens) {
    findings.push({
      severity: 'high',
      kind: 'token-budget-exceeded',
      server: '*',
      message: `Total upfront context tokens (${totalEstimatedTokens}) exceed budget (${options.maxTotalTokens})`,
    });
  }

  servers.sort((a, b) => b.estimatedTokens - a.estimatedTokens || compareStrings(a.name, b.name));
  topTools.sort(
    (a, b) =>
      b.estimatedTokens - a.estimatedTokens ||
      compareStrings(a.server, b.server) ||
      compareStrings(a.tool, b.tool),
  );
  const severityRank = { high: 0, medium: 1, low: 2 } as const;
  findings.sort(
    (a, b) =>
      severityRank[a.severity] - severityRank[b.severity] ||
      compareStrings(a.kind, b.kind) ||
      compareStrings(a.server, b.server) ||
      compareStrings(a.tool ?? '', b.tool ?? ''),
  );

  const hasHigh = findings.some((f) => f.severity === 'high');
  return {
    passed: !hasHigh,
    totalEstimatedTokens,
    ...(options.maxTotalTokens !== undefined ? { maxTotalTokens: options.maxTotalTokens } : {}),
    ...(options.maxToolTokens !== undefined ? { maxToolTokens: options.maxToolTokens } : {}),
    servers,
    topTools,
    findings,
  };
}

/** Builds a deterministic `reelmcp.lock.json` v1.0 pinning every server's schema & digest. */
export function buildMcpLockfile(
  inputs: readonly AuditServerInput[],
  crypto: CryptoPrfPort,
): McpLockfileV1 {
  const entries: [string, McpLockEntry][] = [];
  for (const input of inputs) {
    if (!input.ok) {
      throw new Error(`Cannot lock server "${input.name}": ${input.error}`);
    }
    const snap = input.capabilitiesSnapshot;
    const entry: McpLockEntry = {
      name: input.name,
      transport: input.transport,
      serverInfo: input.serverInfo,
      capabilityDigest: computeCapabilitiesDigest(snap, crypto),
      estimatedTokens: estimateCapabilitiesTokens(snap),
      toolCount: snap.tools.length,
      resourceCount: snap.resources.length,
      promptCount: snap.prompts.length,
      capabilitiesSnapshot: snap,
    };
    entries.push([input.name, entry]);
  }
  entries.sort(([a], [b]) => compareStrings(a, b));
  return {
    lockfileVersion: '1.0',
    servers: Object.fromEntries(entries),
  };
}

/**
 * Verifies live MCP server snapshots against a pinned `reelmcp.lock.json` v1.0 lockfile.
 * Fast-paths unchanged servers by SHA-256 digest and runs full RFC-6901 schema + token +
 * description diffing only when drift occurs.
 */
export function checkMcpLockfile(
  lockfile: McpLockfileV1,
  liveInputs: readonly AuditServerInput[],
  crypto: CryptoPrfPort,
  options: DiffOptions = {},
): McpLockCheckReport {
  const liveMap = new Map(liveInputs.map((i) => [i.name, i]));
  const allNames = [...new Set([...Object.keys(lockfile.servers), ...liveMap.keys()])].toSorted(
    compareStrings,
  );

  const results: ServerLockCheckResult[] = [];
  let totalTokenDelta = 0;
  let breakingCount = 0;

  for (const name of allNames) {
    const locked = Object.hasOwn(lockfile.servers, name) ? lockfile.servers[name] : undefined;
    const live = liveMap.get(name);

    if (locked === undefined && live !== undefined) {
      if (!live.ok) {
        breakingCount += 1;
        results.push({
          name,
          status: 'error',
          tokenDelta: 0,
          breakingCount: 1,
          error: live.error,
        });
        continue;
      }
      const tokens = estimateCapabilitiesTokens(live.capabilitiesSnapshot);
      totalTokenDelta += tokens;
      results.push({
        name,
        status: 'added',
        candidateDigest: computeCapabilitiesDigest(live.capabilitiesSnapshot, crypto),
        tokenDelta: tokens,
        breakingCount: 0,
      });
      continue;
    }

    if (locked !== undefined && live === undefined) {
      breakingCount += 1;
      totalTokenDelta -= locked.estimatedTokens;
      results.push({
        name,
        status: 'missing',
        baseDigest: locked.capabilityDigest,
        tokenDelta: -locked.estimatedTokens,
        breakingCount: 1,
        error: `Locked server "${name}" was not discovered or supplied during check`,
      });
      continue;
    }

    if (locked === undefined || live === undefined) continue;

    if (!live.ok) {
      breakingCount += 1;
      results.push({
        name,
        status: 'error',
        baseDigest: locked.capabilityDigest,
        tokenDelta: 0,
        breakingCount: 1,
        error: live.error,
      });
      continue;
    }

    const candDigest = computeCapabilitiesDigest(live.capabilitiesSnapshot, crypto);
    if (candDigest === locked.capabilityDigest) {
      results.push({
        name,
        status: 'unchanged',
        baseDigest: locked.capabilityDigest,
        candidateDigest: candDigest,
        tokenDelta: 0,
        breakingCount: 0,
      });
      continue;
    }

    const diffReport = diffCapabilities(
      locked.capabilitiesSnapshot,
      live.capabilitiesSnapshot,
      options,
    );
    const tokenDelta = diffReport.tokenBudget?.deltaTokens ?? 0;
    totalTokenDelta += tokenDelta;
    breakingCount += diffReport.breakingCount;
    results.push({
      name,
      status: diffReport.hasBreaking ? 'breaking' : 'changed',
      baseDigest: locked.capabilityDigest,
      candidateDigest: candDigest,
      tokenDelta,
      breakingCount: diffReport.breakingCount,
      diffReport,
    });
  }

  return {
    passed: breakingCount === 0,
    hasBreaking: breakingCount > 0,
    breakingCount,
    totalTokenDelta,
    servers: results,
  };
}

export function formatAuditText(report: McpAuditReport): string {
  const status = report.passed ? 'PASS' : 'FAIL';
  const budgetParts: string[] = [];
  if (report.maxTotalTokens !== undefined) {
    budgetParts.push(`budget ${report.maxTotalTokens}`);
  }
  if (report.maxToolTokens !== undefined) {
    budgetParts.push(`per-tool max ${report.maxToolTokens}`);
  }
  const budgetNote = budgetParts.length > 0 ? ` / ${budgetParts.join(', ')}` : '';
  const lines: string[] = [
    `ReelMCP Audit — ${status} (${report.totalEstimatedTokens} est. upfront tokens${budgetNote})`,
    '────────────────────────────────────────────────────────────────────────',
    '',
    'Servers:',
  ];
  for (const s of report.servers) {
    if (s.error !== undefined) {
      lines.push(`  - ${s.name} (${s.transport}): ERROR — ${s.error}`);
    } else {
      lines.push(
        `  - ${s.name} (${s.transport}): ${s.estimatedTokens} tokens | ${s.toolCount} tools, ${s.resourceCount} resources, ${s.promptCount} prompts`,
      );
    }
  }

  if (report.topTools.length > 0) {
    lines.push('', 'Top Context-Heavy Tools:');
    for (const t of report.topTools.slice(0, 15)) {
      const hintTag =
        t.hasReadOnlyHint || t.hasDestructiveHint || t.effectHint !== undefined
          ? 'annotated'
          : 'no-hints';
      lines.push(`  - ${t.server}.${t.tool}: ${t.estimatedTokens} tokens [${hintTag}]`);
    }
  }

  if (report.findings.length > 0) {
    lines.push('', `Findings (${report.findings.length}):`);
    for (const f of report.findings) {
      const scope = f.tool !== undefined ? `${f.server}.${f.tool}` : f.server;
      lines.push(`  [${f.severity.toUpperCase()}] ${f.kind} (${scope}): ${f.message}`);
    }
  } else {
    lines.push('', 'No security or budget findings.');
  }

  return `${lines.join('\n')}\n`;
}

export function formatAuditMarkdown(report: McpAuditReport): string {
  const status = report.passed ? 'PASS' : 'FAIL';
  const lines: string[] = [
    `### ReelMCP Audit — ${status}`,
    '',
    `- **Total Upfront Tokens:** \`${report.totalEstimatedTokens}\`${report.maxTotalTokens !== undefined ? ` (budget: \`${report.maxTotalTokens}\`)` : ''}`,
    ...(report.maxToolTokens !== undefined
      ? [`- **Per-Tool Token Budget:** \`${report.maxToolTokens}\``]
      : []),
    `- **Servers Audited:** ${report.servers.length}`,
    `- **High-Severity Findings:** ${report.findings.filter((f) => f.severity === 'high').length}`,
    '',
    '| Server | Transport | Tools | Est. Tokens | Status |',
    '| :--- | :--- | :---: | :---: | :---: |',
  ];
  for (const s of report.servers) {
    lines.push(
      `| \`${s.name}\` | \`${s.transport}\` | ${s.toolCount} | ${s.estimatedTokens} | ${s.error !== undefined ? 'ERROR' : 'OK'} |`,
    );
  }
  if (report.topTools.length > 0) {
    lines.push('', '#### Context Token Leaderboard (Top 10)', '');
    lines.push('| Server | Tool | Est. Tokens | Hints |');
    lines.push('| :--- | :--- | :---: | :---: |');
    for (const t of report.topTools.slice(0, 10)) {
      lines.push(
        `| \`${t.server}\` | \`${t.tool}\` | ${t.estimatedTokens} | ${t.hasReadOnlyHint || t.hasDestructiveHint || t.effectHint !== undefined ? 'yes' : 'missing'} |`,
      );
    }
  }
  const highFindings = report.findings.filter((f) => f.severity === 'high');
  if (highFindings.length > 0) {
    lines.push('', '#### High-Severity Findings', '');
    for (const f of highFindings) {
      const scope = f.tool !== undefined ? `${f.server}.${f.tool}` : f.server;
      lines.push(`- **\`${f.kind}\`** (\`${scope}\`): ${f.message}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function formatLockCheckText(report: McpLockCheckReport): string {
  const status = report.passed ? 'PASS' : 'FAIL';
  const sign = report.totalTokenDelta > 0 ? '+' : '';
  const lines: string[] = [
    `ReelMCP Lockfile Check — ${status} (${report.breakingCount} breaking, token delta ${sign}${report.totalTokenDelta})`,
    '────────────────────────────────────────────────────────────────────────',
  ];
  for (const s of report.servers) {
    const sSign = s.tokenDelta > 0 ? '+' : '';
    const extra =
      s.error !== undefined
        ? ` — ${s.error}`
        : s.breakingCount > 0
          ? ` (${s.breakingCount} breaking)`
          : '';
    lines.push(
      `  [${s.status.toUpperCase()}] ${s.name}: token delta ${sSign}${s.tokenDelta}${extra}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

export function formatLockCheckMarkdown(report: McpLockCheckReport): string {
  const status = report.passed ? 'PASS' : 'FAIL';
  const sign = report.totalTokenDelta > 0 ? '+' : '';
  const lines: string[] = [
    `### ReelMCP Lockfile Check — ${status}`,
    '',
    `- **Breaking Changes:** ${report.breakingCount}`,
    `- **Total Token Delta:** \`${sign}${report.totalTokenDelta}\``,
    '',
    '| Server | Status | Token Delta | Breaking | Details |',
    '| :--- | :---: | :---: | :---: | :--- |',
  ];
  for (const s of report.servers) {
    const sSign = s.tokenDelta > 0 ? '+' : '';
    const detail =
      s.error !== undefined
        ? s.error.replaceAll('|', '\\|')
        : s.diffReport !== undefined
          ? `${s.diffReport.changes.length} diff item(s)`
          : s.status;
    lines.push(
      `| \`${s.name}\` | \`${s.status}\` | ${sSign}${s.tokenDelta} | ${s.breakingCount} | ${detail} |`,
    );
  }
  return `${lines.join('\n')}\n`;
}
