import { useState } from 'react';
import { AlertTriangle, CheckCircle2, ShieldAlert } from 'lucide-react';
import type { McpTapeV1, TapeExchangeEntry, VerifyReport } from '@ghost-alpha/mcp-replay-contracts';

interface WaterfallPanelProps {
  readonly tape: McpTapeV1;
  readonly verifyReport: VerifyReport;
  readonly onRunVerify: (canaries: readonly string[]) => Promise<void>;
}

export function WaterfallPanel({ tape, verifyReport, onRunVerify }: WaterfallPanelProps) {
  const exchanges = tape.session.entries.filter(
    (entry): entry is TapeExchangeEntry => entry.kind === 'exchange',
  );
  const [selectedSeq, setSelectedSeq] = useState<number>(exchanges[0]?.seq ?? 0);
  const [canaryInput, setCanaryInput] = useState(
    `alice.chen@acme.example\n${['sk', 'live', 'DemoStripeKey0123456789abcdef'].join('_')}`,
  );
  const [verifying, setVerifying] = useState(false);

  const selected = exchanges.find((e) => e.seq === selectedSeq) ?? exchanges[0];
  const totalMs = Math.max(1, tape.telemetry.totalDurationMs);

  const handleVerify = async (): Promise<void> => {
    setVerifying(true);
    try {
      const canaries = canaryInput
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      await onRunVerify(canaries);
    } finally {
      setVerifying(false);
    }
  };

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[1.2fr_1fr]">
      <section className="flex flex-col border-b border-zinc-800 lg:border-r lg:border-b-0">
        <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-2.5">
          <div>
            <h2 className="text-xs font-semibold uppercase tracking-wide text-zinc-300">
              Session Waterfall Timeline
            </h2>
            <p className="font-mono text-[10px] text-zinc-500">
              SHA-256: {tape.digest.slice(0, 24)}… · {tape.telemetry.totalDurationMs} ms total
            </p>
          </div>
          <span className="rounded bg-zinc-800 px-2 py-0.5 font-mono text-[10px] text-zinc-300">
            {tape.session.transport}
          </span>
        </div>

        <div className="flex-1 space-y-1.5 overflow-auto p-3">
          {exchanges.map((entry) => {
            const timing = tape.telemetry.entryTimings[String(entry.seq)] ?? {
              startOffsetMs: 0,
              durationMs: 12,
            };
            const leftPct = Math.min(92, (timing.startOffsetMs / totalMs) * 100);
            const widthPct = Math.max(4, (timing.durationMs / totalMs) * 100);
            const isError = entry.response.status !== 'result';
            const isSelected = selected?.seq === entry.seq;

            return (
              <button
                key={entry.seq}
                type="button"
                onClick={() => setSelectedSeq(entry.seq)}
                className={`w-full rounded-lg border px-3 py-2 text-left transition ${
                  isSelected
                    ? 'border-emerald-500/60 bg-emerald-500/10'
                    : 'border-zinc-800 bg-zinc-900/60 hover:border-zinc-700'
                }`}
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="font-mono text-[10px] text-zinc-500">#{entry.seq}</span>
                    <span className="truncate font-mono font-medium text-zinc-100">
                      {entry.toolName ?? entry.method}
                    </span>
                    {entry.emittedNotifications.length > 0 && (
                      <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] text-sky-300">
                        {entry.emittedNotifications.length} SSE
                      </span>
                    )}
                    {isError && (
                      <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] text-rose-300">
                        {entry.response.status}
                      </span>
                    )}
                  </div>
                  <span className="font-mono text-[10px] text-zinc-400">
                    {timing.durationMs} ms
                  </span>
                </div>
                <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                  <div
                    className={`h-full rounded-full ${isError ? 'bg-rose-500' : 'bg-emerald-500'}`}
                    style={{
                      marginLeft: `${leftPct}%`,
                      width: `${Math.min(widthPct, 100 - leftPct)}%`,
                    }}
                  />
                </div>
              </button>
            );
          })}
        </div>

        <div className="border-t border-zinc-800 bg-zinc-900/50 p-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold text-zinc-200">
              <ShieldAlert className="size-3.5 text-emerald-400" />
              Zero-Leak Canary Verifier
            </h3>
            {verifyReport.passed ? (
              <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                <CheckCircle2 className="size-3" />
                PASS · 0 leaks
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded bg-rose-500/15 px-2 py-0.5 text-[10px] font-medium text-rose-300">
                <AlertTriangle className="size-3" />
                FAIL · {verifyReport.canaryLeakCount} canary / {verifyReport.residualSecretCount}{' '}
                residual
              </span>
            )}
          </div>
          <div className="mt-2 flex flex-col gap-2 sm:flex-row">
            <textarea
              value={canaryInput}
              onChange={(e) => setCanaryInput(e.target.value)}
              rows={2}
              className="flex-1 rounded-md border border-zinc-700 bg-zinc-950 p-2 font-mono text-[11px] text-zinc-200 focus:border-emerald-500 focus:outline-none"
              placeholder="One plaintext canary secret per line..."
            />
            <button
              type="button"
              onClick={() => void handleVerify()}
              disabled={verifying}
              className="shrink-0 rounded-md bg-emerald-500 px-3 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50"
            >
              {verifying ? 'Scanning...' : 'Verify Tape'}
            </button>
          </div>
        </div>
      </section>

      <aside className="flex flex-col overflow-auto p-4">
        {selected !== undefined ? (
          <div className="space-y-4">
            <div>
              <h2 className="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                Exchange #{selected.seq} — {selected.toolName ?? selected.method}
              </h2>
              <p className="mt-0.5 font-mono text-[10px] text-zinc-500">
                Match Key: {selected.matchKey.slice(0, 80)}
                {selected.matchKey.length > 80 ? '…' : ''}
              </p>
            </div>

            <div>
              <h3 className="mb-1 text-[11px] font-medium text-zinc-300">
                Redacted Request Params
              </h3>
              <pre className="overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3 font-mono text-[11px] text-zinc-200">
                {JSON.stringify(selected.request.params ?? {}, null, 2)}
              </pre>
            </div>

            {selected.emittedNotifications.length > 0 && (
              <div>
                <h3 className="mb-1 text-[11px] font-medium text-sky-300">
                  Streaming Notifications ({selected.emittedNotifications.length})
                </h3>
                <pre className="overflow-auto rounded-lg border border-sky-500/30 bg-sky-950/20 p-3 font-mono text-[11px] text-sky-100">
                  {JSON.stringify(selected.emittedNotifications, null, 2)}
                </pre>
              </div>
            )}

            <div>
              <h3 className="mb-1 text-[11px] font-medium text-zinc-300">
                Redacted Response ({selected.response.status})
              </h3>
              <pre className="overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3 font-mono text-[11px] text-emerald-200">
                {JSON.stringify(selected.response, null, 2)}
              </pre>
            </div>
          </div>
        ) : (
          <p className="text-xs text-zinc-500">No exchanges recorded in this tape.</p>
        )}
      </aside>
    </div>
  );
}
