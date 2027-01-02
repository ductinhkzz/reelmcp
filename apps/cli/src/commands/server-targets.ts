import { randomBytes } from 'node:crypto';
import type { AuditServerInput } from '@ghost-alpha/reelmcp-core';
import {
  discoverMcpServers,
  snapshotHttpServer,
  snapshotStdioServer,
  type DiscoveredMcpServer,
} from '@ghost-alpha/reelmcp-transports';

export function parseHttpHeaders(
  headerPairs: readonly string[] | undefined,
  headerEnvPairs: readonly string[] | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const raw of headerPairs ?? []) {
    const colonIdx = raw.indexOf(':');
    if (colonIdx <= 0) {
      throw new Error(`Invalid --header value "${raw}". Expected "Name: Value".`);
    }
    const name = raw.slice(0, colonIdx).trim();
    const val = raw.slice(colonIdx + 1).trim();
    if (name.length === 0) {
      throw new Error(`Invalid --header name in "${raw}".`);
    }
    headers[name] = val;
  }
  for (const raw of headerEnvPairs ?? []) {
    const eqIdx = raw.indexOf('=');
    if (eqIdx <= 0) {
      throw new Error(`Invalid --header-env value "${raw}". Expected "HeaderName=ENV_VAR".`);
    }
    const name = raw.slice(0, eqIdx).trim();
    const envVar = raw.slice(eqIdx + 1).trim();
    const val = env[envVar];
    if (val === undefined || val.length === 0) {
      throw new Error(`Environment variable "${envVar}" for header "${name}" is missing or empty.`);
    }
    headers[name] = val;
  }
  return headers;
}

export interface TargetResolutionOptions {
  readonly configPath?: string;
  readonly includeGlobal?: boolean;
  readonly url?: string;
  readonly name?: string;
  readonly header?: readonly string[];
  readonly headerEnv?: readonly string[];
  readonly commandArgs: readonly string[];
}

export function resolveServerTargets(options: TargetResolutionOptions): DiscoveredMcpServer[] {
  if (options.url !== undefined) {
    const headers = parseHttpHeaders(options.header, options.headerEnv);
    const derivedName =
      options.name ??
      (() => {
        try {
          return new URL(options.url).hostname;
        } catch {
          return 'http-server';
        }
      })();
    return [
      {
        name: derivedName,
        sourceFile: 'cli',
        transport: 'streamable-http',
        url: options.url,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      },
    ];
  }

  const command = options.commandArgs[0];
  if (command !== undefined && command.length > 0) {
    return [
      {
        name: options.name ?? command,
        sourceFile: 'cli',
        transport: 'stdio',
        command,
        args: options.commandArgs.slice(1),
      },
    ];
  }

  return discoverMcpServers({
    ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
    ...(options.includeGlobal === true ? { includeGlobal: true } : {}),
  });
}

export async function snapshotTargetsInMemory(
  targets: readonly DiscoveredMcpServer[],
  timeoutMs: number,
  signal: AbortSignal,
): Promise<AuditServerInput[]> {
  const secretKey = randomBytes(32);

  return Promise.all(
    targets.map(async (target): Promise<AuditServerInput> => {
      try {
        const tape =
          target.transport === 'streamable-http'
            ? await snapshotHttpServer({
                url: target.url,
                ...(target.headers !== undefined ? { headers: target.headers } : {}),
                secretKey,
                timeoutMs,
                redactionPolicy: { enabled: true, keyLabel: 'ephemeral-audit' },
                zeroTelemetry: true,
                signal,
              })
            : await snapshotStdioServer({
                command: target.command,
                args: target.args,
                ...(target.env !== undefined ? { env: target.env } : {}),
                secretKey,
                timeoutMs,
                redactionPolicy: { enabled: true, keyLabel: 'ephemeral-audit' },
                zeroTelemetry: true,
                signal,
              });
        return {
          ok: true,
          name: target.name,
          transport: target.transport,
          serverInfo: tape.session.serverInfo,
          capabilitiesSnapshot: tape.session.capabilitiesSnapshot,
        };
      } catch (err) {
        return {
          ok: false,
          name: target.name,
          transport: target.transport,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }),
  );
}
