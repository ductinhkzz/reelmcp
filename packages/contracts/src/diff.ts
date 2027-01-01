export type DiffSeverity = 'breaking' | 'non-breaking' | 'info';

type DiffSurface = 'tool' | 'resource' | 'prompt' | 'capabilities';

export interface SchemaDiffChange {
  readonly severity: DiffSeverity;
  readonly surface: DiffSurface;
  readonly itemName: string;
  readonly path: string;
  readonly code: string;
  readonly message: string;
  readonly before?: unknown;
  readonly after?: unknown;
}

export interface TokenBudgetSummary {
  readonly baseTokens: number;
  readonly candidateTokens: number;
  readonly deltaTokens: number;
  readonly maxDeltaTokens?: number;
  readonly exceeded: boolean;
}

export interface SchemaDiffReport {
  readonly hasBreaking: boolean;
  readonly breakingCount: number;
  readonly nonBreakingCount: number;
  readonly infoCount: number;
  readonly changes: readonly SchemaDiffChange[];
  readonly tokenBudget?: TokenBudgetSummary;
}
