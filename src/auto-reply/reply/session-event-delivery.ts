import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { channelRouteTargetsMatchExact } from "../../plugin-sdk/channel-route.js";
import type { ReplyPayload } from "../../shared/reply-payload.types.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import {
  copyReplyPayloadMetadata,
  setReplyPayloadMetadata,
  getReplyPayloadMetadata,
  isHostNoticePayload,
  isReplyPayloadTerminalContent,
} from "../reply-payload.js";
import type { FinalDelivery } from "./route-reply.js";
import type { SessionEventOptions, SessionEventTarget } from "./session-event-contract.js";
import { getSessionEventRuntimeConfig } from "./session-event-target.js";

export class SessionEventDeliveryError extends Error {}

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
  | "onFinalDelivery"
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
    // Dispatch already applied final lane policy and normalized this payload.
    // Preserve admitted reasoning without enabling raw tool or block reasoning.
    const { createStructuredOutboundPayloadPlan } =
      await import("../../infra/outbound/payloads.js");
    const [plan] = createStructuredOutboundPayloadPlan([payload]);
    if (!plan) {
      return { ok: true, delivered: false, suppressed: true };
    }
    return routePreparedReply({ ...delivery, ...destination, plan });
  };
}

/** One delivery projection survives every callback of an admitted event attempt. */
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
}) {
  const job = params.options.scheduledAutomation?.job;
  const runStartedAt = job?.state.runningAtMs ?? Date.now();
  let answerRoute: DeliveryContext | undefined;
  let pendingDeliveries: FinalDelivery[] | undefined;
  let unconfirmedAnswerParts = 0;
  const trackAnswerPart = (payload: ReplyPayload, kind: "tool" | "block" | "final") => {
    if (
      !params.options.followupWake ||
      kind !== "final" ||
      !isReplyPayloadTerminalContent(payload) ||
      isHostNoticePayload(payload) ||
      getReplyPayloadMetadata(payload)?.precedingInputAnswer
    ) {
      return undefined;
    }
    unconfirmedAnswerParts++;
    return (delivery: FinalDelivery) => {
      const destination = delivery.route;
      if (delivery.status === "pending") {
        if (
          !pendingDeliveries?.some((pending) =>
            channelRouteTargetsMatchExact({ left: pending.route, right: destination }),
          )
        ) {
          (pendingDeliveries ??= []).push(delivery);
        }
        return;
      }
      if (
        !answerRoute ||
        channelRouteTargetsMatchExact({ left: answerRoute, right: destination })
      ) {
        answerRoute = destination;
        unconfirmedAnswerParts--;
      }
    };
  };
  const state: {
    delivered: boolean;
    readonly finalDeliveries?: readonly FinalDelivery[];
    skipFinal: (payload: ReplyPayload) => void;
    deliveryAttempted: boolean;
    deliveryAmbiguous: boolean;
    deliveryError?: string;
    summary?: string;
    readonly channelRoute: DeliveryContext | undefined;
    deliver: (payload: ReplyPayload, kind: "tool" | "block" | "final") => Promise<void>;
  } = {
    delivered: false,
    get finalDeliveries() {
      return unconfirmedAnswerParts === 0 && answerRoute
        ? [{ status: "confirmed" as const, route: answerRoute }]
        : pendingDeliveries;
    },
    skipFinal(payload) {
      trackAnswerPart(payload, "final");
    },
    deliveryAttempted: false,
    deliveryAmbiguous: false,
    get channelRoute() {
      const target = params.target();
      const route = params.route() ?? target?.deliveryContext;
      return params.options.deliver === false ||
        target?.deliver === false ||
        !route?.channel ||
        route.channel === INTERNAL_MESSAGE_CHANNEL
        ? undefined
        : route;
    },
    async deliver(payload, kind) {
      await params.prepareCurrent();
      if (kind === "final" && payload.text) {
        state.summary ??= truncateUtf16Safe(payload.text, 2000);
      }
      const onFinalDelivery = trackAnswerPart(payload, kind);
      const route = state.channelRoute;
      if (
        !route ||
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
          cfgWithAgentDefaults: getSessionEventRuntimeConfig(),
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
      // This anchor belongs to the original request, not the synthetic event or a model directive.
      const deliveryPayload = replyToId
        ? setReplyPayloadMetadata(
            copyReplyPayloadMetadata(payload, { ...payload, replyToId, replyToCurrent: undefined }),
            { replyToIdExplicit: true },
          )
        : payload;
      const result = await deliverReply({
        cfg: getSessionEventRuntimeConfig(),
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        payload: deliveryPayload,
        replyKind: kind,
        abortSignal: params.signal,
        onFinalDelivery,
        beforeDeliver: async () => {
          await params.options.scheduledAutomation?.beforeDeliver?.();
          assertDeliveryCurrent();
        },
        assertCurrent: assertDeliveryCurrent,
      });
      state.delivered ||= result.delivered;
      state.deliveryAmbiguous ||= result.ambiguous === true;
      if (!result.ok) {
        state.deliveryError = result.error ?? "Session event delivery failed";
        if (!params.options.scheduledAutomation) {
          throw new SessionEventDeliveryError(state.deliveryError);
        }
      }
    },
  };
  return state;
}
