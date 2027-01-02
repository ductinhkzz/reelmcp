import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseMcpLockfileV1, type McpLockfileV1 } from '@ghost-alpha/reelmcp-contracts';
import { canonicalJsonPretty } from '@ghost-alpha/reelmcp-core';

export type DiscoveredMcpServer =
  | {
      readonly name: string;
      readonly sourceFile: string;
      readonly transport: 'stdio';
      readonly command: string;
      readonly args: readonly string[];
      readonly env?: Readonly<Record<string, string>>;
    }
  | {
      readonly name: string;
      readonly sourceFile: string;
      readonly transport: 'streamable-http';
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>>;
    };

export interface DiscoverMcpOptions {
  readonly cwd?: string;
  readonly configPath?: string;
  readonly includeGlobal?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function expandEnvPlaceholders(
  raw: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  return raw.replaceAll(/\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, varName: string) => {
    const val = env[varName];
    return val !== undefined ? val : '';
  });
}

function expandStringMap(
  raw: unknown,
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (typeof v === 'string') {
      out[k] = expandEnvPlaceholders(v, env);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseServerMapFromFile(
  filePath: string,
  env: Readonly<Record<string, string | undefined>>,
): DiscoveredMcpServer[] {
  const rawText = readFileSync(filePath, 'utf8');
  const parsed: unknown = JSON.parse(rawText);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return [];
  }
  const root = parsed as Record<string, unknown>;
  const container =
    typeof root['mcpServers'] === 'object' && root['mcpServers'] !== null
      ? (root['mcpServers'] as Record<string, unknown>)
      : typeof root['servers'] === 'object' && root['servers'] !== null
        ? (root['servers'] as Record<string, unknown>)
        : null;
  if (container === null) return [];

  const servers: DiscoveredMcpServer[] = [];
  for (const [name, entry] of Object.entries(container)) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const url = typeof obj['url'] === 'string' ? expandEnvPlaceholders(obj['url'], env) : undefined;
    if (url !== undefined && (url.startsWith('http://') || url.startsWith('https://'))) {
      const headers = expandStringMap(obj['headers'], env);
      servers.push({
        name,
        sourceFile: filePath,
        transport: 'streamable-http',
        url,
        ...(headers !== undefined ? { headers } : {}),
      });
      continue;
    }

    const command =
      typeof obj['command'] === 'string' ? expandEnvPlaceholders(obj['command'], env) : undefined;
    if (command === undefined || command.length === 0) continue;
    const rawArgs = Array.isArray(obj['args']) ? obj['args'] : [];
    const args = rawArgs
      .filter((a): a is string => typeof a === 'string')
      .map((a) => expandEnvPlaceholders(a, env));
    const serverEnv = expandStringMap(obj['env'], env);
    servers.push({
      name,
      sourceFile: filePath,
      transport: 'stdio',
      command,
      args,
      ...(serverEnv !== undefined ? { env: serverEnv } : {}),
    });
  }
  return servers;
}

/**
 * Discovers MCP server definitions from project-local IDE configs (`.mcp.json`,
 * `.cursor/mcp.json`, `.vscode/mcp.json`), and optionally global configs when
 * `includeGlobal: true`. Earlier files take precedence on duplicate server names.
 */
export function discoverMcpServers(options: DiscoverMcpOptions = {}): DiscoveredMcpServer[] {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;

  const candidateFiles: string[] = [];
  if (options.configPath !== undefined) {
    const abs = resolve(options.configPath);
    if (!existsSync(abs)) {
      throw new Error(`MCP config file not found: ${options.configPath}`);
    }
    candidateFiles.push(abs);
  } else {
    candidateFiles.push(
      join(cwd, '.mcp.json'),
      join(cwd, '.cursor', 'mcp.json'),
      join(cwd, '.vscode', 'mcp.json'),
    );
    if (options.includeGlobal === true) {
      const home = homedir();
      candidateFiles.push(
        join(home, '.cursor', 'mcp.json'),
        join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
        join(home, '.config', 'Claude', 'claude_desktop_config.json'),
      );
    }
  }

  const seen = new Set<string>();
  const discovered: DiscoveredMcpServer[] = [];

  for (const file of candidateFiles) {
    if (!existsSync(file)) continue;
    for (const server of parseServerMapFromFile(file, env)) {
      if (seen.has(server.name)) continue;
      seen.add(server.name);
      discovered.push(server);
    }
  }

  return discovered;
}

/** Atomically writes a canonical `reelmcp.lock.json` file with mode `0o644` (zero secrets). */
export async function writeLockfileAtomic(
  filePath: string,
  lockfile: McpLockfileV1,
): Promise<void> {
  const abs = resolve(filePath);
  await mkdir(dirname(abs), { recursive: true });
  const tempPath = `${abs}.tmp-${randomBytes(6).toString('hex')}`;
  const payload = `${canonicalJsonPretty(lockfile)}\n`;
  try {
    await writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o644 });
    await rename(tempPath, abs);
  } catch (err) {
    await rm(tempPath, { force: true });
    throw err;
  }
}

/** Reads and Zod-validates a `reelmcp.lock.json` v1.0 file. */
export function readLockfile(filePath: string): McpLockfileV1 {
  const abs = resolve(filePath);
  if (!existsSync(abs)) {
    throw new Error(`Lockfile not found: ${filePath}`);
  }
  const parsed: unknown = JSON.parse(readFileSync(abs, 'utf8'));
  const result = parseMcpLockfileV1(parsed);
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}
