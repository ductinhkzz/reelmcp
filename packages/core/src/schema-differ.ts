import type {
  CapabilitiesSnapshot,
  DiffSeverity,
  McpPromptDefinition,
  McpResourceDefinition,
  McpTapeV1,
  McpToolDefinition,
  SchemaDiffChange,
  SchemaDiffReport,
} from '@ghost-alpha/mcp-replay-contracts';

type SchemaRecord = Readonly<Record<string, unknown>>;
type Polarity = 'input' | 'output';

interface CompareTask {
  readonly baseNode: SchemaRecord;
  readonly candNode: SchemaRecord;
  readonly basePtr: string;
  readonly candPtr: string;
  readonly path: string;
  readonly polarity: Polarity;
}

function isRecord(value: unknown): value is SchemaRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function indexDefs(root: SchemaRecord): ReadonlyMap<string, SchemaRecord> {
  const defs = new Map<string, SchemaRecord>();
  for (const containerKey of ['$defs', 'definitions'] as const) {
    const raw = root[containerKey];
    if (!isRecord(raw)) continue;
    for (const key of Object.keys(raw)) {
      const def = raw[key];
      if (isRecord(def)) {
        defs.set(`#/${containerKey}/${key}`, def);
      }
    }
  }
  return defs;
}

function resolveRef(
  node: SchemaRecord,
  ptr: string,
  defs: ReadonlyMap<string, SchemaRecord>,
): { readonly node: SchemaRecord; readonly ptr: string } {
  let current = node;
  let currentPtr = ptr;
  const seen = new Set<string>();

  while (typeof current['$ref'] === 'string') {
    const ref = current['$ref'];
    if (seen.has(ref)) break;
    seen.add(ref);
    const target = defs.get(ref);
    if (target === undefined) break;
    current = target;
    currentPtr = ref;
  }

  return { node: current, ptr: currentPtr };
}

function normalizeTypes(node: SchemaRecord): ReadonlySet<string> {
  const raw = node['type'];
  if (typeof raw === 'string') {
    return new Set([raw]);
  }
  if (Array.isArray(raw)) {
    const out = new Set<string>();
    for (const item of raw) {
      if (typeof item === 'string') out.add(item);
    }
    return out;
  }
  return new Set();
}

function isTypeSubset(narrow: ReadonlySet<string>, wide: ReadonlySet<string>): boolean {
  if (wide.size === 0) return true;
  if (narrow.size === 0) return false;
  for (const t of narrow) {
    if (wide.has(t)) continue;
    // JSON Schema invariant: integer is a strict subtype of number.
    if (t === 'integer' && wide.has('number')) continue;
    return false;
  }
  return true;
}

function polaritySeverity(polarity: Polarity, kind: 'narrowed' | 'widened'): DiffSeverity {
  if (polarity === 'input') {
    return kind === 'narrowed' ? 'breaking' : 'non-breaking';
  }
  // outputSchema is covariant: widening breaks consumers expecting the tighter shape.
  return kind === 'widened' ? 'breaking' : 'non-breaking';
}

function readStringArraySet(value: unknown): ReadonlySet<string> {
  const out = new Set<string>();
  if (!Array.isArray(value)) return out;
  for (const item of value) {
    if (typeof item === 'string') out.add(item);
  }
  return out;
}

function valueKey(value: unknown): string {
  return JSON.stringify(value) ?? 'undefined';
}

