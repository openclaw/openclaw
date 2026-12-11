const TTL_MS = 30 * 60_000;
const FAST_SAMPLES_TO_CLEAR = 3;

function storageKey(url: string): string | undefined {
  const endpoint = URL.parse(url);
  return endpoint?.protocol === "wss:"
    ? `openclaw.gateway.slowCompression:${endpoint.origin}`
    : undefined;
}

function readVerdict(key: string, now: number): { slowAt: number; fastCount: number } | null {
  const raw = window.localStorage.getItem(key);
  if (!raw) {
    return null;
  }
  const verdict = JSON.parse(raw);
  if (
    !Number.isFinite(verdict?.slowAt) ||
    verdict.slowAt > now ||
    now - verdict.slowAt >= TTL_MS ||
    !Number.isInteger(verdict.fastCount) ||
    verdict.fastCount < 0 ||
    verdict.fastCount >= FAST_SAMPLES_TO_CLEAR
  ) {
    window.localStorage.removeItem(key);
    return null;
  }
  return verdict;
}

export function readSlowCompressionHint(url: string, now: number): boolean {
  const key = storageKey(url);
  try {
    return !!key && readVerdict(key, now) !== null;
  } catch {
    return false;
  }
}

export function recordSlowCompressionSample(url: string, slow: boolean, now: number): void {
  const key = storageKey(url);
  if (!key) {
    return;
  }
  try {
    if (slow) {
      window.localStorage.setItem(key, JSON.stringify({ slowAt: now, fastCount: 0 }));
      return;
    }
    const verdict = readVerdict(key, now);
    if (!verdict) {
      return;
    }
    verdict.fastCount++;
    if (verdict.fastCount >= FAST_SAMPLES_TO_CLEAR) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(verdict));
    }
  } catch {
    // Storage may be blocked by the browser. Leave compression unhinted.
  }
}
