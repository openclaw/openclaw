import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

export type DispatchProcessedNote = {
  outcome: "completed" | "skipped" | "error";
  reason?: string;
  errorType?: "CHANNEL_DELIVERY_FAILED" | "CHANNEL_PARTIAL_DELIVERY" | "REPLY_SETTLEMENT_FAILED";
  agentId?: string;
};

export type DispatchProcessedOutcomeSink = { current?: DispatchProcessedNote };

const DISPATCH_PROCESSED_OUTCOME_SINK_KEY: unique symbol = Symbol.for(
  "openclaw.dispatchProcessedOutcomeSink",
);

const dispatchProcessedOutcomeSink = resolveGlobalSingleton<
  AsyncLocalStorage<DispatchProcessedOutcomeSink>
>(DISPATCH_PROCESSED_OUTCOME_SINK_KEY, () => new AsyncLocalStorage<DispatchProcessedOutcomeSink>());

export async function withDispatchProcessedOutcomeSink<T>(
  run: () => Promise<T>,
  sink: DispatchProcessedOutcomeSink = {},
): Promise<{ result: T; processedOutcome?: DispatchProcessedNote }> {
  const result = await dispatchProcessedOutcomeSink.run(sink, run);
  return { result, processedOutcome: sink.current };
}

export function readDispatchProcessedOutcome(): DispatchProcessedNote | undefined {
  return dispatchProcessedOutcomeSink.getStore()?.current;
}

export function noteDeliverySettlementFailure(): void {
  noteDispatchProcessedOutcome({ outcome: "error", errorType: "CHANNEL_DELIVERY_FAILED" });
}

export function noteDispatchProcessedOutcome(note: DispatchProcessedNote | undefined): void {
  const sink = dispatchProcessedOutcomeSink.getStore();
  if (sink) {
    sink.current = note;
  }
}