function compareSchemasIterative(
  changes: SchemaDiffChange[],
  itemName: string,
  baseRoot: SchemaRecord,
  candRoot: SchemaRecord,
  rootPath: string,
  polarity: Polarity,
): void {
  const baseDefs = indexDefs(baseRoot);
  const candDefs = indexDefs(candRoot);
  const visited = new Set<string>();

  const stack: CompareTask[] = [
    {
      baseNode: baseRoot,
      candNode: candRoot,
      basePtr: '#',
      candPtr: '#',
      path: rootPath,
      polarity,
    },
  ];

  const push = (
    severity: DiffSeverity,
    path: string,
    code: string,
    message: string,
    before?: unknown,
    after?: unknown,
  ): void => {
    changes.push({
      severity,
      surface: 'tool',
      itemName,
      path,
      code,
      message,
      ...(before !== undefined ? { before } : {}),
      ...(after !== undefined ? { after } : {}),
    });
  };

  while (stack.length > 0) {
    const task = stack.pop();
    if (task === undefined) break;

    const resolvedBase = resolveRef(task.baseNode, task.basePtr, baseDefs);
    const resolvedCand = resolveRef(task.candNode, task.candPtr, candDefs);
    const visitKey = `${resolvedBase.ptr}\0${resolvedCand.ptr}\0${task.polarity}`;
    if (visited.has(visitKey)) continue;
    visited.add(visitKey);

    const b = resolvedBase.node;
    const c = resolvedCand.node;

    // Type narrowing / widening (with integer ⊂ number).
    const bTypes = normalizeTypes(b);
    const cTypes = normalizeTypes(c);
    if (bTypes.size > 0 || cTypes.size > 0) {
      const bSubC = isTypeSubset(bTypes, cTypes);
      const cSubB = isTypeSubset(cTypes, bTypes);
      if (!bSubC && cSubB) {
        push(
          polaritySeverity(task.polarity, 'narrowed'),
          task.path,
          'SCHEMA_TYPE_NARROWED',
          `Type narrowed from ${JSON.stringify([...bTypes].toSorted(compareStrings))} to ${JSON.stringify([...cTypes].toSorted(compareStrings))}`,
          [...bTypes].toSorted(compareStrings),
          [...cTypes].toSorted(compareStrings),
        );
      } else if (bSubC && !cSubB) {
        push(
          polaritySeverity(task.polarity, 'widened'),
          task.path,
          'SCHEMA_TYPE_WIDENED',
          `Type widened from ${JSON.stringify([...bTypes].toSorted(compareStrings))} to ${JSON.stringify([...cTypes].toSorted(compareStrings))}`,
          [...bTypes].toSorted(compareStrings),
          [...cTypes].toSorted(compareStrings),
        );
      } else if (!bSubC && !cSubB) {
        push(
          'breaking',
          task.path,
          'SCHEMA_TYPE_CHANGED',
          `Incompatible type change from ${JSON.stringify([...bTypes].toSorted(compareStrings))} to ${JSON.stringify([...cTypes].toSorted(compareStrings))}`,
          [...bTypes].toSorted(compareStrings),
          [...cTypes].toSorted(compareStrings),
        );
      }
    }

    // Enum / const changes
    if (Array.isArray(b['enum']) || Array.isArray(c['enum'])) {
      const bEnum = new Map(
        (Array.isArray(b['enum']) ? b['enum'] : []).map((v) => [valueKey(v), v]),
      );
      const cEnum = new Map(
        (Array.isArray(c['enum']) ? c['enum'] : []).map((v) => [valueKey(v), v]),
      );
      for (const [k, v] of bEnum) {
        if (!cEnum.has(k)) {
          push(
            polaritySeverity(task.polarity, 'narrowed'),
            task.path,
            'SCHEMA_ENUM_REMOVED',
            `Enum value removed: ${k}`,
            v,
            undefined,
          );
        }
      }
      for (const [k, v] of cEnum) {
        if (!bEnum.has(k)) {
          push(
            polaritySeverity(task.polarity, 'widened'),
            task.path,
            'SCHEMA_ENUM_ADDED',
            `Enum value added: ${k}`,
            undefined,
            v,
          );
        }
      }
    }

    if ('const' in b || 'const' in c) {
      if (valueKey(b['const']) !== valueKey(c['const'])) {
        push(
          'breaking',
          task.path,
          'SCHEMA_CONST_CHANGED',
          `const changed from ${valueKey(b['const'])} to ${valueKey(c['const'])}`,
          b['const'],
          c['const'],
        );
      }
    }

    // Numeric / string / array bounds
    for (const lowerBound of ['minimum', 'minLength', 'minItems'] as const) {
      const bv = typeof b[lowerBound] === 'number' ? b[lowerBound] : undefined;
      const cv = typeof c[lowerBound] === 'number' ? c[lowerBound] : undefined;
      if (bv !== cv && cv !== undefined) {
        if (bv === undefined || cv > bv) {
          push(
            polaritySeverity(task.polarity, 'narrowed'),
            task.path,
            'SCHEMA_BOUND_TIGHTENED',
            `${lowerBound} tightened from ${String(bv ?? 'none')} to ${cv}`,
            bv,
            cv,
          );
        } else if (cv < bv) {
          push(
            polaritySeverity(task.polarity, 'widened'),
            task.path,
            'SCHEMA_BOUND_LOOSENED',
            `${lowerBound} loosened from ${bv} to ${cv}`,
            bv,
            cv,
          );
        }
      }
    }

    for (const upperBound of ['maximum', 'maxLength', 'maxItems'] as const) {
      const bv = typeof b[upperBound] === 'number' ? b[upperBound] : undefined;
      const cv = typeof c[upperBound] === 'number' ? c[upperBound] : undefined;
      if (bv !== cv && cv !== undefined) {
        if (bv === undefined || cv < bv) {
          push(
            polaritySeverity(task.polarity, 'narrowed'),
            task.path,
            'SCHEMA_BOUND_TIGHTENED',
            `${upperBound} tightened from ${String(bv ?? 'none')} to ${cv}`,
            bv,
            cv,
          );
        } else if (cv > bv) {
          push(
            polaritySeverity(task.polarity, 'widened'),
            task.path,
            'SCHEMA_BOUND_LOOSENED',
            `${upperBound} loosened from ${bv} to ${cv}`,
            bv,
            cv,
          );
        }
      }
    }

    if (b['uniqueItems'] !== c['uniqueItems']) {
      if (c['uniqueItems'] === true) {
        push(
          polaritySeverity(task.polarity, 'narrowed'),
          task.path,
          'SCHEMA_UNIQUE_ITEMS_ENABLED',
          'uniqueItems enabled',
          b['uniqueItems'] ?? false,
          true,
        );
      } else if (b['uniqueItems'] === true) {
        push(
          polaritySeverity(task.polarity, 'widened'),
          task.path,
          'SCHEMA_UNIQUE_ITEMS_DISABLED',
          'uniqueItems disabled',
          true,
          c['uniqueItems'] ?? false,
        );
      }
    }

    if (
      b['pattern'] !== c['pattern'] &&
      (b['pattern'] !== undefined || c['pattern'] !== undefined)
    ) {
      push(
        'breaking',
        task.path,
        'SCHEMA_PATTERN_CHANGED',
        `pattern changed from ${String(b['pattern'] ?? 'none')} to ${String(c['pattern'] ?? 'none')}`,
        b['pattern'],
        c['pattern'],
      );
    }

    if (b['format'] !== c['format'] && (b['format'] !== undefined || c['format'] !== undefined)) {
      push(
        'breaking',
        task.path,
        'SCHEMA_FORMAT_CHANGED',
        `format changed from ${String(b['format'] ?? 'none')} to ${String(c['format'] ?? 'none')}`,
        b['format'],
        c['format'],
      );
    }

    if (b['additionalProperties'] !== c['additionalProperties']) {
      if (c['additionalProperties'] === false) {
        push(
          polaritySeverity(task.polarity, 'narrowed'),
          task.path,
          'SCHEMA_ADDITIONAL_PROPS_DISALLOWED',
          'additionalProperties changed to false',
          b['additionalProperties'] ?? true,
          false,
        );
      } else if (b['additionalProperties'] === false && c['additionalProperties'] !== false) {
        push(
          polaritySeverity(task.polarity, 'widened'),
          task.path,
          'SCHEMA_ADDITIONAL_PROPS_ALLOWED',
          'additionalProperties relaxed from false',
          false,
          c['additionalProperties'] ?? true,
        );
      }
    }

    // Required keys
    const bReq = readStringArraySet(b['required']);
    const cReq = readStringArraySet(c['required']);
    for (const key of [...cReq].toSorted(compareStrings)) {
      if (!bReq.has(key)) {
        push(
          polaritySeverity(task.polarity, 'narrowed'),
          `${task.path}.${key}`,
          'SCHEMA_REQUIRED_ADDED',
          `Field "${key}" became required`,
          false,
          true,
        );
      }
    }
    for (const key of [...bReq].toSorted(compareStrings)) {
      if (!cReq.has(key)) {
        push(
          polaritySeverity(task.polarity, 'widened'),
          `${task.path}.${key}`,
          'SCHEMA_REQUIRED_REMOVED',
          `Field "${key}" is no longer required`,
          true,
          false,
        );
      }
    }

    // Properties
    const bProps = isRecord(b['properties']) ? b['properties'] : {};
    const cProps = isRecord(c['properties']) ? c['properties'] : {};
    for (const key of Object.keys(bProps).toSorted(compareStrings)) {
      if (!(key in cProps)) {
        push(
          'breaking',
          `${task.path}.${key}`,
          'SCHEMA_PROPERTY_REMOVED',
          `Property "${key}" was removed`,
          bProps[key],
          undefined,
        );
        continue;
      }
      const bp = bProps[key];
      const cp = cProps[key];
      if (isRecord(bp) && isRecord(cp)) {
        stack.push({
          baseNode: bp,
          candNode: cp,
          basePtr: `${resolvedBase.ptr}/properties/${key}`,
          candPtr: `${resolvedCand.ptr}/properties/${key}`,
          path: `${task.path}.${key}`,
          polarity: task.polarity,
        });
      }
    }
    for (const key of Object.keys(cProps).toSorted(compareStrings)) {
      if (!(key in bProps) && !cReq.has(key)) {
        push(
          'non-breaking',
          `${task.path}.${key}`,
          'SCHEMA_OPTIONAL_PROPERTY_ADDED',
          `Optional property "${key}" was added`,
          undefined,
          cProps[key],
        );
      }
    }

    // Array items
    if (isRecord(b['items']) && isRecord(c['items'])) {
      stack.push({
        baseNode: b['items'],
        candNode: c['items'],
        basePtr: `${resolvedBase.ptr}/items`,
        candPtr: `${resolvedCand.ptr}/items`,
        path: `${task.path}[]`,
        polarity: task.polarity,
      });
    }

    // Combinator branch count regressions
    for (const unionKey of ['anyOf', 'oneOf'] as const) {
      const bArr = Array.isArray(b[unionKey]) ? b[unionKey] : undefined;
      const cArr = Array.isArray(c[unionKey]) ? c[unionKey] : undefined;
      if (bArr !== undefined && cArr !== undefined) {
        if (cArr.length < bArr.length) {
          push(
            polaritySeverity(task.polarity, 'narrowed'),
            task.path,
            'SCHEMA_UNION_NARROWED',
            `${unionKey} branch count decreased (${bArr.length} → ${cArr.length})`,
            bArr.length,
            cArr.length,
          );
        } else if (cArr.length > bArr.length) {
          push(
            polaritySeverity(task.polarity, 'widened'),
            task.path,
            'SCHEMA_UNION_WIDENED',
            `${unionKey} branch count increased (${bArr.length} → ${cArr.length})`,
            bArr.length,
            cArr.length,
          );
        }
      }
    }

    const bAll = Array.isArray(b['allOf']) ? b['allOf'].length : 0;
    const cAll = Array.isArray(c['allOf']) ? c['allOf'].length : 0;
    if (cAll > bAll) {
      push(
        polaritySeverity(task.polarity, 'narrowed'),
        task.path,
        'SCHEMA_ALLOF_ADDED',
        `allOf constraint count increased (${bAll} → ${cAll})`,
        bAll,
        cAll,
      );
    }

    // Cosmetic metadata changes
    for (const metaKey of ['description', 'title', 'default'] as const) {
      if (valueKey(b[metaKey]) !== valueKey(c[metaKey])) {
        push(
          'info',
          task.path,
          `SCHEMA_${metaKey.toUpperCase()}_CHANGED`,
          `${metaKey} updated`,
          b[metaKey],
          c[metaKey],
        );
      }
    }
  }
}

