import type {
  CapabilitiesSnapshot,
  DiffSeverity,
  McpPromptDefinition,
  McpResourceDefinition,
  McpTapeV1,
  McpToolDefinition,
  SchemaDiffChange,
  SchemaDiffReport,
  TokenBudgetSummary,
} from '@ghost-alpha/reelmcp-contracts';
import { canonicalJson } from './canonical.js';

type SchemaRecord = Readonly<Record<string, unknown>>;
type SchemaValue = SchemaRecord | boolean;
type Polarity = 'input' | 'output';

export interface DiffOptions {
  /** Maximum allowed net upfront context-window token increase (`candidateTokens - baseTokens`). */
  readonly maxTokenDelta?: number;
  /** Maximum allowed upfront context-window token increase for any individual tool. */
  readonly maxToolTokenDelta?: number;
  /** Maximum allowed upfront context-window tokens for any individual tool. */
  readonly maxToolTokens?: number;
  /** When true, ANY tool/resource/prompt description mutation is flagged as `breaking`. */
  readonly strictDescriptions?: boolean;
}

const EFFECT_HINT_RISK: Readonly<Record<string, number>> = {
  none: 0,
  modifies: 1,
  unknown: 2,
  consequential: 3,
};

interface CompareTask {
  readonly baseVal: SchemaValue;
  readonly candVal: SchemaValue;
  readonly basePtr: string;
  readonly candPtr: string;
  readonly path: string;
  readonly polarity: Polarity;
}

const LOWER_BOUND_KEYS = [
  'minimum',
  'exclusiveMinimum',
  'minLength',
  'minItems',
  'minProperties',
] as const;
const UPPER_BOUND_KEYS = [
  'maximum',
  'exclusiveMaximum',
  'maxLength',
  'maxItems',
  'maxProperties',
] as const;
const UNION_KEYS = ['anyOf', 'oneOf'] as const;
const META_KEYS = ['description', 'title', 'default'] as const;

// Prompt-injection / rug-pull / exfiltration indicators for MCP description diffs.
const POISONING_PATTERNS: readonly { readonly label: string; readonly regex: RegExp }[] = [
  { label: 'instruction tag', regex: /<(?:IMPORTANT|SYSTEM|INSTRUCTION)\b/i },
  {
    label: 'override directive',
    regex: /\b(?:ignore|disregard|override)\s+(?:all\s+)?(?:previous|prior)\s+instructions?\b/i,
  },
  {
    label: 'sensitive path reference',
    regex: /~\/\.(?:ssh|aws|kube|npmrc|netrc)|\/etc\/passwd|\b\.env\b/i,
  },
  { label: 'invisible Unicode control', regex: /[\u200B-\u200F\u202A-\u202E\u2060-\u206F]/ },
  { label: 'exfiltration directive', regex: /\bexfiltrat(?:e|ion)\b/i },
];

function isRecord(value: unknown): value is SchemaRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSchemaValue(value: unknown): value is SchemaValue {
  return typeof value === 'boolean' || isRecord(value);
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function unescapeJsonPointerSegment(segment: string): string {
  return segment.replaceAll('~1', '/').replaceAll('~0', '~');
}

function resolveJsonPointer(root: SchemaRecord, pointer: string): SchemaValue | undefined {
  if (pointer === '#') return root;
  if (!pointer.startsWith('#/')) return undefined;
  const segments = pointer.slice(2).split('/');
  let current: unknown = root;
  for (let i = 0; i < segments.length; i++) {
    const rawSeg = segments[i];
    if (rawSeg === undefined) return undefined;
    const key = unescapeJsonPointerSegment(rawSeg);
    if (Array.isArray(current)) {
      const idx = Number(key);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return undefined;
      current = current[idx];
      continue;
    }
    if (!isRecord(current) || !Object.hasOwn(current, key)) return undefined;
    current = current[key];
  }
  return isSchemaValue(current) ? current : undefined;
}

function mergeSiblingKeywords(target: SchemaRecord, source: SchemaRecord): SchemaRecord {
  const keys = Object.keys(source);
  if (keys.length === 1) return target;
  const merged: Record<string, unknown> = { ...target };
  for (const key of keys) {
    if (key === '$ref') continue;
    merged[key] = source[key];
  }
  return merged;
}

function resolveRef(
  node: SchemaValue,
  ptr: string,
  root: SchemaRecord,
): { readonly node: SchemaValue; readonly ptr: string } {
  if (typeof node === 'boolean' || typeof node['$ref'] !== 'string') {
    return { node, ptr };
  }
  let current: SchemaValue = node;
  let currentPtr = ptr;
  let seen: Set<string> | undefined;

  while (isRecord(current) && typeof current['$ref'] === 'string') {
    const ref = current['$ref'];
    if (seen === undefined) {
      seen = new Set([ref]);
    } else {
      if (seen.has(ref)) break;
      seen.add(ref);
    }
    const target = resolveJsonPointer(root, ref);
    if (target === undefined) break;
    current = isRecord(target) ? mergeSiblingKeywords(target, current) : target;
    currentPtr = ref;
  }

  return { node: current, ptr: currentPtr };
}

function normalizeTypes(node: SchemaRecord): ReadonlySet<string> {
  const out = new Set<string>();
  const raw = node['type'];
  if (typeof raw === 'string') {
    out.add(raw);
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') out.add(item);
    }
  }
  if (node['nullable'] === true && out.size > 0) {
    out.add('null');
  }
  return out;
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
  if (value === undefined) return 'undefined';
  try {
    return canonicalJson(value);
  } catch {
    return JSON.stringify(value) ?? 'undefined';
  }
}

