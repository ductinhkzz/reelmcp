import { useMemo, useState } from 'react';
import { Play, Zap } from 'lucide-react';
import type { ChaosConfig } from '@ghost-alpha/reelmcp-contracts';
import type { ChaosSimulationResponse } from '@/lib/demo-engine';

interface ChaosSandboxPanelProps {
  readonly toolNames: readonly string[];
  readonly onSimulate: (config: ChaosConfig) => Promise<ChaosSimulationResponse>;
}

interface ChaosPreset {
  readonly id: string;
  readonly label: string;
  readonly build: (seed: string) => ChaosConfig;
}

function buildPresets(toolNames: readonly string[]): readonly ChaosPreset[] {
  const firstTool = toolNames[0] ?? '*';
  const secondTool = toolNames[1] ?? firstTool;
  const thirdTool = toolNames[2] ?? firstTool;

  return [
    {
      id: 'retry-429',
      label: `429 Retry-After on ${firstTool} (#0)`,
      build: (seed) => ({
        seed,
        rules: [
          {
            id: 'rate-limit-first',
            method: 'tools/call',
            toolPattern: firstTool,
            callIndices: [0],
            fault: { kind: 'http_status', status: 429, retryAfterSec: 2 },
          },
        ],
      }),
    },
    {
      id: 'latency-50',
      label: '50% Latency Spike (120–450 ms)',
      build: (seed) => ({
        seed,
        rules: [
          {
            id: 'random-latency',
            method: 'tools/call',
            probability: 0.5,
            fault: { kind: 'latency_spike', minMs: 120, maxMs: 450 },
          },
        ],
      }),
    },
    {
      id: 'stream-trunc',
      label: `SSE Stream Truncate (${secondTool}) + Tool Error (${thirdTool})`,
      build: (seed) => ({
        seed,
        rules: [
          {
            id: 'trunc-stream',
            method: 'tools/call',
            toolPattern: secondTool,
            callIndices: [0],
            fault: { kind: 'stream_truncate', emitCount: 1 },
          },
          {
            id: 'tool-fail',
            method: 'tools/call',
            toolPattern: thirdTool,
            callIndices: [0],
            fault: { kind: 'tool_error', message: 'Upstream dependency unavailable' },
          },
        ],
      }),
    },
  ];
}

export function ChaosSandboxPanel({ toolNames, onSimulate }: ChaosSandboxPanelProps) {
  const presets = useMemo(() => buildPresets(toolNames), [toolNames]);
  const [seed, setSeed] = useState('42');
  const [presetId, setPresetId] = useState('retry-429');
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ChaosSimulationResponse | null>(null);

  const handleRun = async (): Promise<void> => {
    const preset = presets.find((p) => p.id === presetId) ?? presets[0];
    if (preset === undefined) return;
    setRunning(true);
    try {
      const response = await onSimulate(preset.build(seed.trim() || '42'));
      setResult(response);
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto p-4">
      <div className="flex flex-wrap items-end justify-between gap-3 rounded-lg border border-zinc-800 bg-zinc-900/60 p-4">
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex flex-col gap-1">
            <label htmlFor="chaos-seed" className="text-[11px] font-medium text-zinc-400">
              Deterministic Seed
            </label>
            <input
              id="chaos-seed"
              value={seed}
              onChange={(e) => setSeed(e.target.value)}
              className="w-28 rounded-md border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 font-mono text-xs text-zinc-100 focus:border-emerald-500 focus:outline-none"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="chaos-preset" className="text-[11px] font-medium text-zinc-400">
              Fault Policy Preset
            </label>
            <select
              id="chaos-preset"
              value={presetId}
              onChange={(e) => setPresetId(e.target.value)}
              className="rounded-md border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100 focus:border-emerald-500 focus:outline-none"
            >
              {presets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        <button
          type="button"
          onClick={() => void handleRun()}
          disabled={running}
          className="inline-flex items-center gap-1.5 rounded-md bg-emerald-500 px-3.5 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50"
        >
          <Play className="size-3.5" />
          {running ? 'Simulating...' : 'Run Chaos Simulation'}
        </button>
      </div>

      {result === null ? (
        <div className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-zinc-800 p-8 text-center text-xs text-zinc-400">
          <div className="space-y-1">
            <Zap className="mx-auto size-6 text-amber-400" />
            <p>Pick a seed and fault preset, then run the deterministic ChaosEngine simulation.</p>
          </div>
        </div>
      ) : (
        <div className="overflow-auto rounded-lg border border-zinc-800">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-zinc-800 bg-zinc-900 text-[11px] uppercase text-zinc-400">
              <tr>
                <th className="px-3 py-2">#</th>
                <th className="px-3 py-2">Tool / Method</th>
                <th className="px-3 py-2">Call Index</th>
                <th className="px-3 py-2">Outcome</th>
                <th className="px-3 py-2">Fault Detail</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/80 bg-zinc-950">
              {result.outcomes.map((o) => (
                <tr key={o.seq}>
                  <td className="px-3 py-2 font-mono text-zinc-500">#{o.seq}</td>
                  <td className="px-3 py-2 font-mono text-zinc-100">{o.toolName ?? o.method}</td>
                  <td className="px-3 py-2 font-mono text-zinc-400">{o.callIndex}</td>
                  <td className="px-3 py-2">
                    {o.injected ? (
                      <span className="rounded bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] font-medium text-amber-300">
                        INJECT ({o.ruleId})
                      </span>
                    ) : (
                      <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
                        PASS
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2 font-mono text-[11px] text-zinc-300">
                    {o.fault !== null
                      ? `${o.fault.kind}${o.resolvedLatencyMs !== null ? ` (${o.resolvedLatencyMs} ms)` : ''}`
                      : 'Replayed normally from tape'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