function diffToolPair(
  changes: SchemaDiffChange[],
  base: McpToolDefinition,
  cand: McpToolDefinition,
): void {
  if (base.description !== cand.description) {
    changes.push({
      severity: 'info',
      surface: 'tool',
      itemName: base.name,
      path: 'description',
      code: 'TOOL_DESCRIPTION_CHANGED',
      message: `Tool "${base.name}" description updated`,
      before: base.description,
      after: cand.description,
    });
  }

  if (base.annotations?.readOnlyHint === true && cand.annotations?.readOnlyHint === false) {
    changes.push({
      severity: 'breaking',
      surface: 'tool',
      itemName: base.name,
      path: 'annotations.readOnlyHint',
      code: 'TOOL_ANNOTATION_REGRESSION',
      message: `Tool "${base.name}" changed readOnlyHint from true to false`,
      before: true,
      after: false,
    });
  }
  if (base.annotations?.destructiveHint !== true && cand.annotations?.destructiveHint === true) {
    changes.push({
      severity: 'breaking',
      surface: 'tool',
      itemName: base.name,
      path: 'annotations.destructiveHint',
      code: 'TOOL_ANNOTATION_REGRESSION',
      message: `Tool "${base.name}" marked destructiveHint=true`,
      before: base.annotations?.destructiveHint ?? false,
      after: true,
    });
  }

  compareSchemasIterative(
    changes,
    base.name,
    base.inputSchema,
    cand.inputSchema,
    'inputSchema',
    'input',
  );

  if (base.outputSchema !== undefined && cand.outputSchema === undefined) {
    changes.push({
      severity: 'breaking',
      surface: 'tool',
      itemName: base.name,
      path: 'outputSchema',
      code: 'OUTPUT_SCHEMA_REMOVED',
      message: `Tool "${base.name}" removed its outputSchema`,
    });
  } else if (base.outputSchema === undefined && cand.outputSchema !== undefined) {
    changes.push({
      severity: 'non-breaking',
      surface: 'tool',
      itemName: base.name,
      path: 'outputSchema',
      code: 'OUTPUT_SCHEMA_ADDED',
      message: `Tool "${base.name}" added an outputSchema`,
    });
  } else if (base.outputSchema !== undefined && cand.outputSchema !== undefined) {
    compareSchemasIterative(
      changes,
      base.name,
      base.outputSchema,
      cand.outputSchema,
      'outputSchema',
      'output',
    );
  }
}

