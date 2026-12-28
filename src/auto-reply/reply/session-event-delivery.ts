import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { chatRef, type ChatRef } from "../../sessions/chat-ref.js";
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
  | "sessionGeneration"
  | "expectedRouteKey"
  | "execReplyOrigin"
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
  onDelivered?: () => void;
}) {
  const job = params.options.scheduledAutomation?.job;
  const runStartedAt = job?.state.runningAtMs ?? Date.now();
  let labeled = false;
  const state: {
    delivered: boolean;
    deliveryAttempted: boolean;
    deliveryAmbiguous: boolean;
    answerConfirmed?: boolean;
    deliveryError?: string;
    summary?: string;
    readonly channelRoute: DeliveryContext | undefined;
    deliver: (payload: ReplyPayload, kind: "tool" | "block" | "final") => Promise<void>;
  } = {
    delivered: false,
    deliveryAttempted: false,
    deliveryAmbiguous: false,
    get channelRoute() {
      const target = params.target();
      const route = params.route() ?? target?.deliveryContext;
      if (params.options.execDelivery) {
        return target && params.options.execDelivery.visibility === "automatic"
          ? resolveExecExitDelivery(params.options, target, route).destination
          : undefined;
      }
      return params.options.deliver === false ||
        target?.deliver === false ||
        !route?.channel ||
        route.channel === INTERNAL_MESSAGE_CHANNEL
        ? undefined
        : route;
    },
    async deliver(payload, kind) {
      await params.prepareCurrent();
      if (kind === "final" && payload.text && (!payload.isStatusNotice || payload.isError)) {
        state.summary ??= truncateUtf16Safe(payload.text, 2000);
      }
      let route: DeliveryContext | undefined;
      let chat: ChatRef | undefined;
      let execReplyOrigin: RouteReplyParams["execReplyOrigin"];
      const metadata = getReplyPayloadMetadata(payload);
      const terminalAnswer =
        kind === "final" &&
        isReplyPayloadTerminalContent(payload) &&
        payload.isError !== true &&
        (!isHostNoticePayload(payload) || metadata?.commandReply === true) &&
        !metadata?.runFailureReply &&
        !metadata?.terminalProviderError &&
        !metadata?.continuationStatus;
      const saved = params.options.execDelivery;
      if (saved?.reportRoute !== undefined) {
        const target = params.target();
        if (
          !terminalAnswer ||
          isHostNoticePayload(payload) ||
          !target ||
          (saved.visibility === "parent" && metadata?.precedingInputAnswer)
        ) {
          return;
        }
        if (params.sourceReplyDelivered()) {
          params.onDelivered?.();
          return;
        }
        route = resolveExecExitDelivery(
          params.options,
          target,
          params.route() ?? target.deliveryContext,
        ).destination;
        if (
          !route ||
          !target.storePath ||
          !(await checkExecReportRoute(target, saved.reportRoute, params.assertEffectCurrent))
        ) {
          state.deliveryError =
            "Background command update withheld because the original conversation or its delivery policy changed.";
          return;
        }
        const { captureExecRequesterSource } =
          await import("../../agents/bash-tools.exec-notify.js");
        execReplyOrigin = {
          sessionId: target.sessionId,
          lifecycleRevision: target.lifecycleRevision,
          operatorSource: captureExecRequesterSource(target),
        };
        chat = chatRef({
          agentId: params.agentId,
          sessionKey: params.sessionKey,
          storePath: target.storePath,
        });
      } else {
        route = state.channelRoute;
      }
      if (!route) {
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
        return;
      }
      if (
        (params.options.source === "cron_failure_repair" && payload.isCompactionNotice === true) ||
        (params.options.suppressErrorDelivery && payload.isError === true) ||
        (kind === "final" && params.sourceReplyDelivered())
      ) {
        return;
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
          return;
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
        ...(saved?.reportRoute
          ? { expectedRouteKey: saved.reportRoute, execReplyOrigin, sessionGeneration: chat }
          : {}),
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
    },
  };
  return state;
}
