import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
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
import { checkExecReportRoute, resolveExecExitDelivery } from "./exec-exit-delivery.js";
import type { SessionEventOptions, SessionEventTarget } from "./session-event-contract.js";
import { getSessionEventRuntimeConfig } from "./session-event-target.js";
import { settleYieldedReplies, type YieldedSourceReply } from "./yielded-source-replies.js";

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
  sourceReplyDelivered: () => boolean;
  /** Set when this turn answers waiting requests instead of the route. */
  yieldedReplies?: () => readonly YieldedSourceReply[] | undefined;
  /** True when a newer message joined this turn, so its last answer keeps the ordinary route. */
  newerInputJoined?: () => boolean;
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
    deliveryError?: string;
    summary?: string;
    readonly channelRoute: DeliveryContext | undefined;
    readonly shownInSession: boolean;
    deliver: (payload: ReplyPayload, kind: "tool" | "block" | "final") => Promise<unknown>;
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
    async deliver(payload, kind) {
      await params.prepareCurrent();
      if (kind === "final" && payload.text && (!payload.isStatusNotice || payload.isError)) {
        state.summary ??= truncateUtf16Safe(payload.text, 2000);
      }
      let route: DeliveryContext | undefined;
      const metadata = getReplyPayloadMetadata(payload);
      const terminalAnswer =
        kind === "final" &&
        isReplyPayloadTerminalContent(payload) &&
        payload.isError !== true &&
        (!isHostNoticePayload(payload) || metadata?.commandReply === true) &&
        !metadata?.runFailureReply &&
        !metadata?.terminalProviderError &&
        !metadata?.continuationStatus;
      const yieldedReplies =
        metadata?.precedingInputAnswer || !params.newerInputJoined?.()
          ? params.yieldedReplies?.()
          : undefined;
      if (yieldedReplies) {
        if (kind !== "final") {
          return { visibleReplySent: false };
        }
        const answers =
          terminalAnswer && !isHostNoticePayload(payload) && payload.text?.trim()
            ? await settleYieldedReplies(yieldedReplies, [payload], { kind: "completed" })
            : false;
        if (!answers) {
          return { visibleReplySent: false, suppression: { reason: "channel_transform" } };
        }
        state.delivered = true;
        state.answerConfirmed = true;
        params.onDelivered?.();
        return undefined;
      }
      const saved = params.options.execDelivery;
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
        if (params.sourceReplyDelivered()) {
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
        (params.options.suppressErrorDelivery && payload.isError === true) ||
        (kind === "final" && params.sourceReplyDelivered())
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
      if (terminalAnswer) {
        const confirmed = result.ok && result.delivered && !result.ambiguous;
        state.answerConfirmed = state.answerConfirmed !== false && confirmed;
        if (confirmed) {
          params.onDelivered?.();
        }
      }
      state.deliveryAmbiguous ||= result.ambiguous === true;
      if (!result.ok) {
        if (!params.options.scheduledAutomation) {
          throw new Error(result.error ?? "Session event delivery failed");
        }
        state.deliveryError = result.error ?? "Session event delivery failed";
      }
      return undefined;
    },
  };
  return state;
}
