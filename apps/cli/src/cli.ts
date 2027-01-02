#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { runAuditCommand } from './commands/audit.js';
import { runCheckCommand } from './commands/check.js';
import { runDemoCommand } from './commands/demo.js';
import { runDiffCommand } from './commands/diff.js';
import { runLockCommand } from './commands/lock.js';
import { runRecordCommand } from './commands/record.js';
import { runReplayCommand } from './commands/replay.js';
import { runSnapshotCommand } from './commands/snapshot.js';
import { runStudioCommand } from './commands/studio.js';
import { runVerifyCommand } from './commands/verify.js';
import type { IoStreams } from './io.js';
import { readCliVersion } from './version.js';

function usageText(): string {
  return [
    'reelmcp — 100% Offline MCP Lockfile, Contract & Context-Token-Budget CI Gate',
    '',
    'Usage:',
    '  reelmcp audit [--config file] [--global] [--url http://...] [--max-tokens N] [--max-tool-tokens N] [--format text|markdown|json] [-- <cmd> ...]',
    '  reelmcp lock [--out ./reelmcp.lock.json] [--config file] [--url http://...] [-- <cmd> ...]',
    '  reelmcp check [--lock ./reelmcp.lock.json] [--config file] [--max-token-delta N] [--max-tool-token-delta N] [--max-tool-tokens N] [--strict-descriptions] [--format text|markdown|json]',
    '  reelmcp demo',
    '  reelmcp snapshot --out <tape.json> [--url http://...] [--header-env "Authorization=TOKEN"] [-- <cmd> [args...]]',
    '  reelmcp record --out <tape.json> [--secret-env ENV] [--ignore-arg <path>...] [--zero-telemetry] -- <cmd> [args...]',
    '  reelmcp record --out <tape.json> --upstream <http://...> [--port 0] [--ignore-arg <path>...]',
    '  reelmcp replay --tape <tape.json> [--transport stdio|http] [--match canonical-args|exact|sequence|fuzzy-subset] [--ignore-arg <path>...] [--chaos-config chaos.json] [--max-identical-calls N] [--max-total-calls N]',
    '  reelmcp verify --tape <tape.json> [--canary <secret>...] [--json]',
    '  reelmcp diff --base <old.tape.json> --candidate <new.tape.json> [--format text|json|markdown] [--max-token-delta N] [--max-tool-token-delta N] [--max-tool-tokens N] [--strict-descriptions]',
    '  reelmcp studio [--tape <tape.json>] [--base <base.tape.json>] [--port 4343]',
    '  reelmcp --version | --help',
    '',
  ].join('\n');
}

export async function runCli(
  argv: readonly string[],
  io: IoStreams = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr },
  signal: AbortSignal = new AbortController().signal,
): Promise<number> {
  const cmd = argv[0];
  if (cmd === undefined || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    io.stdout.write(usageText());
    return 0;
  }
  if (cmd === '--version' || cmd === '-v' || cmd === 'version') {
    io.stdout.write(`${readCliVersion()}\n`);
    return 0;
  }

  try {
    switch (cmd) {
      case 'audit':
        return await runAuditCommand(argv.slice(1), io, signal);
      case 'lock':
        return await runLockCommand(argv.slice(1), io, signal);
      case 'check':
        return await runCheckCommand(argv.slice(1), io, signal);
      case 'demo':
        return runDemoCommand(io);
      case 'snapshot':
        return await runSnapshotCommand(argv.slice(1), io, signal);
      case 'record':
        return await runRecordCommand(argv.slice(1), io, signal);
      case 'replay':
        return await runReplayCommand(argv.slice(1), io, signal);
      case 'verify':
        return await runVerifyCommand(argv.slice(1), io, signal);
      case 'diff':
        return await runDiffCommand(argv.slice(1), io, signal);
      case 'studio':
        return await runStudioCommand(argv.slice(1), io, signal);
      default:
        io.stderr.write(`Unknown command "${cmd}". Run "reelmcp --help" for usage.\n`);
        return 1;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr.write(`Error: ${message}\n`);
    return 1;
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (entry === undefined || entry.length === 0) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const controller = new AbortController();
  const handleSignal = (): void => {
    controller.abort();
  };
  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);

  runCli(process.argv.slice(2), undefined, controller.signal)
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      process.stderr.write(`Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
