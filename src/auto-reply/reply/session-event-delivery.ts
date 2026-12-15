import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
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
  | "onFinalDelivery"
  | "beforeDeliver"
  | "assertCurrent"
>;

function suppressedText(text: string) {
  const source = text.replace(/\s+/gu, "");
  return {
    length: Array.from(source).length,
    digest: sha256Hex(text.trim().replace(/\s+/gu, " ")),
  };
}

function createRetainedAnswer() {
  const finalParts: FollowupReplyPart[] = [];
  const streamedParts: FollowupStreamedPart[] = [];
  function record(
    payload: ReplyPayload,
    kind: RouteReplyParams["replyKind"],
    sourceText?: string,
  ): RouteReplyParams["onFinalDelivery"] {
    const metadata = getReplyPayloadMetadata(payload);
    if (
      !isReplyPayloadTerminalContent(payload) ||
      isHostNoticePayload(payload) ||
      metadata?.precedingInputAnswer ||
      kind === "tool"
    ) {
      return undefined;
    }
    const { text, mediaUrls, hasText } = resolveSendableOutboundReplyParts(payload);
    let part: FollowupReplyPart | FollowupStreamedPart;
    if (kind === "block") {
      const original = metadata?.blockSourceText ?? metadata?.blockTextBeforeHook ?? text;
      const removed = !hasText && metadata?.blockTextBeforeHook !== undefined;
      part = {
        sourceText: removed ? suppressedText(original) : hasText ? original : "",
        ...(removed || (hasText && original !== text) ? { approvedText: removed ? "" : text } : {}),
        audioAsVoice: payload.audioAsVoice,
        sourceMediaUrls: metadata?.blockMediaBeforeHook,
        assistantMessageIndex: metadata?.assistantMessageIndex,
        assistantMessageStartIndex: metadata?.assistantMessageStartIndex,
        mediaUrls,
      };
      streamedParts.push(part);
    } else {
      part = {
        text: sourceText ?? text,
        mediaUrls,
        audioAsVoice: payload.audioAsVoice,
        assistantMessageIndex: metadata?.assistantMessageIndex,
      };
      finalParts.push(part);
    }
    return (outcome) => {
      part.delivery = outcome;
      if (outcome.status === "rejected") {
        if ("sourceText" in part && typeof part.sourceText === "string") {
          delete part.approvedText;
          part.sourceText = suppressedText(part.sourceText);
        } else if ("text" in part) {
          if (part.text) {
            part.rejectedTextDigest = suppressedText(part.text).digest;
          }
          part.text = "";
        }
      }
    };
  }
  const onReplyPayloadSuppressed = (
    payload: ReplyPayload,
    { kind }: { kind: RouteReplyParams["replyKind"] },
  ) => {
    record(payload, kind)?.({ status: "rejected" });
  };
  return { finalParts, streamedParts, record, onReplyPayloadSuppressed };
}

async function prepareSessionEventDelivery(
  route: DeliveryContext,
  assertCurrent: () => void,
  retained?: ReturnType<typeof createRetainedAnswer>,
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
    let record: RouteReplyParams["onFinalDelivery"];
    let result: Awaited<ReturnType<typeof routeReply>>;
    const report: NonNullable<RouteReplyParams["onFinalDelivery"]> = (outcome) => {
      record?.(outcome);
      record = undefined;
    };
    const onFinalDelivery = retained ? report : params.onFinalDelivery;
    if (params.replyKind !== "final") {
      record = retained?.record(payload, params.replyKind);
      result = await routeReply({ ...params, ...destination, onFinalDelivery });
    } else {
      const { createStructuredOutboundPayloadPlan, resolveOutboundPayloadMirrorText } =
        await import("../../infra/outbound/payloads.js");
      const [plan] = createStructuredOutboundPayloadPlan([payload]);
      if (!plan) {
        return { ok: true, delivered: false, suppressed: true };
      }
      record = retained?.record(
        plan.payload,
        "final",
        resolveOutboundPayloadMirrorText(plan.payload),
      );
      result = await routePreparedReply({ ...delivery, ...destination, plan, onFinalDelivery });
    }
    if (result.suppressed) {
      record?.({ status: "rejected" });
    }
    return result;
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
  const retained = params.options.followupWake ? createRetainedAnswer() : undefined;
  const state: {
    delivered: boolean;
    onReplyPayloadSuppressed?: ReturnType<typeof createRetainedAnswer>["onReplyPayloadSuppressed"];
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
    onReplyPayloadSuppressed: retained?.onReplyPayloadSuppressed,
    finalParts: retained?.finalParts,
    streamedParts: retained?.streamedParts,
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
      const deliverReply = await prepareSessionEventDelivery(route, params.assertCurrent, retained);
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
        state.deliveryError = result.error ?? "Session event delivery failed";
        if (!params.options.scheduledAutomation) {
          throw new SessionEventDeliveryError(state.deliveryError);
        }
      }
    },
  };
  return state;
}
