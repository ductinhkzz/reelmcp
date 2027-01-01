export function extractToolName(method: string, params: unknown): string | undefined {
  if (method !== 'tools/call') return undefined;
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return undefined;
  const name = (params as Record<string, unknown>)['name'];
  return typeof name === 'string' && name.length > 0 ? name : undefined;
}
