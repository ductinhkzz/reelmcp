#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKSPACE_PACKAGE_JSONS = [
  'package.json',
  'packages/contracts/package.json',
  'packages/core/package.json',
  'packages/transports/package.json',
  'apps/cli/package.json',
  'apps/studio/package.json',
];

const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;

function usageError(message) {
  console.error(
    `${message}\n\nUsage: pnpm run release <patch|minor|major|X.Y.Z> [--dry-run] [--push]`,
  );
  process.exit(2);
}

function parseArgs(argv) {
  let target = undefined;
  let dryRun = false;
  let shouldPush = false;

  for (const arg of argv) {
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--push') shouldPush = true;
    else if (arg.startsWith('-')) usageError(`Unknown option: ${arg}`);
    else if (target === undefined) target = arg;
    else usageError(`Unexpected extra argument: ${arg}`);
  }

  if (target === undefined) usageError('Missing release target version or bump type.');
  return { target, dryRun, shouldPush };
}

function computeNextVersion(currentVersion, target) {
  const m = SEMVER_PATTERN.exec(currentVersion);
  if (m === null) {
    throw new Error(`Current version is not valid X.Y.Z SemVer: ${currentVersion}`);
  }
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (target === 'patch') return `${major}.${minor}.${patch + 1}`;
  if (target === 'minor') return `${major}.${minor + 1}.0`;
  if (target === 'major') return `${major + 1}.0.0`;
  if (!SEMVER_PATTERN.test(target)) {
    usageError(`Invalid version target "${target}". Use patch, minor, major, or X.Y.Z.`);
  }
  if (target === currentVersion) {
    throw new Error(`Target version ${target} matches current version.`);
  }
  return target;
}

function runCommand(command, args, cwd, inherit = true) {
  return execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  });
}

function main() {
  const { target, dryRun, shouldPush } = parseArgs(process.argv.slice(2));
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const currentVersion = rootPkg.version;
  const nextVersion = computeNextVersion(currentVersion, target);
  const tagName = `v${nextVersion}`;

  if (dryRun) {
    console.log(`Dry run: ${currentVersion} -> ${nextVersion} (tag ${tagName})`);
    for (const relPath of WORKSPACE_PACKAGE_JSONS) console.log(`  - ${relPath}`);
    return;
  }

  if (runCommand('git', ['status', '--porcelain'], repoRoot, false).trim().length > 0) {
    throw new Error('Working tree must be clean before creating a release.');
  }
  const branch = runCommand('git', ['branch', '--show-current'], repoRoot, false).trim();
  if (branch !== 'main') {
    throw new Error(`Releases must be cut from main (current branch: ${branch || 'detached'}).`);
  }
  if (runCommand('git', ['tag', '--list', tagName], repoRoot, false).trim().length > 0) {
    throw new Error(`Tag ${tagName} already exists.`);
  }

  for (const relPath of WORKSPACE_PACKAGE_JSONS) {
    const absPath = join(repoRoot, relPath);
    const parsed = JSON.parse(readFileSync(absPath, 'utf8'));
    parsed.version = nextVersion;
    writeFileSync(absPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  }

  runCommand('pnpm', ['format'], repoRoot);
  runCommand('pnpm', ['check'], repoRoot);
  runCommand('git', ['add', ...WORKSPACE_PACKAGE_JSONS], repoRoot);
  runCommand('git', ['commit', '-m', `chore(release): ${tagName}`], repoRoot);
  runCommand('git', ['tag', '-a', tagName, '-m', `Release ${tagName}`], repoRoot);

  if (shouldPush) {
    runCommand('git', ['push', 'origin', 'main', tagName], repoRoot);
  } else {
    console.log(`Created commit and tag ${tagName}. Run:\n  git push origin main ${tagName}`);
  }
}

main();
