import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { formatErrorMessage } from "../../infra/errors.js";
import type { ReplyPayload } from "../../shared/reply-payload.types.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  isHostNoticePayload,
  isReplyPayloadTerminalContent,
  setReplyPayloadMetadata,
} from "../reply-payload.js";
import { settleReplyPendingFinalDelivery } from "./dispatch-from-config.pending-final.js";
import { checkExecReportRoute, resolveExecExitDelivery } from "./exec-exit-delivery.js";
import { endsResultRetries } from "./result-retry-policy.js";
import type {
  SessionEventOptions,
  SessionEventOutcome,
  SessionEventTarget,
} from "./session-event-contract.js";
import { getSessionEventRuntimeConfig } from "./session-event-target.js";

type RouteReplyParams = Parameters<typeof import("./route-reply.js").routeReply>[0];
type SessionEventDeliveryParams = Pick<
  RouteReplyParams,
  | "cfg"
  | "agentId"
  | "sessionKey"
  | "payload"
  | "replyKind"
  | "abortSignal"
  | "beforeDeliver"
  | "assertCurrent"
>;

// What the reply dispatcher reads as "handed over, not yet confirmed".
const UNCONFIRMED_ANSWER = {
  visibleReplySent: false,
  suppression: { reason: "adapter_returned_no_identity" },
} as const;

// A waiting request takes only finals, so the final must still carry what this reply holds.
const WITHHELD_PROGRESS = { visibleReplySent: false } as const;

async function prepareSessionEventDelivery(
  route: DeliveryContext,
  assertCurrent: () => void,
): Promise<
  (params: SessionEventDeliveryParams) => ReturnType<typeof import("./route-reply.js").routeReply>
> {
  const { isRoutableChannel, routeReply, routePreparedReply } = await import("./route-reply.js");
  assertCurrent();
  if (!isRoutableChannel(route.channel) || !route.to) {
    throw new Error(
      "Session event has no original external delivery route; inspect the session result or choose a delivery destination",
    );
  }
  const { channel, to, accountId, threadId } = route;
  return async (params) => {
    const { payload, ...delivery } = params;
    const destination = { channel, to, accountId, threadId, mirror: false };
    if (params.replyKind !== "final") {
      return routeReply({ ...params, ...destination });
    }
    const { createStructuredOutboundPayloadPlan } =
      await import("../../infra/outbound/payloads.js");
    const [plan] = createStructuredOutboundPayloadPlan([payload]);
    if (!plan) {
      return { ok: true, delivered: false, suppressed: true };
    }
    return routePreparedReply({ ...delivery, ...destination, plan });
  };
}