function diffResources(
  changes: SchemaDiffChange[],
  baseResources: readonly McpResourceDefinition[],
  candResources: readonly McpResourceDefinition[],
): void {
  const baseMap = new Map(baseResources.map((r) => [r.uri, r]));
  const candMap = new Map(candResources.map((r) => [r.uri, r]));

  for (const uri of [...baseMap.keys()].toSorted(compareStrings)) {
    const base = baseMap.get(uri);
    const cand = candMap.get(uri);
    if (base === undefined) continue;
    if (cand === undefined) {
      changes.push({
        severity: 'breaking',
        surface: 'resource',
        itemName: uri,
        path: 'uri',
        code: 'RESOURCE_REMOVED',
        message: `Resource "${uri}" was removed`,
      });
      continue;
    }
    if (base.mimeType !== cand.mimeType) {
      changes.push({
        severity: 'breaking',
        surface: 'resource',
        itemName: uri,
        path: 'mimeType',
        code: 'RESOURCE_MIME_CHANGED',
        message: `Resource "${uri}" changed mimeType from ${String(base.mimeType ?? 'none')} to ${String(cand.mimeType ?? 'none')}`,
        before: base.mimeType,
        after: cand.mimeType,
      });
    }
  }

  for (const uri of [...candMap.keys()].toSorted(compareStrings)) {
    if (!baseMap.has(uri)) {
      changes.push({
        severity: 'non-breaking',
        surface: 'resource',
        itemName: uri,
        path: 'uri',
        code: 'RESOURCE_ADDED',
        message: `Resource "${uri}" was added`,
      });
    }
  }
}

