import { registerSignalExitBarrier } from "../cli/signal-exit-barrier.js";
import { throwSettledAggregate } from "../infra/error-graph-internal.js";

const finalizers = new Set<() => Promise<void>>();

export function registerActiveDebugProxyCapture(finalize: () => Promise<void>): () => void {
  finalizers.add(finalize);
  const unregisterSignalBarrier = registerSignalExitBarrier(finalize);
  return () => {
    finalizers.delete(finalize);
    unregisterSignalBarrier();
  };
}

export async function finalizeActiveDebugProxyCaptures(): Promise<void> {
  const results = await Promise.allSettled(
    [...finalizers].map(async (finalize) => await finalize()),
  );
  throwSettledAggregate(results, "Capture finalization failed.");
}
