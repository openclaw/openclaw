import { hasOutboundReplyContent } from "openclaw/plugin-sdk/reply-payload";
import { raceWithTimeout } from "../../../packages/retry/src/index.js";
import type { ReplyDeliveryState } from "../../agents/reply-completion.js";
import type { OutboundPayloadPlan } from "../../infra/outbound/reply-payload-parts.js";
import {
  getReplyPayloadMetadata,
  isReplyPayloadTerminalContent,
  type ReplyPayload,
} from "../reply-payload.js";
import { runWithDispatchAbortSignal } from "./dispatch-from-config.abort.js";
import {
  ReplyDispatchDeliveryError,
  resolveRoutedReplyDeliveryOutcome,
} from "./reply-dispatch-outcome.js";
import {
  captureReplyDispatchDeliveryOutcome,
  type ReplyDispatchDeliveryOutcome,
  waitForReplyDispatcherIdle,
} from "./reply-dispatcher.js";
import type {
  ReplyDispatchKind,
  ReplyDispatchOperation,
  ReplyDispatcher,
} from "./reply-dispatcher.types.js";

const SETTLE_QUEUED_TIMEOUT_MS = 30_000;

const RAW_REPLY_SEND_METHODS = {
  tool: "sendToolResult",
  block: "sendBlockReply",
  final: "sendFinalReply",
} as const;

export type LedgerQueuedSend = {
  queued: boolean;
  outcome?: Promise<ReplyDispatchDeliveryOutcome>;
  hasPendingDelivery?: () => boolean;
};

type LedgerSettleResult = "settled" | "aborted" | "timed-out";

export async function requireQueuedReplyDelivery(params: {
  delivery: LedgerQueuedSend;
  dispatcher: Pick<ReplyDispatcher, "supportsSettledReceipt" | "waitForIdle">;
  abortSignal: AbortSignal | undefined;
}): Promise<void> {
  if (!params.delivery.queued) {
    throw new Error("queued reply delivery failed");
  }
  const outcome = params.delivery.outcome;
  if (!outcome) {
    const receipt = await waitForReplyDispatcherIdle(params.dispatcher, params.abortSignal);
    if (
      params.dispatcher.supportsSettledReceipt === true &&
      receipt?.anyVisibleDelivered !== true
    ) {
      throw new Error("queued reply delivery failed");
    }
    return;
  }
  const settledOutcome = await runWithDispatchAbortSignal(params.abortSignal, () => outcome);
  if (settledOutcome !== "delivered") {
    throw new ReplyDispatchDeliveryError(settledOutcome);
  }
}

