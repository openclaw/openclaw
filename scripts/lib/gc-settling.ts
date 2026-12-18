import { setImmediate } from "node:timers/promises";

export async function collectGarbage(
  passes: number,
  settle: () => Promise<unknown> = setImmediate,
) {
  for (let pass = 0; pass < passes; pass++) {
    await settle();
    globalThis.gc!();
  }
}
