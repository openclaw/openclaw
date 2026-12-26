import { selectBunLinuxProcessClock } from "./bun-linux-process-clock.js";

// Stock Bun (including 1.4.4) restarts hrtime and performance.now in each worker.
// Only the verified fork in scripts/lib/openclaw-bun.json shares native clocks across Bun workers.
function hasSharedBunClock(runtime: unknown): boolean {
  if (typeof runtime !== "object" || runtime === null || !("Bun" in runtime)) {
    return false;
  }
  const bun = runtime.Bun;
  return (
    typeof bun === "object" &&
    bun !== null &&
    "revision" in bun &&
    bun.revision === "d55c6cad7db88362d72d904b45f0208a876788dc"
  );
}

const threadsShareHostClock = !process.versions.bun || hasSharedBunClock(globalThis);
const readLinuxNs = threadsShareHostClock ? undefined : selectBunLinuxProcessClock();
const hostClock = process.hrtime;
const readWallMs = Date.now;
let wallMs = 0;
let tick = 0n;

export function readProcessClockNs(): bigint {
  if (threadsShareHostClock) {
    return hostClock.bigint();
  }
  if (readLinuxNs) {
    return readLinuxNs();
  }
  const now = readWallMs();
  tick = now === wallMs ? tick + 1n : 0n;
  wallMs = now;
  return BigInt(now) * 1_000_000n + tick;
}

const MAX_CLOCK_DRIFT_MS = 2;
let offsetMs = 0;

export function readProcessTimeMs(): number {
  if (readLinuxNs) {
    return Number(readLinuxNs()) / 1_000_000;
  }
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
