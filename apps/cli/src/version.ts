import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Reads the CLI version dynamically from `package.json` (single source of truth).
 */
export function readCliVersion(): string {
  const pkgPath = resolve(dirname(fileURLToPath(import.meta.url)), '../package.json');
  const parsed: unknown = JSON.parse(readFileSync(pkgPath, 'utf8'));
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    typeof (parsed as Record<string, unknown>)['version'] !== 'string'
  ) {
    throw new Error(`Invalid package.json version at ${pkgPath}`);
  }
  return String((parsed as Record<string, unknown>)['version']);
}
