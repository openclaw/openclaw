import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

export type DispatchProcessedNote = {
  outcome: "completed" | "skipped" | "error";
  reason?: string;
  errorType?: "CHANNEL_DELIVERY_FAILED" | "CHANNEL_PARTIAL_DELIVERY" | "REPLY_SETTLEMENT_FAILED";
  agentId?: string;
};

export type DispatchProcessedOutcomeSink = {
  current?: DispatchProcessedNote;
  failedSettlements?: WeakSet<object>;
};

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

export function markFailedReplySettlement(attempt: object): void {
  const sink = dispatchProcessedOutcomeSink.getStore();
  if (sink) {
    (sink.failedSettlements ??= new WeakSet()).add(attempt);
  }
}

export function takeFailedReplySettlement(attempt: object): boolean {
  return dispatchProcessedOutcomeSink.getStore()?.failedSettlements?.delete(attempt) ?? false;
}

const failurePriority = {
  REPLY_SETTLEMENT_FAILED: 1,
  CHANNEL_DELIVERY_FAILED: 2,
  CHANNEL_PARTIAL_DELIVERY: 3,
};

export function deliveryFailurePriority(errorType: DispatchProcessedNote["errorType"]): number {
  return errorType ? failurePriority[errorType] : 0;
}

export function noteDispatchSettlementFailure(
  errorType: NonNullable<DispatchProcessedNote["errorType"]>,
): void {
  const previous = readDispatchProcessedOutcome()?.errorType;
  if (deliveryFailurePriority(errorType) > deliveryFailurePriority(previous)) {
    noteDispatchProcessedOutcome({ outcome: "error", errorType });
  }
}

export function noteDispatchProcessedOutcome(note: DispatchProcessedNote): void {
  const sink = dispatchProcessedOutcomeSink.getStore();
  if (sink) {
    sink.current = note;
  }
}
