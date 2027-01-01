import { useEffect, useRef, useState } from 'react';
import { Check, Copy, ExternalLink, Sparkles, Upload } from 'lucide-react';

const CLI_CMD = 'npx @ghost-alpha/reelmcp studio --tape session.mcp-tape.json';

interface DemoBannerProps {
  readonly onLoadTapeFile?: (file: File) => void;
}

export function DemoBanner({ onLoadTapeFile }: DemoBannerProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const handleCopy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(CLI_CMD);
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1800);
    } catch {
      // Clipboard may be restricted in headless contexts.
    }
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-emerald-500/30 bg-emerald-500/10 px-4 py-1.5 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
          <Sparkles className="size-3" />
          Interactive Demo
        </span>
        <span className="text-zinc-300">
          Runs real <code className="font-mono text-emerald-300">@ghost-alpha/reelmcp-core</code> in
          your browser · Drop any <code className="font-mono text-emerald-300">.mcp-tape.json</code>{' '}
          locally
        </span>
      </div>
      <div className="flex items-center gap-2">
        {onLoadTapeFile !== undefined && (
          <>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file !== undefined) onLoadTapeFile(file);
                e.currentTarget.value = '';
              }}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/40 bg-zinc-900 px-2 py-1 text-[10px] font-medium text-emerald-200 hover:bg-zinc-800"
            >
              <Upload className="size-3" />
              Open Tape
            </button>
          </>
        )}
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1 font-mono text-[10px] text-zinc-200 hover:bg-zinc-800"
        >
          {copied ? <Check className="size-3 text-emerald-400" /> : <Copy className="size-3" />}
          {copied ? 'Copied!' : CLI_CMD}
        </button>
        <a
          href="https://github.com/ductinhkzz/reelmcp"
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 text-[11px] text-zinc-300 hover:text-white"
        >
          GitHub
          <ExternalLink className="size-3" />
        </a>
      </div>
    </div>
  );
}
