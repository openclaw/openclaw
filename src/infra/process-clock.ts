// Stock Bun (including 1.4.4) restarts hrtime and performance.now in each worker.
// Only the verified fork in scripts/lib/openclaw-bun.json can use native clocks on Bun.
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
