import { Activity, GitCompareArrows, ShieldCheck, Zap } from 'lucide-react';

export type StudioTab = 'waterfall' | 'diff' | 'chaos';

interface HeaderBarProps {
  readonly serverName: string;
  readonly serverVersion: string;
  readonly entryCount: number;
  readonly redactedCount: number;
  readonly breakingCount: number;
  readonly activeTab: StudioTab;
  readonly onTabChange: (tab: StudioTab) => void;
}

export function HeaderBar({
  serverName,
  serverVersion,
  entryCount,
  redactedCount,
  breakingCount,
  activeTab,
  onTabChange,
}: HeaderBarProps) {
  const tabs: readonly {
    readonly id: StudioTab;
    readonly label: string;
    readonly icon: typeof Activity;
  }[] = [
    { id: 'waterfall', label: 'Waterfall & Canary', icon: Activity },
    { id: 'diff', label: 'Schema Diff', icon: GitCompareArrows },
    { id: 'chaos', label: 'Chaos Sandbox', icon: Zap },
  ];

  return (
    <header className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800 bg-zinc-900/90 px-4 py-2.5">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-2">
          <div className="flex size-7 items-center justify-center rounded-md bg-emerald-500 text-zinc-950">
            <ShieldCheck className="size-4" />
          </div>
          <div>
            <h1 className="text-sm font-semibold tracking-tight text-white">MCP Replay Studio</h1>
            <p className="font-mono text-[10px] text-zinc-400">
              {serverName} v{serverVersion}
            </p>
          </div>
        </div>

        <div className="hidden items-center gap-1.5 sm:flex">
          <span className="rounded bg-zinc-800 px-2 py-0.5 text-[11px] text-zinc-300">
            {entryCount} exchanges
          </span>
          <span className="rounded bg-sky-500/15 px-2 py-0.5 text-[11px] text-sky-300">
            {redactedCount} redacted
          </span>
          {breakingCount > 0 ? (
            <span className="rounded bg-rose-500/15 px-2 py-0.5 text-[11px] font-medium text-rose-300">
              {breakingCount} breaking
            </span>
          ) : (
            <span className="rounded bg-emerald-500/15 px-2 py-0.5 text-[11px] text-emerald-300">
              0 breaking
            </span>
          )}
        </div>
      </div>

      <nav className="flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-950 p-1">
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => onTabChange(tab.id)}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition ${
                active
                  ? 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/40'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <Icon className="size-3.5" />
              {tab.label}
            </button>
          );
        })}
      </nav>
    </header>
  );
}
