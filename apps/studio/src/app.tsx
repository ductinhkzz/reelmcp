import { useEffect, useMemo, useState } from 'react';
import { Loader2, LockKeyhole, ShieldAlert } from 'lucide-react';
import type { VerifyReport } from '@ghost-alpha/reelmcp-contracts';
import { ChaosSandboxPanel } from '@/components/chaos-sandbox-panel';
import { DemoBanner } from '@/components/demo-banner';
import { HeaderBar, type StudioTab } from '@/components/header-bar';
import { SchemaDiffPanel } from '@/components/schema-diff-panel';
import { WaterfallPanel } from '@/components/waterfall-panel';
import {
  IS_DEMO_MODE,
  bootstrapSessionToken,
  fetchSession,
  loadCustomTapeText,
  simulateChaos,
  verifyCanaries,
} from '@/lib/api';
import type { StudioSessionPayload } from '@/lib/demo-engine';

export function App() {
  const [tokenReady] = useState(() => bootstrapSessionToken() !== null);
  const [session, setSession] = useState<StudioSessionPayload | null>(null);
  const [verifyReport, setVerifyReport] = useState<VerifyReport | null>(null);
  const [activeTab, setActiveTab] = useState<StudioTab>('waterfall');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(tokenReady);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (!tokenReady) return;
    void fetchSession()
      .then((data) => {
        setSession(data);
        setVerifyReport(data.verifyReport);
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => setLoading(false));
  }, [tokenReady]);

  const { exchangeCount, toolNames } = useMemo(() => {
    if (session === null) return { exchangeCount: 0, toolNames: [] as string[] };
    let count = 0;
    const names = new Set<string>();
    for (const entry of session.tape.session.entries) {
      if (entry.kind === 'exchange') {
        count += 1;
        if (entry.toolName !== undefined) names.add(entry.toolName);
      }
    }
    return { exchangeCount: count, toolNames: [...names] };
  }, [session]);

  const handleRunVerify = async (canaries: readonly string[]): Promise<void> => {
    const next = await verifyCanaries(canaries);
    setVerifyReport(next);
  };

  const handleLoadTapeFile = async (file: File): Promise<void> => {
    if (!IS_DEMO_MODE) return;
    try {
      const text = await file.text();
      const next = await loadCustomTapeText(text);
      setError(null);
      setSession(next);
      setVerifyReport(next.verifyReport);
      setActiveTab('waterfall');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  if (!tokenReady) {
    return (
      <div className="flex h-full items-center justify-center bg-zinc-950 p-6">
        <div className="flex max-w-md flex-col items-center gap-3 rounded-lg border border-zinc-800 bg-zinc-900 p-6 text-center">
          <LockKeyhole className="size-8 text-amber-400" />
          <h1 className="text-base font-semibold">Session Token Missing</h1>
          <p className="text-xs text-zinc-400">
            Open the exact URL printed by <code className="font-mono">reelmcp studio</code>{' '}
            including the <code className="font-mono">#token=...</code> fragment.
          </p>
        </div>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center bg-zinc-950 text-sm text-zinc-400">
        <Loader2 className="mr-2 size-4 animate-spin" />
        Loading ReelMCP Studio...
      </div>
    );
  }

  if (error !== null || session === null || verifyReport === null) {
    return (
      <div className="flex h-full items-center justify-center bg-zinc-950 p-6">
        <div className="flex max-w-md flex-col items-center gap-3 rounded-lg border border-rose-500/40 bg-zinc-900 p-6 text-center">
          <ShieldAlert className="size-8 text-rose-400" />
          <h1 className="text-base font-semibold">Failed to Load Studio</h1>
          <p className="text-xs text-zinc-400">{error ?? 'Unknown error'}</p>
        </div>
      </div>
    );
  }

  return (
    <div
      className="flex h-full flex-col bg-zinc-950 text-zinc-100"
      onDragOver={
        IS_DEMO_MODE
          ? (e) => {
              e.preventDefault();
              setDragging(true);
            }
          : undefined
      }
      onDragLeave={IS_DEMO_MODE ? () => setDragging(false) : undefined}
      onDrop={
        IS_DEMO_MODE
          ? (e) => {
              e.preventDefault();
              setDragging(false);
              const file = e.dataTransfer.files[0];
              if (file !== undefined) void handleLoadTapeFile(file);
            }
          : undefined
      }
    >
      <HeaderBar
        serverName={session.tape.session.serverInfo.name}
        serverVersion={session.tape.session.serverInfo.version}
        entryCount={exchangeCount}
        redactedCount={session.tape.session.redaction.redactedCount}
        breakingCount={session.diffReport?.breakingCount ?? 0}
        activeTab={activeTab}
        onTabChange={setActiveTab}
      />
      {IS_DEMO_MODE && <DemoBanner onLoadTapeFile={(file) => void handleLoadTapeFile(file)} />}
      {dragging && (
        <div className="border-b border-emerald-500/40 bg-emerald-500/20 px-4 py-2 text-center text-xs font-medium text-emerald-200">
          Drop .mcp-tape.json to inspect locally in your browser (zero upload)
        </div>
      )}
      <main className="flex min-h-0 flex-1 flex-col">
        {activeTab === 'waterfall' && (
          <WaterfallPanel
            tape={session.tape}
            verifyReport={verifyReport}
            isDemo={IS_DEMO_MODE}
            onRunVerify={handleRunVerify}
          />
        )}
        {activeTab === 'diff' && <SchemaDiffPanel report={session.diffReport} />}
        {activeTab === 'chaos' && (
          <ChaosSandboxPanel toolNames={toolNames} onSimulate={simulateChaos} />
        )}
      </main>
    </div>
  );
}