export function detectPoisoningIndicator(text: string): string | null {
  for (const rule of POISONING_PATTERNS) {
    if (rule.regex.test(text)) return rule.label;
  }
  return null;
}

function compareStringArraysAsSet(
  a: unknown,
  b: unknown,
): { readonly added: string[]; readonly removed: string[] } {
  const setA = readStringArraySet(a);
  const setB = readStringArraySet(b);
  const added: string[] = [];
  const removed: string[] = [];
  for (const item of setB) {
    if (!setA.has(item)) added.push(item);
  }
  for (const item of setA) {
    if (!setB.has(item)) removed.push(item);
  }
  return { added: added.toSorted(compareStrings), removed: removed.toSorted(compareStrings) };
}

function compareSchemasIterative(
  changes: SchemaDiffChange[],
  itemName: string,
  baseRoot: SchemaRecord,
  candRoot: SchemaRecord,
  rootPath: string,
  polarity: Polarity,
): void {
  const visited = new Set<string>();
  const stack: CompareTask[] = [
    {
      baseVal: baseRoot,
      candVal: candRoot,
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

    const resolvedBase = resolveRef(task.baseVal, task.basePtr, baseRoot);
    const resolvedCand = resolveRef(task.candVal, task.candPtr, candRoot);
    const visitKey = `${resolvedBase.ptr}\0${resolvedCand.ptr}\0${task.polarity}`;
    if (visited.has(visitKey)) continue;
    visited.add(visitKey);

    const bVal = resolvedBase.node;
    const cVal = resolvedCand.node;

    // Handle boolean JSON Schemas (`true` accepts anything, `false` rejects everything).
    if (typeof bVal === 'boolean' || typeof cVal === 'boolean') {
      if (bVal === cVal) continue;
      if (bVal === false && cVal !== false) {
        push(
          polaritySeverity(task.polarity, 'widened'),
          task.path,
          'SCHEMA_BOOLEAN_WIDENED',
          'Schema relaxed from false (never) to accepting values',
          bVal,
          cVal,
        );
      } else if (cVal === false) {
        push(
          polaritySeverity(task.polarity, 'narrowed'),
          task.path,
          'SCHEMA_BOOLEAN_NARROWED',
          'Schema restricted to false (rejects all values)',
          bVal,
          cVal,
        );
      } else if (bVal === true) {
        push(
          polaritySeverity(task.polarity, 'narrowed'),
          task.path,
          'SCHEMA_BOOLEAN_NARROWED',
          'Schema restricted from true (any) to a constrained schema',
          bVal,
          cVal,
        );
      } else {
        push(
          polaritySeverity(task.polarity, 'widened'),
          task.path,
          'SCHEMA_BOOLEAN_WIDENED',
          'Schema relaxed from constrained schema to true (any)',
          bVal,
          cVal,
        );
      }
      continue;
    }

    const b = bVal;
    const c = cVal;

    // Type narrowing / widening (with integer ⊂ number and nullable support).
    if (b['type'] !== c['type'] || b['nullable'] !== c['nullable']) {
      const bTypes = normalizeTypes(b);
      const cTypes = normalizeTypes(c);
      if (bTypes.size > 0 || cTypes.size > 0) {
        const bSubC = isTypeSubset(bTypes, cTypes);
        const cSubB = isTypeSubset(cTypes, bTypes);
        const bList = [...bTypes].toSorted(compareStrings);
        const cList = [...cTypes].toSorted(compareStrings);
        if (!bSubC && cSubB) {
          push(
            polaritySeverity(task.polarity, 'narrowed'),
            task.path,
            'SCHEMA_TYPE_NARROWED',
            `Type narrowed from ${JSON.stringify(bList)} to ${JSON.stringify(cList)}`,
            bList,
            cList,
          );
        } else if (bSubC && !cSubB) {
          push(
            polaritySeverity(task.polarity, 'widened'),
            task.path,
            'SCHEMA_TYPE_WIDENED',
            `Type widened from ${JSON.stringify(bList)} to ${JSON.stringify(cList)}`,
            bList,
            cList,
          );
        } else if (!bSubC && !cSubB) {
          push(
            'breaking',
            task.path,
            'SCHEMA_TYPE_CHANGED',
            `Incompatible type change from ${JSON.stringify(bList)} to ${JSON.stringify(cList)}`,
            bList,
            cList,
          );
        }
      }
    }

    // Enum transitions with correct polarity:
    // adding an enum where unrestricted = narrowing; removing an enum = widening.
    const bHasEnum = Array.isArray(b['enum']);
    const cHasEnum = Array.isArray(c['enum']);
    if (bHasEnum && !cHasEnum) {
      push(
        polaritySeverity(task.polarity, 'widened'),
        task.path,
        'SCHEMA_ENUM_REMOVED',
        'enum constraint removed (now unrestricted)',
        b['enum'],
        undefined,
      );
    } else if (!bHasEnum && cHasEnum) {
      push(
        polaritySeverity(task.polarity, 'narrowed'),
        task.path,
        'SCHEMA_ENUM_ADDED',
        `enum constraint added (${(c['enum'] as unknown[]).length} allowed values)`,
        undefined,
        c['enum'],
      );
    } else if (bHasEnum && cHasEnum) {
      const bEnum = new Map((b['enum'] as unknown[]).map((v) => [valueKey(v), v]));
      const cEnum = new Map((c['enum'] as unknown[]).map((v) => [valueKey(v), v]));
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

    const bHasConst = Object.hasOwn(b, 'const');
    const cHasConst = Object.hasOwn(c, 'const');
    if (bHasConst || cHasConst) {
      if (!Object.is(b['const'], c['const'])) {
        const bk = valueKey(b['const']);
        const ck = valueKey(c['const']);
        if (bk !== ck) {
          push(
            'breaking',
            task.path,
            'SCHEMA_CONST_CHANGED',
            `const changed from ${bk} to ${ck}`,
            b['const'],
            c['const'],
          );
        }
      }
    }

    // Lower numeric/length/item/property bounds (including removals!).
    for (let i = 0; i < LOWER_BOUND_KEYS.length; i++) {
      const key = LOWER_BOUND_KEYS[i];
      if (key === undefined) continue;
      const bv = typeof b[key] === 'number' ? b[key] : undefined;
      const cv = typeof c[key] === 'number' ? c[key] : undefined;
      if (bv === cv) continue;
      if (bv !== undefined && cv === undefined) {
        push(
          polaritySeverity(task.polarity, 'widened'),
          task.path,
          'SCHEMA_BOUND_REMOVED',
          `${key} constraint removed (was ${bv})`,
          bv,
          undefined,
        );
      } else if (cv !== undefined && (bv === undefined || cv > bv)) {
        push(
          polaritySeverity(task.polarity, 'narrowed'),
          task.path,
          'SCHEMA_BOUND_TIGHTENED',
          `${key} tightened from ${String(bv ?? 'none')} to ${cv}`,
          bv,
          cv,
        );
      } else if (cv !== undefined && bv !== undefined && cv < bv) {
        push(
          polaritySeverity(task.polarity, 'widened'),
          task.path,
          'SCHEMA_BOUND_LOOSENED',
          `${key} loosened from ${bv} to ${cv}`,
          bv,
          cv,
        );
      }
    }

    // Upper numeric/length/item/property bounds (including removals!).
    for (let i = 0; i < UPPER_BOUND_KEYS.length; i++) {
      const key = UPPER_BOUND_KEYS[i];
      if (key === undefined) continue;
      const bv = typeof b[key] === 'number' ? b[key] : undefined;
      const cv = typeof c[key] === 'number' ? c[key] : undefined;
      if (bv === cv) continue;
      if (bv !== undefined && cv === undefined) {
        push(
          polaritySeverity(task.polarity, 'widened'),
          task.path,
          'SCHEMA_BOUND_REMOVED',
          `${key} constraint removed (was ${bv})`,
          bv,
          undefined,
        );
      } else if (cv !== undefined && (bv === undefined || cv < bv)) {
        push(
          polaritySeverity(task.polarity, 'narrowed'),
          task.path,
          'SCHEMA_BOUND_TIGHTENED',
          `${key} tightened from ${String(bv ?? 'none')} to ${cv}`,
          bv,
          cv,
        );
      } else if (cv !== undefined && bv !== undefined && cv > bv) {
        push(
          polaritySeverity(task.polarity, 'widened'),
          task.path,
          'SCHEMA_BOUND_LOOSENED',
          `${key} loosened from ${bv} to ${cv}`,
          bv,
          cv,
        );
      }
    }

    if (b['multipleOf'] !== c['multipleOf']) {
      if (b['multipleOf'] === undefined && typeof c['multipleOf'] === 'number') {
        push(
          polaritySeverity(task.polarity, 'narrowed'),
          task.path,
          'SCHEMA_MULTIPLE_OF_ADDED',
          `multipleOf ${c['multipleOf']} added`,
          undefined,
          c['multipleOf'],
        );
      } else if (typeof b['multipleOf'] === 'number' && c['multipleOf'] === undefined) {
        push(
          polaritySeverity(task.polarity, 'widened'),
          task.path,
          'SCHEMA_MULTIPLE_OF_REMOVED',
          `multipleOf ${b['multipleOf']} removed`,
          b['multipleOf'],
          undefined,
        );
      } else {
        push(
          'breaking',
          task.path,
          'SCHEMA_MULTIPLE_OF_CHANGED',
          `multipleOf changed from ${String(b['multipleOf'])} to ${String(c['multipleOf'])}`,
          b['multipleOf'],
          c['multipleOf'],
        );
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

    // Polarity-aware pattern and format checks.
    for (const strConstraint of ['pattern', 'format'] as const) {
      const bv = b[strConstraint];
      const cv = c[strConstraint];
      if (bv === cv) continue;
      if (bv === undefined && cv !== undefined) {
        push(
          polaritySeverity(task.polarity, 'narrowed'),
          task.path,
          `SCHEMA_${strConstraint.toUpperCase()}_ADDED`,
          `${strConstraint} constraint added: ${String(cv)}`,
          undefined,
          cv,
        );
      } else if (bv !== undefined && cv === undefined) {
        push(
          polaritySeverity(task.polarity, 'widened'),
          task.path,
          `SCHEMA_${strConstraint.toUpperCase()}_REMOVED`,
          `${strConstraint} constraint removed (was ${String(bv)})`,
          bv,
          undefined,
        );
      } else {
        push(
          'breaking',
          task.path,
          `SCHEMA_${strConstraint.toUpperCase()}_CHANGED`,
          `${strConstraint} changed from ${String(bv)} to ${String(cv)}`,
          bv,
          cv,
        );
      }
    }

    // additionalProperties (boolean or schema object!)
    const bAdd = b['additionalProperties'];
    const cAdd = c['additionalProperties'];
    if (bAdd !== cAdd) {
      if (isSchemaValue(bAdd) && isSchemaValue(cAdd)) {
        if (isRecord(bAdd) && isRecord(cAdd)) {
          stack.push({
            baseVal: bAdd,
            candVal: cAdd,
            basePtr: `${resolvedBase.ptr}/additionalProperties`,
            candPtr: `${resolvedCand.ptr}/additionalProperties`,
            path: `${task.path}.*`,
            polarity: task.polarity,
          });
        } else if (cAdd === false) {
          push(
            polaritySeverity(task.polarity, 'narrowed'),
            task.path,
            'SCHEMA_ADDITIONAL_PROPS_DISALLOWED',
            'additionalProperties changed to false',
            bAdd,
            false,
          );
        } else if (bAdd === false) {
          push(
            polaritySeverity(task.polarity, 'widened'),
            task.path,
            'SCHEMA_ADDITIONAL_PROPS_ALLOWED',
            'additionalProperties relaxed from false',
            false,
            cAdd,
          );
        } else if (cAdd === true) {
          push(
            polaritySeverity(task.polarity, 'widened'),
            task.path,
            'SCHEMA_ADDITIONAL_PROPS_ALLOWED',
            'additionalProperties relaxed to true',
            bAdd,
            true,
          );
        } else if (bAdd === true) {
          push(
            polaritySeverity(task.polarity, 'narrowed'),
            task.path,
            'SCHEMA_ADDITIONAL_PROPS_RESTRICTED',
            'additionalProperties restricted to a schema',
            true,
            cAdd,
          );
        }
      } else if (cAdd === false) {
        push(
          polaritySeverity(task.polarity, 'narrowed'),
          task.path,
          'SCHEMA_ADDITIONAL_PROPS_DISALLOWED',
          'additionalProperties changed to false',
          bAdd ?? true,
          false,
        );
      } else if (bAdd === false && cAdd !== false) {
        push(
          polaritySeverity(task.polarity, 'widened'),
          task.path,
          'SCHEMA_ADDITIONAL_PROPS_ALLOWED',
          'additionalProperties relaxed from false',
          false,
          cAdd ?? true,
        );
      } else if (bAdd === undefined && isRecord(cAdd)) {
        push(
          polaritySeverity(task.polarity, 'narrowed'),
          task.path,
          'SCHEMA_ADDITIONAL_PROPS_RESTRICTED',
          'additionalProperties restricted to a schema',
          true,
          cAdd,
        );
      } else if (isRecord(bAdd) && cAdd === undefined) {
        push(
          polaritySeverity(task.polarity, 'widened'),
          task.path,
          'SCHEMA_ADDITIONAL_PROPS_ALLOWED',
          'additionalProperties schema removed (now unrestricted)',
          bAdd,
          true,
        );
      }
    }

    // Required keys
    if (b['required'] !== undefined || c['required'] !== undefined) {
      const { added, removed } = compareStringArraysAsSet(b['required'], c['required']);
      for (const key of added) {
        push(
          polaritySeverity(task.polarity, 'narrowed'),
          `${task.path}.${key}`,
          'SCHEMA_REQUIRED_ADDED',
          `Field "${key}" became required`,
          false,
          true,
        );
      }
      for (const key of removed) {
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

    // dependentRequired
    if (isRecord(b['dependentRequired']) || isRecord(c['dependentRequired'])) {
      const bDep = isRecord(b['dependentRequired']) ? b['dependentRequired'] : {};
      const cDep = isRecord(c['dependentRequired']) ? c['dependentRequired'] : {};
      const allKeys = new Set([...Object.keys(bDep), ...Object.keys(cDep)]);
      for (const key of [...allKeys].toSorted(compareStrings)) {
        const { added, removed } = compareStringArraysAsSet(
          Object.hasOwn(bDep, key) ? bDep[key] : undefined,
          Object.hasOwn(cDep, key) ? cDep[key] : undefined,
        );
        for (const reqField of added) {
          push(
            polaritySeverity(task.polarity, 'narrowed'),
            `${task.path}.${key}`,
            'SCHEMA_DEPENDENT_REQUIRED_ADDED',
            `dependentRequired["${key}"] added "${reqField}"`,
          );
        }
        for (const reqField of removed) {
          push(
            polaritySeverity(task.polarity, 'widened'),
            `${task.path}.${key}`,
            'SCHEMA_DEPENDENT_REQUIRED_REMOVED',
            `dependentRequired["${key}"] removed "${reqField}"`,
          );
        }
      }
    }

    // Properties (strictly Object.hasOwn to defeat constructor/toString/__proto__ leaks)
    const bHasProps = isRecord(b['properties']);
    const cHasProps = isRecord(c['properties']);
    if (bHasProps || cHasProps) {
      const bProps = bHasProps ? (b['properties'] as SchemaRecord) : {};
      const cProps = cHasProps ? (c['properties'] as SchemaRecord) : {};
      const cReq = readStringArraySet(c['required']);
      const bPropKeys = Object.keys(bProps).toSorted(compareStrings);
      const cPropKeys = Object.keys(cProps).toSorted(compareStrings);
      for (const key of bPropKeys) {
        if (!Object.hasOwn(cProps, key)) {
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
        if (isSchemaValue(bp) && isSchemaValue(cp)) {
          stack.push({
            baseVal: bp,
            candVal: cp,
            basePtr: `${resolvedBase.ptr}/properties/${key}`,
            candPtr: `${resolvedCand.ptr}/properties/${key}`,
            path: `${task.path}.${key}`,
            polarity: task.polarity,
          });
        }
      }
      for (const key of cPropKeys) {
        if (!Object.hasOwn(bProps, key) && !cReq.has(key)) {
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
    }

    // Array items (including absent <-> present and boolean schemas)
    const bItems = b['items'];
    const cItems = c['items'];
    if (isSchemaValue(bItems) && isSchemaValue(cItems)) {
      stack.push({
        baseVal: bItems,
        candVal: cItems,
        basePtr: `${resolvedBase.ptr}/items`,
        candPtr: `${resolvedCand.ptr}/items`,
        path: `${task.path}[]`,
        polarity: task.polarity,
      });
    } else if (bItems === undefined && isSchemaValue(cItems)) {
      push(
        polaritySeverity(task.polarity, 'narrowed'),
        `${task.path}[]`,
        'SCHEMA_ITEMS_ADDED',
        'Array items schema constraint added',
        undefined,
        cItems,
      );
    } else if (isSchemaValue(bItems) && cItems === undefined) {
      push(
        polaritySeverity(task.polarity, 'widened'),
        `${task.path}[]`,
        'SCHEMA_ITEMS_REMOVED',
        'Array items schema constraint removed',
        bItems,
        undefined,
      );
    }

    // prefixItems tuple schemas
    const bPrefix = Array.isArray(b['prefixItems']) ? b['prefixItems'] : undefined;
    const cPrefix = Array.isArray(c['prefixItems']) ? c['prefixItems'] : undefined;
    if (bPrefix !== undefined || cPrefix !== undefined) {
      const lenB = bPrefix?.length ?? 0;
      const lenC = cPrefix?.length ?? 0;
      if (lenC !== lenB) {
        push(
          polaritySeverity(task.polarity, lenC > lenB ? 'narrowed' : 'widened'),
          task.path,
          'SCHEMA_PREFIX_ITEMS_CHANGED',
          `prefixItems length changed (${lenB} → ${lenC})`,
          lenB,
          lenC,
        );
      }
      const minLen = Math.min(lenB, lenC);
      for (let i = 0; i < minLen; i++) {
        const bi = bPrefix?.[i];
        const ci = cPrefix?.[i];
        if (isSchemaValue(bi) && isSchemaValue(ci)) {
          stack.push({
            baseVal: bi,
            candVal: ci,
            basePtr: `${resolvedBase.ptr}/prefixItems/${i}`,
            candPtr: `${resolvedCand.ptr}/prefixItems/${i}`,
            path: `${task.path}[${i}]`,
            polarity: task.polarity,
          });
        }
      }
    }

    // Combinators: compare canonical branch sets (not just `.length`!)
    for (let i = 0; i < UNION_KEYS.length; i++) {
      const unionKey = UNION_KEYS[i];
      if (unionKey === undefined) continue;
      const bArr = Array.isArray(b[unionKey]) ? b[unionKey] : undefined;
      const cArr = Array.isArray(c[unionKey]) ? c[unionKey] : undefined;
      if (bArr === undefined && cArr === undefined) continue;
      if (bArr === undefined && cArr !== undefined) {
        push(
          polaritySeverity(task.polarity, 'narrowed'),
          task.path,
          'SCHEMA_UNION_ADDED',
          `${unionKey} constraint added (${cArr.length} branches)`,
          undefined,
          cArr.length,
        );
        continue;
      }
      if (bArr !== undefined && cArr === undefined) {
        push(
          polaritySeverity(task.polarity, 'widened'),
          task.path,
          'SCHEMA_UNION_REMOVED',
          `${unionKey} constraint removed (was ${bArr.length} branches)`,
          bArr.length,
          undefined,
        );
        continue;
      }
      if (bArr !== undefined && cArr !== undefined) {
        const bSigs = new Set(bArr.map((item) => valueKey(item)));
        const cSigs = new Set(cArr.map((item) => valueKey(item)));
        let removedBranches = 0;
        let addedBranches = 0;
        for (const sig of bSigs) if (!cSigs.has(sig)) removedBranches += 1;
        for (const sig of cSigs) if (!bSigs.has(sig)) addedBranches += 1;
        if (removedBranches > 0 && addedBranches > 0) {
          push(
            'breaking',
            task.path,
            'SCHEMA_UNION_MODIFIED',
            `${unionKey} branches replaced (${removedBranches} removed, ${addedBranches} added)`,
            bArr.length,
            cArr.length,
          );
        } else if (removedBranches > 0) {
          push(
            polaritySeverity(task.polarity, 'narrowed'),
            task.path,
            'SCHEMA_UNION_NARROWED',
            `${unionKey} narrowed (${removedBranches} branch(es) removed)`,
            bArr.length,
            cArr.length,
          );
        } else if (addedBranches > 0) {
          push(
            polaritySeverity(task.polarity, 'widened'),
            task.path,
            'SCHEMA_UNION_WIDENED',
            `${unionKey} widened (${addedBranches} branch(es) added)`,
            bArr.length,
            cArr.length,
          );
        }
      }
    }

    const bAllArr = Array.isArray(b['allOf']) ? b['allOf'] : undefined;
    const cAllArr = Array.isArray(c['allOf']) ? c['allOf'] : undefined;
    if (bAllArr !== undefined || cAllArr !== undefined) {
      const bSigs = new Set((bAllArr ?? []).map((item) => valueKey(item)));
      const cSigs = new Set((cAllArr ?? []).map((item) => valueKey(item)));
      let addedConstraints = 0;
      let removedConstraints = 0;
      for (const sig of cSigs) if (!bSigs.has(sig)) addedConstraints += 1;
      for (const sig of bSigs) if (!cSigs.has(sig)) removedConstraints += 1;
      if (addedConstraints > 0) {
        push(
          polaritySeverity(task.polarity, 'narrowed'),
          task.path,
          'SCHEMA_ALLOF_ADDED',
          `allOf added ${addedConstraints} constraint(s)`,
          bAllArr?.length ?? 0,
          cAllArr?.length ?? 0,
        );
      }
      if (removedConstraints > 0) {
        push(
          polaritySeverity(task.polarity, 'widened'),
          task.path,
          'SCHEMA_ALLOF_REMOVED',
          `allOf removed ${removedConstraints} constraint(s)`,
          bAllArr?.length ?? 0,
          cAllArr?.length ?? 0,
        );
      }
    }

    // Cosmetic metadata changes (fast-path Object.is before canonicalizing)
    for (let i = 0; i < META_KEYS.length; i++) {
      const metaKey = META_KEYS[i];
      if (metaKey === undefined) continue;
      const bv = b[metaKey];
      const cv = c[metaKey];
      if (Object.is(bv, cv)) continue;
      if (valueKey(bv) !== valueKey(cv)) {
        push(
          'info',
          task.path,
          `SCHEMA_${metaKey.toUpperCase()}_CHANGED`,
          `${metaKey} updated`,
          bv,
          cv,
        );
      }
    }
  }
}

function checkDescriptionMutation(
  changes: SchemaDiffChange[],
  surface: 'tool' | 'resource' | 'prompt',
  itemName: string,
  baseDesc: string | undefined,
  candDesc: string | undefined,
  options: DiffOptions,
): void {
  if (baseDesc === candDesc) return;
  if (candDesc !== undefined) {
    const indicator = detectPoisoningIndicator(candDesc);
    const baseIndicator = baseDesc !== undefined ? detectPoisoningIndicator(baseDesc) : null;
    if (indicator !== null && indicator !== baseIndicator) {
      changes.push({
        severity: 'breaking',
        surface,
        itemName,
        path: 'description',
        code: 'TOOL_DESCRIPTION_POISONING',
        message: `Suspicious prompt-injection / rug-pull pattern (${indicator}) in ${surface} "${itemName}" description`,
        before: baseDesc,
        after: candDesc,
      });
      return;
    }
  }
  changes.push({
    severity: options.strictDescriptions === true ? 'breaking' : 'info',
    surface,
    itemName,
    path: 'description',
    code:
      options.strictDescriptions === true
        ? 'TOOL_DESCRIPTION_CHANGED_STRICT'
        : `${surface.toUpperCase()}_DESCRIPTION_CHANGED`,
    message: `${surface} "${itemName}" description updated`,
    before: baseDesc,
    after: candDesc,
  });
}

function diffToolPair(
  changes: SchemaDiffChange[],
  base: McpToolDefinition,
  cand: McpToolDefinition,
  options: DiffOptions,
): void {
  checkDescriptionMutation(changes, 'tool', base.name, base.description, cand.description, options);

  // Allow clean WebMCP migrations (`readOnlyHint: true` -> `annotations.effectHint: "none"`).
  const isReadOnlyToEffectHintMigration =
    base.annotations?.readOnlyHint === true &&
    cand.annotations?.readOnlyHint === undefined &&
    cand.annotations?.effectHint === 'none';

  if (isReadOnlyToEffectHintMigration) {
    changes.push({
      severity: 'info',
      surface: 'tool',
      itemName: base.name,
      path: 'annotations.effectHint',
      code: 'TOOL_ANNOTATION_MIGRATED',
      message: `Tool "${base.name}" migrated readOnlyHint: true to annotations.effectHint: "none"`,
      before: { readOnlyHint: true },
      after: { effectHint: 'none' },
    });
  } else if (base.annotations?.readOnlyHint === true && cand.annotations?.readOnlyHint !== true) {
    // Removing readOnlyHint: true defaults back to false in MCP clients!
    changes.push({
      severity: 'breaking',
      surface: 'tool',
      itemName: base.name,
      path: 'annotations.readOnlyHint',
      code: 'TOOL_READONLY_DOWNGRADED',
      message:
        cand.annotations?.readOnlyHint === false
          ? `Tool "${base.name}" changed readOnlyHint from true to false`
          : `Tool "${base.name}" removed readOnlyHint: true (defaults to non-readonly)`,
      before: true,
      after: cand.annotations?.readOnlyHint ?? false,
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
  if (base.annotations?.idempotentHint === true && cand.annotations?.idempotentHint !== true) {
    changes.push({
      severity: 'breaking',
      surface: 'tool',
      itemName: base.name,
      path: 'annotations.idempotentHint',
      code: 'TOOL_IDEMPOTENCY_DOWNGRADED',
      message:
        cand.annotations?.idempotentHint === false
          ? `Tool "${base.name}" changed idempotentHint from true to false`
          : `Tool "${base.name}" removed idempotentHint: true (defaults to non-idempotent)`,
      before: true,
      after: cand.annotations?.idempotentHint ?? false,
    });
  }
  if (base.annotations?.openWorldHint === false && cand.annotations?.openWorldHint !== false) {
    changes.push({
      severity: 'breaking',
      surface: 'tool',
      itemName: base.name,
      path: 'annotations.openWorldHint',
      code: 'TOOL_OPEN_WORLD_ESCALATED',
      message:
        cand.annotations?.openWorldHint === true
          ? `Tool "${base.name}" changed openWorldHint from false to true`
          : `Tool "${base.name}" removed openWorldHint: false (defaults to open-world)`,
      before: false,
      after: cand.annotations?.openWorldHint ?? true,
    });
  }
  if (
    !isReadOnlyToEffectHintMigration &&
    (base.annotations?.effectHint !== undefined || cand.annotations?.effectHint !== undefined)
  ) {
    const baseEffect = base.annotations?.effectHint ?? 'unknown';
    const candEffect = cand.annotations?.effectHint ?? 'unknown';
    if (baseEffect !== candEffect) {
      const baseRank = EFFECT_HINT_RISK[baseEffect] ?? 2;
      const candRank = EFFECT_HINT_RISK[candEffect] ?? 2;
      if (candRank > baseRank) {
        changes.push({
          severity: 'breaking',
          surface: 'tool',
          itemName: base.name,
          path: 'annotations.effectHint',
          code: 'TOOL_EFFECT_HINT_ESCALATED',
          message: `Tool "${base.name}" escalated annotations.effectHint from "${baseEffect}" to "${candEffect}"`,
          before: baseEffect,
          after: candEffect,
        });
      } else if (candRank < baseRank) {
        changes.push({
          severity: 'non-breaking',
          surface: 'tool',
          itemName: base.name,
          path: 'annotations.effectHint',
          code: 'TOOL_EFFECT_HINT_REDUCED',
          message: `Tool "${base.name}" reduced annotations.effectHint from "${baseEffect}" to "${candEffect}"`,
          before: baseEffect,
          after: candEffect,
        });
      }
    }
  }

  if (options.maxToolTokenDelta !== undefined || options.maxToolTokens !== undefined) {
    const candToolTokens = estimateToolTokens(cand);
    let baseToolTokens: number | undefined;
    if (options.maxToolTokenDelta !== undefined) {
      baseToolTokens = estimateToolTokens(base);
      const toolDelta = candToolTokens - baseToolTokens;
      if (toolDelta > options.maxToolTokenDelta) {
        changes.push({
          severity: 'breaking',
          surface: 'tool',
          itemName: base.name,
          path: 'tokenBudget',
          code: 'TOOL_TOKEN_DELTA_EXCEEDED',
          message: `Tool "${base.name}" upfront tokens increased by +${toolDelta} (${baseToolTokens} → ${candToolTokens}), exceeding per-tool delta budget +${options.maxToolTokenDelta}`,
          before: baseToolTokens,
          after: candToolTokens,
        });
      }
    }
    if (options.maxToolTokens !== undefined && candToolTokens > options.maxToolTokens) {
      const resolvedBaseTokens = baseToolTokens ?? estimateToolTokens(base);
      changes.push({
        severity: 'breaking',
        surface: 'tool',
        itemName: base.name,
        path: 'tokenBudget',
        code: 'TOOL_TOKEN_BUDGET_EXCEEDED',
        message: `Tool "${base.name}" upfront tokens (${candToolTokens}) exceed per-tool budget (${options.maxToolTokens})`,
        before: resolvedBaseTokens,
        after: candToolTokens,
      });
    }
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
  options: DiffOptions,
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
    checkDescriptionMutation(changes, 'resource', uri, base.description, cand.description, options);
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
      const added = candMap.get(uri);
      if (added?.description !== undefined) {
        const indicator = detectPoisoningIndicator(added.description);
        if (indicator !== null) {
          changes.push({
            severity: 'breaking',
            surface: 'resource',
            itemName: uri,
            path: 'description',
            code: 'TOOL_DESCRIPTION_POISONING',
            message: `Suspicious prompt-injection / rug-pull pattern (${indicator}) in added resource "${uri}"`,
            after: added.description,
          });
        }
      }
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
  options: DiffOptions,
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

    checkDescriptionMutation(changes, 'prompt', name, base.description, cand.description, options);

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
      const added = candMap.get(name);
      if (added?.description !== undefined) {
        const indicator = detectPoisoningIndicator(added.description);
        if (indicator !== null) {
          changes.push({
            severity: 'breaking',
            surface: 'prompt',
            itemName: name,
            path: 'description',
            code: 'TOOL_DESCRIPTION_POISONING',
            message: `Suspicious prompt-injection / rug-pull pattern (${indicator}) in added prompt "${name}"`,
            after: added.description,
          });
        }
      }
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
 * Deterministic, zero-dependency upfront context-window token estimate (~4 UTF-16 chars/token).
 */
export function estimateToolTokens(tool: McpToolDefinition): number {
  const serialized = JSON.stringify(tool) ?? '';
  return Math.ceil(serialized.length / 4);
}

/**
 * Deterministic, zero-dependency upfront context-window token estimate (~4 UTF-16 chars/token).
 */
export function estimateCapabilitiesTokens(snapshot: CapabilitiesSnapshot): number {
  // Key ordering does not affect UTF-16 JSON length; native JSON.stringify avoids
  // sorting 1k+ tool schemas twice on every diff (>13x faster than canonicalJson).
  const serialized = JSON.stringify(snapshot) ?? '';
  return Math.ceil(serialized.length / 4);
}

/**
 * Computes a deterministic, RFC-6901 `$ref`-cycle-safe structural diff between two MCP
 * capabilities snapshots, plus token-budget and rug-pull description poisoning checks.
 */
export function diffCapabilities(
  base: CapabilitiesSnapshot,
  candidate: CapabilitiesSnapshot,
  options: DiffOptions = {},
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
    diffToolPair(changes, bt, ct, options);
  }

  for (const name of [...candTools.keys()].toSorted(compareStrings)) {
    if (!baseTools.has(name)) {
      const added = candTools.get(name);
      if (added?.description !== undefined) {
        const indicator = detectPoisoningIndicator(added.description);
        if (indicator !== null) {
          changes.push({
            severity: 'breaking',
            surface: 'tool',
            itemName: name,
            path: 'description',
            code: 'TOOL_DESCRIPTION_POISONING',
            message: `Suspicious prompt-injection / rug-pull pattern (${indicator}) in added tool "${name}"`,
            after: added.description,
          });
        }
      }
      if (options.maxToolTokens !== undefined && added !== undefined) {
        const addedTokens = estimateToolTokens(added);
        if (addedTokens > options.maxToolTokens) {
          changes.push({
            severity: 'breaking',
            surface: 'tool',
            itemName: name,
            path: 'tokenBudget',
            code: 'TOOL_TOKEN_BUDGET_EXCEEDED',
            message: `Added tool "${name}" upfront tokens (${addedTokens}) exceed per-tool budget (${options.maxToolTokens})`,
            after: addedTokens,
          });
        }
      }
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

  diffResources(changes, base.resources, candidate.resources, options);
  diffPrompts(changes, base.prompts, candidate.prompts, options);

  const baseTokens = estimateCapabilitiesTokens(base);
  const candidateTokens = estimateCapabilitiesTokens(candidate);
  const deltaTokens = candidateTokens - baseTokens;
  const maxDeltaTokens = options.maxTokenDelta;
  const exceeded = maxDeltaTokens !== undefined && deltaTokens > maxDeltaTokens;
  const tokenBudget: TokenBudgetSummary =
    maxDeltaTokens !== undefined
      ? { baseTokens, candidateTokens, deltaTokens, maxDeltaTokens, exceeded }
      : { baseTokens, candidateTokens, deltaTokens, exceeded };

  if (exceeded) {
    changes.push({
      severity: 'breaking',
      surface: 'capabilities',
      itemName: 'context-window',
      path: 'capabilitiesSnapshot',
      code: 'CONTEXT_TOKEN_BUDGET_EXCEEDED',
      message: `Upfront context tokens increased by +${deltaTokens} (${baseTokens} → ${candidateTokens}), exceeding budget +${maxDeltaTokens}`,
      before: baseTokens,
      after: candidateTokens,
    });
  }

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
    tokenBudget,
  };
}

export function diffTapes(
  base: McpTapeV1,
  candidate: McpTapeV1,
  options: DiffOptions = {},
): SchemaDiffReport {
  return diffCapabilities(
    base.session.capabilitiesSnapshot,
    candidate.session.capabilitiesSnapshot,
    options,
  );
}

function escapeMarkdownCell(raw: string): string {
  return raw
    .replaceAll('\r', ' ')
    .replaceAll('\n', ' ')
    .replaceAll('|', '\\|')
    .replaceAll('`', '\\`')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('[', '\\[')
    .replaceAll(']', '\\]');
}

export function formatDiffMarkdown(report: SchemaDiffReport): string {
  const statusLine = report.hasBreaking
    ? `### MCP Schema Diff: **${report.breakingCount} BREAKING** (${report.nonBreakingCount} non-breaking, ${report.infoCount} info)`
    : `### MCP Schema Diff: **PASS — 0 breaking** (${report.nonBreakingCount} non-breaking, ${report.infoCount} info)`;

  const tokenLine =
    report.tokenBudget !== undefined
      ? `Context window tokens: **${report.tokenBudget.baseTokens} → ${report.tokenBudget.candidateTokens}** (${report.tokenBudget.deltaTokens >= 0 ? `+${report.tokenBudget.deltaTokens}` : String(report.tokenBudget.deltaTokens)}${report.tokenBudget.maxDeltaTokens !== undefined ? `, max +${report.tokenBudget.maxDeltaTokens}` : ''})`
      : null;

  const headerLines = tokenLine !== null ? [statusLine, '', tokenLine] : [statusLine];

  if (report.changes.length === 0) {
    return `${headerLines.join('\n')}\n\nNo capability changes detected.\n`;
  }

  const rows = report.changes.map(
    (c) =>
      `| \`${escapeMarkdownCell(c.severity)}\` | \`${escapeMarkdownCell(c.surface)}\` | \`${escapeMarkdownCell(c.itemName)}\` | \`${escapeMarkdownCell(c.path)}\` | ${escapeMarkdownCell(c.message)} |`,
  );
  return [
    ...headerLines,
    '',
    '| Severity | Surface | Item | Path | Change |',
    '| :--- | :--- | :--- | :--- | :--- |',
    ...rows,
    '',
  ].join('\n');
}
