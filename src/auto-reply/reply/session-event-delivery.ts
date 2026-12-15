import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { resolveSendableOutboundReplyParts } from "../../infra/outbound/reply-payload-parts.js";
import type { ReplyPayload } from "../../shared/reply-payload.types.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import { copyReplyPayloadMetadata, setReplyPayloadMetadata } from "../reply-payload.js";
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
  | "onFinalDelivery"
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
}) {
  const job = params.options.scheduledAutomation?.job;
  const runStartedAt = job?.state.runningAtMs ?? Date.now();
  const state: {
    delivered: boolean;
    deliveryAttempted: boolean;
    deliveryAmbiguous: boolean;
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
      const deliveryPayload = replyToId
        ? setReplyPayloadMetadata(
            copyReplyPayloadMetadata(payload, { ...payload, replyToId, replyToCurrent: undefined }),
            { replyToIdExplicit: true },
          )
        : payload;
      const send = (part: ReplyPayload, onFinalDelivery?: RouteReplyParams["onFinalDelivery"]) =>
        deliverReply({
          cfg: getSessionEventRuntimeConfig(),
          agentId: params.agentId,
          sessionKey: params.sessionKey,
          payload: part,
          replyKind: kind,
          onFinalDelivery,
          abortSignal: params.signal,
          beforeDeliver: async () => {
            await params.options.scheduledAutomation?.beforeDeliver?.();
            assertDeliveryCurrent();
          },
          assertCurrent: assertDeliveryCurrent,
        });
      let remaining: ReplyPayload | undefined;
      const observe: RouteReplyParams["onFinalDelivery"] = (outcome) => {
        if (outcome.status !== "pending" || !outcome.mediaRoutes) {
          return;
        }
        const { mediaUrls, text } = resolveSendableOutboundReplyParts(deliveryPayload);
        const routes = outcome.mediaRoutes;
        const files = routes.length ? mediaUrls.filter((_, i) => routes[i] === undefined) : [];
        const caption = outcome.captionRemainder ?? (outcome.route ? "" : text);
        if ((files.length || caption) && (files.length < mediaUrls.length || caption !== text)) {
          remaining = {
            text: caption,
            mediaUrls: files,
            ...(caption && outcome.pendingCaptionData
              ? { channelData: outcome.pendingCaptionData }
              : {}),
            replyToId: deliveryPayload.replyToId,
            ...(files.length && deliveryPayload.audioAsVoice ? { audioAsVoice: true } : {}),
          };
        }
      };
      const recover =
        !params.options.scheduledAutomation &&
        kind !== "tool" &&
        Boolean(deliveryPayload.mediaUrl || deliveryPayload.mediaUrls?.length);
      let result = await send(deliveryPayload, recover ? observe : undefined);
      if (remaining && !result.ambiguous && (result.delivered || result.queueCustody !== "held")) {
        assertDeliveryCurrent();
        state.delivered ||= result.delivered;
        result = await send(remaining);
      }
      state.delivered ||= result.delivered;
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
