import type { ChaosConfig, VerifyReport } from '@ghost-alpha/reelmcp-contracts';
import type { ChaosSimulationResponse, StudioSessionPayload } from './demo-engine';

export const IS_DEMO_MODE = import.meta.env.MODE === 'demo';

let inMemoryToken: string | null = null;

export function bootstrapSessionToken(): string | null {
  if (IS_DEMO_MODE) return 'demo-session';
  if (inMemoryToken !== null) return inMemoryToken;

  const hash = window.location.hash;
  if (hash.length > 1) {
    const params = new URLSearchParams(hash.slice(1));
    const token = params.get('token');
    if (token !== null && /^[a-f0-9]{32,}$/i.test(token)) {
      inMemoryToken = token;
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
      return inMemoryToken;
    }
  }
  return null;
}

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  const token = bootstrapSessionToken();
  return {
    ...extra,
    ...(token !== null ? { 'X-ReelMcp-Token': token } : {}),
  };
}

export async function fetchSession(): Promise<StudioSessionPayload> {
  if (IS_DEMO_MODE) {
    const { demoFetchSession } = await import('./demo-engine');
    return demoFetchSession();
  }
  const res = await fetch('/api/session', { headers: authHeaders() });
  if (!res.ok) throw new Error(`HTTP ${res.status}: failed to load session`);
  return (await res.json()) as StudioSessionPayload;
}

export async function verifyCanaries(canaries: readonly string[]): Promise<VerifyReport> {
  if (IS_DEMO_MODE) {
    const { demoVerifyCanaries } = await import('./demo-engine');
    return demoVerifyCanaries(canaries);
  }
  const res = await fetch('/api/verify', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ canaries }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: verify failed`);
  return (await res.json()) as VerifyReport;
}

export async function loadCustomTapeText(rawText: string): Promise<StudioSessionPayload> {
  if (!IS_DEMO_MODE) {
    throw new Error('Custom tape drag-and-drop is available in standalone Demo mode');
  }
  const { demoLoadCustomTapeFromText } = await import('./demo-engine');
  return demoLoadCustomTapeFromText(rawText);
}

export async function simulateChaos(config: ChaosConfig): Promise<ChaosSimulationResponse> {
  if (IS_DEMO_MODE) {
    const { demoSimulateChaos } = await import('./demo-engine');
    return demoSimulateChaos(config);
  }
  const res = await fetch('/api/chaos-simulate', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(config),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: chaos simulation failed`);
  return (await res.json()) as ChaosSimulationResponse;
}