export function createReplyTurnLedger(dispatcher: ReplyDispatcher) {
  const outcomes = new Set<ReplyDispatchDeliveryOutcome>();
  let pendingDelivery = false;
  let terminalDelivery: ReplyDeliveryState = "missing";
  let answerDelivery: ReplyDeliveryState = "missing";
  let queuedTerminalDeliveries = 0;
  let queuedAnswerDeliveries = 0;
  const mayHaveDelivered = () => outcomes.has("delivered") || outcomes.has("failed-deliver");
  const recordDelivery = (
    kind: ReplyDispatchKind,
    payload: ReplyPayload,
    outcome: ReplyDispatchDeliveryOutcome,
    pending: boolean,
  ) => {
    pendingDelivery ||= pending;
    if (!hasOutboundReplyContent(payload, { trimText: true })) {
      return;
    }
    outcomes.add(outcome);
    const terminalFailureNotice =
      kind === "final" && payload.isError === true && payload.isStatusNotice === true;
    if (kind === "tool" || (!isReplyPayloadTerminalContent(payload) && !terminalFailureNotice)) {
      return;
    }
    const delivery =
      outcome === "delivered" && !pending
        ? "delivered"
        : pending || outcome === "failed-deliver" || outcome === "recovery-owned"
          ? "pending"
          : undefined;
    if (delivery) {
      if (terminalDelivery !== "delivered") {
        terminalDelivery = delivery;
      }
      const metadata = getReplyPayloadMetadata(payload);
      if (
        payload.isError !== true &&
        !metadata?.runFailureReply &&
        !metadata?.terminalProviderError &&
        answerDelivery !== "delivered"
      ) {
        answerDelivery = delivery;
      }
    }
  };
  const sendOperation = (
    kind: ReplyDispatchKind,
    operation: ReplyDispatchOperation,
  ): LedgerQueuedSend => {
    const payload = operation.kind === "prepared" ? operation.plan.payload : operation.payload;
    const capture =
      dispatcher.supportsSettledReceipt === true
        ? captureReplyDispatchDeliveryOutcome(payload)
        : undefined;
    const queued =
      operation.kind === "prepared" && dispatcher.sendPreparedReply
        ? dispatcher.sendPreparedReply(kind, operation.plan)
        : dispatcher[RAW_REPLY_SEND_METHODS[kind]](payload);
    if (!queued) {
      return { queued: false };
    }
    if (!capture || !capture.isTracked()) {
      recordDelivery(kind, payload, "failed-deliver", false);
      return { queued: true };
    }
    const terminal =
      hasOutboundReplyContent(payload, { trimText: true }) &&
      kind !== "tool" &&
      (isReplyPayloadTerminalContent(payload) ||
        (kind === "final" && payload.isError === true && payload.isStatusNotice === true));
    const metadata = getReplyPayloadMetadata(payload);
    const answer =
      terminal &&
      payload.isError !== true &&
      !metadata?.runFailureReply &&
      !metadata?.terminalProviderError;
    queuedTerminalDeliveries += Number(terminal);
    queuedAnswerDeliveries += Number(answer);
    const outcome = capture.promise.then((settled) => {
      queuedTerminalDeliveries -= Number(terminal);
      queuedAnswerDeliveries -= Number(answer);
      recordDelivery(kind, payload, settled, capture.hasPendingDelivery());
      return settled;
    });
    return { queued: true, outcome, hasPendingDelivery: capture.hasPendingDelivery };
  };
  return {
    sendQueued: (kind: ReplyDispatchKind, payload: ReplyPayload) =>
      sendOperation(kind, { kind: "raw", payload }),
    sendPreparedQueued: (kind: ReplyDispatchKind, plan: OutboundPayloadPlan) =>
      sendOperation(kind, { kind: "prepared", plan }),
    recordRoutedDelivery(
      kind: ReplyDispatchKind,
      payload: ReplyPayload,
      result: Parameters<typeof resolveRoutedReplyDeliveryOutcome>[0],
    ) {
      const outcome = resolveRoutedReplyDeliveryOutcome(result);
      recordDelivery(
        kind,
        payload,
        outcome,
        result.queueCustody === "held" || result.ambiguous === true || outcome === "recovery-owned",
      );
    },
    async settleQueued(abortSignal?: AbortSignal): Promise<LedgerSettleResult> {
      if (abortSignal?.aborted) {
        return "aborted";
      }
      const receipt = await raceWithTimeout(
        () => waitForReplyDispatcherIdle(dispatcher),
        SETTLE_QUEUED_TIMEOUT_MS,
        () => "timed-out" as const,
        { ref: false, signal: abortSignal, onAbort: () => "aborted" as const },
      );
      if (abortSignal?.aborted) {
        return "aborted";
      }
      if (receipt === "timed-out" || receipt === "aborted") {
        return receipt;
      }
      if (dispatcher.supportsSettledReceipt === true && receipt) {
        for (const counts of Object.values(receipt.counts)) {
          if (counts.delivered > 0) {
            outcomes.add("delivered");
          }
          if (counts.failedAfterSend > 0) {
            outcomes.add("failed-deliver");
          }
        }
      }
      pendingDelivery ||= receipt?.hasPendingDelivery === true;
      return "settled";
    },
    mayHaveDelivered,
    hasObservedDelivery: () => outcomes.has("delivered"),
    canAttemptFallback: () =>
      !mayHaveDelivered() && !pendingDelivery && !outcomes.has("recovery-owned"),
    resolveTerminalDelivery: (scope?: "answer"): ReplyDeliveryState => {
      const delivery = scope === "answer" ? answerDelivery : terminalDelivery;
      const queued = scope === "answer" ? queuedAnswerDeliveries : queuedTerminalDeliveries;
      return delivery === "missing" && queued > 0 ? "pending" : delivery;
    },
  };
}
