import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

export type DispatchProcessedNote = {
  outcome: "completed" | "skipped" | "error";
  reason?: string;
  errorType?:
    | "CHANNEL_DELIVERY_FAILED"
    | "CHANNEL_DELIVERY_UNCONFIRMED"
    | "CHANNEL_PARTIAL_DELIVERY"
    | "REPLY_SETTLEMENT_FAILED";
  agentId?: string;
};

export type DispatchTraceOutcome = Partial<DispatchProcessedNote> & { afterSequence?: number };
export type DispatchProcessedOutcomeSink = {
  current?: DispatchProcessedNote;
  afterSequence?: number;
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

export function resetDispatchProcessedOutcome(afterSequence: number): void {
  const sink = dispatchProcessedOutcomeSink.getStore();
  if (sink) {
    sink.current = undefined;
    sink.afterSequence = afterSequence;
  }
}

export function readDispatchProcessedOutcome(): DispatchTraceOutcome | undefined {
  const sink = dispatchProcessedOutcomeSink.getStore();
  return sink?.afterSequence === undefined
    ? sink?.current
    : { ...sink.current, afterSequence: sink.afterSequence };
}

export function noteDeliverySettlementFailure(): void {
  noteDispatchProcessedOutcome({ outcome: "error", errorType: "CHANNEL_DELIVERY_FAILED" });
}

export function noteDispatchProcessedOutcome(note: DispatchProcessedNote): void {
  const sink = dispatchProcessedOutcomeSink.getStore();
  if (sink) {
    sink.current = note;
  }
}
