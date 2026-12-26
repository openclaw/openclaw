import { hasOutboundReplyContent } from "openclaw/plugin-sdk/reply-payload";
import { raceWithTimeout } from "../../../packages/retry/src/index.js";
import type { ReplyDeliveryState } from "../../agents/reply-completion.js";
import type { OutboundPayloadPlan } from "../../infra/outbound/reply-payload-parts.js";
import {
  getReplyPayloadMetadata,
  isHostNoticePayload,
  isReplyPayloadTerminalContent,
  type ReplyPayload,
} from "../reply-payload.js";
import { runWithDispatchAbortSignal } from "./dispatch-from-config.abort.js";
import { hasExecApprovalPayload } from "./dispatch-from-config.payloads.js";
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

const isCurrentInputTerminalContent = (payload: ReplyPayload) =>
  isReplyPayloadTerminalContent(payload) && !getReplyPayloadMetadata(payload)?.precedingInputAnswer;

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
  getAttemptedPayload?: () => ReplyPayload | undefined;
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

export function createReplyTurnLedger(
  dispatcher: ReplyDispatcher,
  options?: { onTerminalDelivered?: () => void },
) {
  const outcomes = new Set<ReplyDispatchDeliveryOutcome>();
  let pendingDelivery = false;
  let observedPartial = false;
  let terminalDelivery: ReplyDeliveryState = "missing";
  let queuedTerminalDeliveries = 0;
  let finalFailed = false;
  const mayHaveDelivered = () => outcomes.has("delivered") || outcomes.has("failed-deliver");
  const recordDelivery = (
    kind: ReplyDispatchKind,
    payload: ReplyPayload,
    outcome: ReplyDispatchDeliveryOutcome,
    pending: boolean,
    needsFailureNotice: boolean,
    partial = false,
  ) => {
    pendingDelivery ||= pending;
    if (!hasOutboundReplyContent(payload, { trimText: true })) {
      return;
    }
    outcomes.add(outcome);
    observedPartial ||= partial;
    const terminalFailureNotice =
      kind === "final" && payload.isError === true && payload.isStatusNotice === true;
    if (kind === "tool" || (!isCurrentInputTerminalContent(payload) && !terminalFailureNotice)) {
      return;
    }
    const metadata = getReplyPayloadMetadata(payload);
    finalFailed ||=
      needsFailureNotice &&
      !payload.isError &&
      !metadata?.commandReply &&
      !hasExecApprovalPayload(payload);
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
      if (
        payload.isError !== true &&
        (!isHostNoticePayload(payload) || metadata?.commandReply === true) &&
        !metadata?.runFailureReply &&
        !metadata?.terminalProviderError &&
        delivery === "delivered"
      ) {
        options?.onTerminalDelivered?.();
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
      recordDelivery(kind, payload, "failed-deliver", false, false);
      return { queued: true };
    }
    const terminal =
      hasOutboundReplyContent(payload, { trimText: true }) &&
      kind !== "tool" &&
      (isCurrentInputTerminalContent(payload) ||
        (kind === "final" && payload.isError === true && payload.isStatusNotice === true));
    queuedTerminalDeliveries += Number(terminal);
    const outcome = capture.promise.then((settled) => {
      queuedTerminalDeliveries -= Number(terminal);
      recordDelivery(
        kind,
        capture.getDeliveredPayload() ?? capture.getAttemptedPayload() ?? payload,
        settled,
        capture.hasPendingDelivery(),
        capture.needsFailureNotice(),
      );
      return settled;
    });
    return {
      queued: true,
      outcome,
      hasPendingDelivery: capture.hasPendingDelivery,
      getAttemptedPayload: capture.getAttemptedPayload,
    };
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
        kind === "final" &&
          outcome === "failed-deliver" &&
          !result.ok &&
          (result.delivered || result.queueCustody !== "held"),
        result.delivered && !result.ambiguous && !result.ok,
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
    hasObservedDelivery: () => observedPartial || outcomes.has("delivered"),
    hasObservedPartialDelivery: () => observedPartial,
    hasFailedFinal: () => finalFailed,
    hasQueuedTerminal: () => queuedTerminalDeliveries > 0,
    canAttemptFallback: () =>
      !mayHaveDelivered() && !pendingDelivery && !outcomes.has("recovery-owned"),
    resolveTerminalDelivery: (): ReplyDeliveryState =>
      terminalDelivery === "missing" && queuedTerminalDeliveries > 0 ? "pending" : terminalDelivery,
  };
}
