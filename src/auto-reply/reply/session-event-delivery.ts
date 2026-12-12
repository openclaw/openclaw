import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type {
  FollowupReplyPart,
  FollowupStreamedPart,
} from "../../agents/subagents/completion/session-followup-completion.types.js";
import { resolveSendableOutboundReplyParts } from "../../infra/outbound/reply-payload-parts.js";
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
  | "assertCurrent"
>;

function isRetainedAnswerContent(payload: ReplyPayload): boolean {
  return (
    isReplyPayloadTerminalContent(payload) &&
    !isHostNoticePayload(payload) &&
    !getReplyPayloadMetadata(payload)?.precedingInputAnswer
  );
}

async function prepareSessionEventDelivery(
  route: DeliveryContext,
  assertCurrent: () => void,
  retainedParts?: FollowupReplyPart[],
  streamedParts?: FollowupStreamedPart[],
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
      if (params.replyKind !== "block" || !streamedParts || !isRetainedAnswerContent(payload)) {
        return routeReply({ ...params, ...destination });
      }
      const parts = resolveSendableOutboundReplyParts(payload);
      const metadata = getReplyPayloadMetadata(payload);
      const part: FollowupStreamedPart = {
        sourceText: metadata?.blockSourceText ?? parts.text,
        assistantMessageIndex: metadata?.assistantMessageIndex,
        assistantMessageStartIndex: metadata?.assistantMessageStartIndex,
        mediaUrls: parts.mediaUrls,
      };
      streamedParts.push(part);
      return routeReply({
        ...params,
        ...destination,
        onFinalDelivery: (outcome) => {
          part.delivery = outcome;
        },
      });
    }
    // Dispatch already applied final lane policy and normalized this payload.
    // Preserve admitted reasoning without enabling raw tool or block reasoning.
    const { createStructuredOutboundPayloadPlan, resolveOutboundPayloadMirrorText } =
      await import("../../infra/outbound/payloads.js");
    const [plan] = createStructuredOutboundPayloadPlan([payload]);
    if (!plan) {
      return { ok: true, delivered: false, suppressed: true };
    }
    if (!retainedParts || !isRetainedAnswerContent(plan.payload)) {
      return routePreparedReply({ ...delivery, ...destination, plan });
    }
    const part: FollowupReplyPart = {
      text: resolveOutboundPayloadMirrorText(plan.payload),
      mediaUrls: plan.parts.mediaUrls,
      audioAsVoice: plan.payload.audioAsVoice,
    };
    retainedParts.push(part);
    return routePreparedReply({
      ...delivery,
      ...destination,
      plan,
      onFinalDelivery: (outcome) => {
        part.delivery = outcome;
      },
    });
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
  const finalParts: FollowupReplyPart[] | undefined = params.options.followupWake ? [] : undefined;
  const streamedParts: FollowupStreamedPart[] | undefined = finalParts ? [] : undefined;
  const state: {
    delivered: boolean;
    finalParts?: readonly FollowupReplyPart[];
    streamedParts?: readonly FollowupStreamedPart[];
    deliveryAttempted: boolean;
    deliveryAmbiguous: boolean;
    deliveryError?: string;
    summary?: string;
    readonly channelRoute: DeliveryContext | undefined;
    deliver: (payload: ReplyPayload, kind: "tool" | "block" | "final") => Promise<void>;
  } = {
    delivered: false,
    finalParts,
    streamedParts,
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
      const deliverReply = await prepareSessionEventDelivery(
        route,
        params.assertCurrent,
        finalParts,
        streamedParts,
      );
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