export function createSessionEventReplyDelivery(params: {
  options: SessionEventOptions;
  agentId: string;
  sessionKey: string;
  signal: AbortSignal;
  target: () => SessionEventTarget | undefined;
  route: () => DeliveryContext | undefined;
  prepareCurrent: () => Promise<void>;
  assertCurrent: () => void;
  assertEffectCurrent: () => void;
  errorReason?: () => SessionEventOutcome["errorReason"];
  shouldSuppressFinal: (payload: ReplyPayload) => boolean;
  onDelivered?: () => void;
}) {
  const job = params.options.scheduledAutomation?.job;
  const runStartedAt = job?.state.runningAtMs ?? Date.now();
  let labeled = false;
  const conversation = () => {
    const target = params.target();
    if (
      params.options.deliver === false ||
      params.options.execDelivery !== undefined ||
      target?.deliver === false
    ) {
      return undefined;
    }
    const route = params.route() ?? target?.deliveryContext;
    return { route: route?.channel === INTERNAL_MESSAGE_CHANNEL ? undefined : route };
  };
  const state: {
    delivered: boolean;
    deliveryAttempted: boolean;
    deliveryAmbiguous: boolean;
    answerConfirmed?: boolean;
    answerMayArrive?: boolean;
    deliveryError?: string;
    summary?: string;
    readonly channelRoute: DeliveryContext | undefined;
    readonly shownInSession: boolean;
    deliver: (
      payload: ReplyPayload,
      kind: "tool" | "block" | "final",
    ) => Promise<typeof UNCONFIRMED_ANSWER | typeof WITHHELD_PROGRESS | undefined>;
    confirmSources: () => Promise<void>;
  } = {
    delivered: false,
    deliveryAttempted: false,
    deliveryAmbiguous: false,
    get channelRoute() {
      const route = conversation()?.route;
      return route?.channel ? route : undefined;
    },
    get shownInSession() {
      const current = conversation();
      return current !== undefined && !current.route?.channel;
    },
    // A buffered answer counts only once the waiting task has stored it.
    async confirmSources() {
      const replies = [...(params.options.readYieldedSourceReplies?.() ?? [])];
      const results = await Promise.allSettled(
        replies.filter((reply) => reply.finals.length).map((reply) => reply.send()),
      );
      const failed = results.find((result) => result.status === "rejected");
      const taken = results.some((result) => result.status === "fulfilled" && result.value);
      state.delivered ||= taken;
      // One task's refused write is its own failure; another task may hold the answer.
      if (failed) {
        state.deliveryError = formatErrorMessage(failed.reason);
      }
      if (taken) {
        for (const payload of new Set(replies.flatMap((reply) => reply.finals))) {
          try {
            await settleReplyPendingFinalDelivery(payload, "delivered", ["unknown"]);
          } catch (error) {
            // The task holds the answer. The wake must still settle, or later results wait for it.
            state.deliveryError = formatErrorMessage(error);
          }
        }
        if (state.answerConfirmed === false) {
          state.answerConfirmed = true;
          params.onDelivered?.();
        }
      }
    },
    async deliver(payload, kind) {
      await params.prepareCurrent();
      if (kind === "final" && payload.text && (!payload.isStatusNotice || payload.isError)) {
        state.summary ??= truncateUtf16Safe(payload.text, 2000);
      }
      let route: DeliveryContext | undefined;
      const metadata = getReplyPayloadMetadata(payload);
      const answer =
        kind !== "tool" &&
        isReplyPayloadTerminalContent(payload) &&
        payload.isError !== true &&
        (!isHostNoticePayload(payload) || metadata?.commandReply === true) &&
        !metadata?.runFailureReply &&
        !metadata?.terminalProviderError &&
        !metadata?.continuationStatus;
      const terminalAnswer = kind === "final" && answer;
      const saved = params.options.execDelivery;
      const sourceReplies = params.options.readYieldedSourceReplies?.();
      if (sourceReplies?.size) {
        // The "still running" status is not the answer that the request waits for.
        if (kind === "final" && !metadata?.continuationStatus) {
          sourceReplies.forEach((reply) => reply.finals.push(payload));
          if (terminalAnswer) {
            state.answerConfirmed = false;
          }
          // confirmSources records the delivery once the waiting task has stored the answer.
          return UNCONFIRMED_ANSWER;
        }
        return WITHHELD_PROGRESS;
      }
      if (saved?.reportRoute !== undefined) {
        const target = params.target();
        if (
          !terminalAnswer ||
          isHostNoticePayload(payload) ||
          !target ||
          metadata?.precedingInputAnswer
        ) {
          return undefined;
        }
        if (params.shouldSuppressFinal(payload)) {
          params.onDelivered?.();
          return undefined;
        }
        route = resolveExecExitDelivery(
          params.options,
          target,
          params.route() ?? target.deliveryContext,
        ).destination;
        if (
          !route ||
          !(await checkExecReportRoute(target, saved.reportRoute, params.assertEffectCurrent))
        ) {
          state.deliveryError =
            "Background command update withheld because the original conversation or its delivery policy changed.";
          return undefined;
        }
      } else {
        route = state.channelRoute;
      }
      if (!route) {
        if (
          terminalAnswer &&
          state.shownInSession &&
          params.options.source === "cron_failure_repair" &&
          (metadata?.assistantTranscriptOwned || metadata?.assistantMessageIndex !== undefined)
        ) {
          state.delivered = true;
        }
        if (
          terminalAnswer &&
          !saved &&
          params.options.deliver !== false &&
          params.target()?.deliver !== false &&
          metadata?.localTranscriptDeliveryConfirmed === true &&
          !metadata.pendingFinalDeliveryCompletion
        ) {
          params.assertEffectCurrent();
          params.onDelivered?.();
        }
        return undefined;
      }
      if (
        (params.options.source === "cron_failure_repair" && payload.isCompactionNotice === true) ||
        (params.options.suppressErrorDelivery &&
          payload.isError === true &&
          !(params.options.execResultStored && endsResultRetries(params.errorReason?.()))) ||
        (kind === "final" && params.shouldSuppressFinal(payload))
      ) {
        return undefined;
      }
      const deliverReply = await prepareSessionEventDelivery(route, params.assertCurrent);
      state.deliveryAttempted = true;
      if (job?.payload.kind === "agentTurn") {
        const { resolveStaleCronDeliveryError } =
          await import("../../cron/isolated-agent/delivery-dispatch-policy.js");
        const stale = resolveStaleCronDeliveryError({
          job,
          runStartedAt,
        });
        if (stale) {
          state.deliveryError = stale;
          return undefined;
        }
      }
      const assertDeliveryCurrent = () => {
        params.assertEffectCurrent();
        params.options.scheduledAutomation?.assertDeliveryCurrent?.();
      };
      const replyToId =
        params.options.source === "restart" ? params.options.restartReplyToId : undefined;
      const routedPayload = replyToId
        ? setReplyPayloadMetadata(
            copyReplyPayloadMetadata(payload, { ...payload, replyToId, replyToCurrent: undefined }),
            { replyToIdExplicit: true },
          )
        : payload;
      let deliveryPayload = routedPayload;
      if (job && !labeled) {
        const { labelCronDeliveryPayloads } =
          await import("../../cron/isolated-agent/delivery-payload-normalization.js");
        [deliveryPayload = routedPayload] = labelCronDeliveryPayloads(
          [routedPayload],
          job,
          getSessionEventRuntimeConfig(),
        );
        labeled = deliveryPayload !== routedPayload;
      }
      const result = await deliverReply({
        cfg: getSessionEventRuntimeConfig(),
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        payload: deliveryPayload,
        replyKind: kind,
        abortSignal: params.signal,
        beforeDeliver: async () => {
          await params.options.scheduledAutomation?.beforeDeliver?.();
          assertDeliveryCurrent();
        },
        assertCurrent: assertDeliveryCurrent,
      });
      state.delivered ||= result.delivered;
      if (answer) {
        state.answerMayArrive ||=
          result.delivered || result.ambiguous === true || result.queueCustody === "held";
      }
      if (terminalAnswer) {
        const confirmed = result.ok && result.delivered && !result.ambiguous;
        state.answerConfirmed = state.answerConfirmed !== false && confirmed;
        if (confirmed) {
          params.onDelivered?.();
        }
      }
      state.deliveryAmbiguous ||= result.ambiguous === true;
      if (!result.ok) {
        state.deliveryError = result.error ?? "Session event delivery failed";
        if (!params.options.scheduledAutomation) {
          throw new Error(state.deliveryError);
        }
      }
      return undefined;
    },
  };
  return state;
}