function diffPrompts(
  changes: SchemaDiffChange[],
  basePrompts: readonly McpPromptDefinition[],
  candPrompts: readonly McpPromptDefinition[],
): void {
  const baseMap = new Map(basePrompts.map((p) => [p.name, p]));
  const candMap = new Map(candPrompts.map((p) => [p.name, p]));

  for (const name of [...baseMap.keys()].toSorted(compareStrings)) {
    const base = baseMap.get(name);
    const cand = candMap.get(name);
    if (base === undefined) continue;
    if (cand === undefined) {
      changes.push({
        severity: 'breaking',
        surface: 'prompt',
        itemName: name,
        path: 'name',
        code: 'PROMPT_REMOVED',
        message: `Prompt "${name}" was removed`,
      });
      continue;
    }

    const baseArgs = new Map((base.arguments ?? []).map((a) => [a.name, a]));
    const candArgs = new Map((cand.arguments ?? []).map((a) => [a.name, a]));
    for (const argName of [...baseArgs.keys()].toSorted(compareStrings)) {
      const ba = baseArgs.get(argName);
      const ca = candArgs.get(argName);
      if (ba === undefined) continue;
      if (ca === undefined) {
        changes.push({
          severity: 'breaking',
          surface: 'prompt',
          itemName: name,
          path: `arguments.${argName}`,
          code: 'PROMPT_ARG_REMOVED',
          message: `Prompt "${name}" removed argument "${argName}"`,
        });
      } else if (ba.required !== true && ca.required === true) {
        changes.push({
          severity: 'breaking',
          surface: 'prompt',
          itemName: name,
          path: `arguments.${argName}.required`,
          code: 'PROMPT_ARG_REQUIRED_ADDED',
          message: `Prompt "${name}" made argument "${argName}" required`,
        });
      }
    }
    for (const argName of [...candArgs.keys()].toSorted(compareStrings)) {
      const ca = candArgs.get(argName);
      if (!baseArgs.has(argName) && ca !== undefined) {
        changes.push({
          severity: ca.required === true ? 'breaking' : 'non-breaking',
          surface: 'prompt',
          itemName: name,
          path: `arguments.${argName}`,
          code: ca.required === true ? 'PROMPT_REQUIRED_ARG_ADDED' : 'PROMPT_OPTIONAL_ARG_ADDED',
          message: `Prompt "${name}" added ${ca.required === true ? 'required' : 'optional'} argument "${argName}"`,
        });
      }
    }
  }

  for (const name of [...candMap.keys()].toSorted(compareStrings)) {
    if (!baseMap.has(name)) {
      changes.push({
        severity: 'non-breaking',
        surface: 'prompt',
        itemName: name,
        path: 'name',
        code: 'PROMPT_ADDED',
        message: `Prompt "${name}" was added`,
      });
    }
  }
}

