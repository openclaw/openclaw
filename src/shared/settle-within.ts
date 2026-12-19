import { raceWithTimeout } from "../../packages/retry/src/index.js";
export async function settlesWithin(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<boolean> {
  return await raceWithTimeout(
    promise.then(() => true),
    timeoutMs,
    () => false,
    { ref: false },
  );
}
