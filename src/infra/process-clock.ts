// Bun 1.5.0 and later restart process.hrtime and performance.now in every worker thread.
const threadsShareHostClock = !process.versions.bun || process.versions.bun.startsWith("1.4.");
const hostClock = process.hrtime;
const readWallMs = Date.now;
let wallMs = 0;
let tick = 0n;

export function readProcessClockNs(): bigint {
  if (threadsShareHostClock) {
    return hostClock.bigint();
  }
  const now = readWallMs();
  tick = now === wallMs ? tick + 1n : 0n;
  wallMs = now;
  return BigInt(now) * 1_000_000n + tick;
}

const MAX_CLOCK_DRIFT_MS = 2;
let offsetMs = 0;

export function readProcessTimeMs(): number {
  const threadMs = performance.now();
  if (threadsShareHostClock) {
    return threadMs;
  }
  const currentOffsetMs = readWallMs() - threadMs;
  if (Math.abs(currentOffsetMs - offsetMs) > MAX_CLOCK_DRIFT_MS) {
    offsetMs = currentOffsetMs;
  }
  return threadMs + offsetMs;
}