/**
 * Computes a deterministic, `$ref`-cycle-safe structural diff between two MCP capabilities snapshots.
 * Uses contravariant rules for `inputSchema` and covariant rules for `outputSchema`.
 */
export function diffCapabilities(
  base: CapabilitiesSnapshot,
  candidate: CapabilitiesSnapshot,
): SchemaDiffReport {
  const changes: SchemaDiffChange[] = [];

  const baseTools = new Map(base.tools.map((t) => [t.name, t]));
  const candTools = new Map(candidate.tools.map((t) => [t.name, t]));

  for (const name of [...baseTools.keys()].toSorted(compareStrings)) {
    const bt = baseTools.get(name);
    const ct = candTools.get(name);
    if (bt === undefined) continue;
    if (ct === undefined) {
      changes.push({
        severity: 'breaking',
        surface: 'tool',
        itemName: name,
        path: 'name',
        code: 'TOOL_REMOVED',
        message: `Tool "${name}" was removed`,
      });
      continue;
    }
    diffToolPair(changes, bt, ct);
  }

  for (const name of [...candTools.keys()].toSorted(compareStrings)) {
    if (!baseTools.has(name)) {
      changes.push({
        severity: 'non-breaking',
        surface: 'tool',
        itemName: name,
        path: 'name',
        code: 'TOOL_ADDED',
        message: `Tool "${name}" was added`,
      });
    }
  }

  diffResources(changes, base.resources, candidate.resources);
  diffPrompts(changes, base.prompts, candidate.prompts);

  let breakingCount = 0;
  let nonBreakingCount = 0;
  let infoCount = 0;
  for (const ch of changes) {
    if (ch.severity === 'breaking') breakingCount += 1;
    else if (ch.severity === 'non-breaking') nonBreakingCount += 1;
    else infoCount += 1;
  }

  return {
    hasBreaking: breakingCount > 0,
    breakingCount,
    nonBreakingCount,
    infoCount,
    changes,
  };
}

export function diffTapes(base: McpTapeV1, candidate: McpTapeV1): SchemaDiffReport {
  return diffCapabilities(
    base.session.capabilitiesSnapshot,
    candidate.session.capabilitiesSnapshot,
  );
}

export function formatDiffMarkdown(report: SchemaDiffReport): string {
  const statusLine = report.hasBreaking
    ? `### MCP Schema Diff: **${report.breakingCount} BREAKING** (${report.nonBreakingCount} non-breaking, ${report.infoCount} info)`
    : `### MCP Schema Diff: **PASS — 0 breaking** (${report.nonBreakingCount} non-breaking, ${report.infoCount} info)`;

  if (report.changes.length === 0) {
    return `${statusLine}\n\nNo capability changes detected.\n`;
  }

  const rows = report.changes.map(
    (c) =>
      `| \`${c.severity}\` | \`${c.surface}\` | \`${c.itemName}\` | \`${c.path}\` | ${c.message.replaceAll('|', '\\|')} |`,
  );
  return [
    statusLine,
    '',
    '| Severity | Surface | Item | Path | Change |',
    '| :--- | :--- | :--- | :--- | :--- |',
    ...rows,
    '',
  ].join('\n');
}
