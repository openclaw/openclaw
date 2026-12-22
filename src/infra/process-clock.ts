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
