import { useEffect, useRef, useState } from 'react';
import { Check, Copy, GitCompareArrows } from 'lucide-react';
import type { SchemaDiffReport } from '@ghost-alpha/reelmcp-contracts';
import { formatDiffMarkdown } from '@ghost-alpha/reelmcp-core';

interface SchemaDiffPanelProps {
  readonly report: SchemaDiffReport | null;
}

export function SchemaDiffPanel({ report }: SchemaDiffPanelProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  if (report === null) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-center">
        <div className="max-w-md space-y-2 rounded-lg border border-zinc-800 bg-zinc-900/60 p-6">
          <GitCompareArrows className="mx-auto size-7 text-zinc-500" />
          <h2 className="text-sm font-semibold text-zinc-200">No Baseline Tape Loaded</h2>
          <p className="text-xs text-zinc-400">
            Pass <code className="font-mono text-zinc-200">--base old.mcp-tape.json</code> to{' '}
            <code className="font-mono text-zinc-200">reelmcp studio</code> to compare schemas.
          </p>
        </div>
      </div>
    );
  }

  const handleCopyMarkdown = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(formatDiffMarkdown(report));
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1800);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto p-4">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-white">
            Structural JSON Schema Breaking-Change Diff
          </h2>
          <p className="text-xs text-zinc-400">
            Contravariant <code className="font-mono text-zinc-200">inputSchema</code> · Covariant{' '}
            <code className="font-mono text-zinc-200">outputSchema</code> · RFC-6901{' '}
            <code className="font-mono text-zinc-200">$ref</code> cycle-safe traversal
            {report.tokenBudget !== undefined
              ? ` · Tokens: ${report.tokenBudget.baseTokens} → ${report.tokenBudget.candidateTokens} (${report.tokenBudget.deltaTokens >= 0 ? `+${report.tokenBudget.deltaTokens}` : String(report.tokenBudget.deltaTokens)})`
              : ''}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="rounded bg-rose-500/15 px-2.5 py-1 text-xs font-medium text-rose-300">
            {report.breakingCount} breaking
          </span>
          <span className="rounded bg-amber-500/15 px-2.5 py-1 text-xs text-amber-300">
            {report.nonBreakingCount} non-breaking
          </span>
          <span className="rounded bg-zinc-800 px-2.5 py-1 text-xs text-zinc-300">
            {report.infoCount} info
          </span>
          <button
            type="button"
            onClick={() => void handleCopyMarkdown()}
            className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-800"
          >
            {copied ? (
              <Check className="size-3.5 text-emerald-400" />
            ) : (
              <Copy className="size-3.5" />
            )}
            {copied ? 'Copied Markdown' : 'Copy Markdown'}
          </button>
        </div>
      </div>

      <div className="overflow-auto rounded-lg border border-zinc-800">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-zinc-800 bg-zinc-900 text-[11px] uppercase text-zinc-400">
            <tr>
              <th className="px-3 py-2">Severity</th>
              <th className="px-3 py-2">Surface</th>
              <th className="px-3 py-2">Item</th>
              <th className="px-3 py-2">Path</th>
              <th className="px-3 py-2">Change</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-800/80 bg-zinc-950">
            {report.changes.map((change, idx) => (
              <tr key={`${change.code}-${change.itemName}-${idx}`} className="hover:bg-zinc-900/50">
                <td className="px-3 py-2">
                  <span
                    className={`inline-block rounded px-1.5 py-0.5 font-mono text-[10px] font-medium ${
                      change.severity === 'breaking'
                        ? 'bg-rose-500/20 text-rose-300'
                        : change.severity === 'non-breaking'
                          ? 'bg-amber-500/20 text-amber-300'
                          : 'bg-zinc-800 text-zinc-300'
                    }`}
                  >
                    {change.severity}
                  </span>
                </td>
                <td className="px-3 py-2 font-mono text-zinc-400">{change.surface}</td>
                <td className="px-3 py-2 font-mono font-medium text-zinc-100">{change.itemName}</td>
                <td className="px-3 py-2 font-mono text-zinc-400">{change.path}</td>
                <td className="px-3 py-2 text-zinc-200">{change.message}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
