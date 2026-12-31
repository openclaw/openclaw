import { AsyncLocalStorage } from "node:async_hooks";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isChannelPartialDeliveryError } from "../../channels/turn/partial-delivery-error.js";
import {
  isOutboundDeliveryError,
  isPlatformMessageNotDispatchedError,
} from "../../infra/outbound/deliver-types.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

export type DispatchProcessedNote = {
  outcome: "completed" | "skipped" | "error";
  reason?: string;
  errorType?: "CHANNEL_DELIVERY_FAILED" | "CHANNEL_PARTIAL_DELIVERY" | "REPLY_SETTLEMENT_FAILED";
  agentId?: string;
};

export type DispatchProcessedOutcomeSink = {
  current?: DispatchProcessedNote;
  settledFailure?: DispatchProcessedNote["errorType"];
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
  const sink = dispatchProcessedOutcomeSink.getStore();
  const errorType = sink?.settledFailure;
  return errorType &&
    deliveryFailurePriority(errorType) > deliveryFailurePriority(sink.current?.errorType)
    ? { outcome: "error", errorType }
    : sink?.current;
}

export function noteSettledReplyFailure(
  errorType: NonNullable<DispatchProcessedNote["errorType"]>,
): void {
  const sink = dispatchProcessedOutcomeSink.getStore();
  if (sink && deliveryFailurePriority(errorType) > deliveryFailurePriority(sink.settledFailure)) {
    sink.settledFailure = errorType;
  }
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

export function classifyReplySettlementError(
  error: unknown,
  fallback: "CHANNEL_DELIVERY_FAILED" | "REPLY_SETTLEMENT_FAILED" = "REPLY_SETTLEMENT_FAILED",
): NonNullable<DispatchProcessedNote["errorType"]> {
  if (isRecord(error) && error.deliveredInFull === true) {
    return "REPLY_SETTLEMENT_FAILED";
  }
  if (isChannelPartialDeliveryError(error)) {
    return error.code;
  }
  if (isOutboundDeliveryError(error) && error.stage === "platform_send") {
    return error.payloadOutcomes.some(
      (payload) =>
        payload.status === "failed" && payload.stage === "platform_send" && payload.results?.length,
    )
      ? "CHANNEL_PARTIAL_DELIVERY"
      : "CHANNEL_DELIVERY_FAILED";
  }
  return isPlatformMessageNotDispatchedError(error) ? "CHANNEL_DELIVERY_FAILED" : fallback;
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
