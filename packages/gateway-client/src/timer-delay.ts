export const MAX_SAFE_TIMEOUT_DELAY_MS = 2_147_483_647;

export function resolveSafeTimeoutDelayMs(delayMs: number, opts?: { minMs?: number }): number {
  const rawMinMs = opts?.minMs ?? 1;
  const minMs = Number.isFinite(rawMinMs) ? Math.max(0, Math.floor(rawMinMs)) : 1;
  const delay = Number.isFinite(delayMs) ? Math.max(minMs, Math.floor(delayMs)) : minMs;
  return Math.min(MAX_SAFE_TIMEOUT_DELAY_MS, delay);
}

export function addSafeTimeoutDelayGraceMs(
  delayMs: number,
  graceMs: number,
  opts?: { minMs?: number },
): number {
  const withGrace = delayMs + graceMs;
  return resolveSafeTimeoutDelayMs(
    Number.isFinite(withGrace) ? withGrace : MAX_SAFE_TIMEOUT_DELAY_MS,
    opts,
  );
}

export function resolveFiniteTimeoutDelayMs(
  delayMs: number | null | undefined,
  fallbackMs: number,
  opts?: { minMs?: number },
): number {
  const candidateMs =
    typeof delayMs === "number" && Number.isFinite(delayMs) ? delayMs : fallbackMs;
  return resolveSafeTimeoutDelayMs(candidateMs, opts);
}
