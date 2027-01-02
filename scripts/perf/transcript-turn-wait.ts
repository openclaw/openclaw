import assert from "node:assert/strict";
import { isRecord } from "../../packages/normalization-core/src/record-coerce.ts";

export async function waitForTranscriptTurn(
  rpc: (method: string, params: unknown, timeoutMs?: number) => Promise<unknown>,
  runId: string,
) {
  // A queued follow-up can return immediately. Keep the original server and wire deadlines.
  const deadline = performance.now() + 100_000;
  let timeoutMs = 100_000;
  let pendingWaits = 0;
  while (timeoutMs > 0) {
    const settled = await rpc("agent.wait", { runId, timeoutMs }, timeoutMs + 20_000);
    assert(isRecord(settled) && settled.runId === runId, "Expected agent.wait for this turn");
    if (settled.status !== "pending") {
      return { settled, pendingWaits };
    }
    pendingWaits++;
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      break;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, Math.min(25, remaining));
    });
    timeoutMs = Math.floor(deadline - performance.now());
  }
  throw new Error("Turn still queued at the agent.wait deadline");
}
