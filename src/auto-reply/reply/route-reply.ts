import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { resolveEffectiveMessagesConfig } from "../../agents/identity.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import { listMessageReceiptSourceTargets } from "../../channels/message/receipt.js";
import { createChannelReplyTransform } from "../../channels/message/reply-transform.js";
import type { MessageReceipt } from "../../channels/message/types.js";
import { getBundledChannelPlugin } from "../../channels/plugins/bundled.js";
import { getLoadedChannelPlugin, normalizeChannelId } from "../../channels/plugins/index.js";
import { normalizeChatChannelId } from "../../channels/registry.js";
import { runAdmittingGatewayDelivery } from "../../channels/turn/admitting-gateway-delivery.js";
import { getOwnedSessionTranscriptWriterFence } from "../../config/sessions/transcript-write-context.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { findPlatformMessageRejectedError } from "../../infra/delivery-recovery.shared.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  isOutboundDeliveryError,
  type OutboundPayloadDeliveryOutcome,
  isPlatformMessageNotDispatchedError,
  PlatformMessageNotDispatchedError,
} from "../../infra/outbound/deliver-types.js";
import {
  mediaResultsByOutcome,
  type RoutedDeliveryEvidence,
} from "../../infra/outbound/delivery-media-results.js";
import {
  hasConflictingMediaPlacement,
  resolveDeliveryPlacementEvidence,
  type DeliveryPlacementEvidence,
} from "../../infra/outbound/delivery-placement-evidence.js";
import {
  createStructuredOutboundPayloadPlan,
  resolveOutboundPayloadMirrorText,
  type NormalizedOutboundPayload,
} from "../../infra/outbound/payloads.js";
import type { OutboundPayloadPlan } from "../../infra/outbound/reply-payload-parts.js";
import { buildOutboundSessionContext } from "../../infra/outbound/session-context.js";
import { hasReplyPayloadContent } from "../../interactive/payload.js";
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
import { isPluginRegistryRetired } from "../../plugins/registry-lifecycle.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { normalizeAccountId } from "../../routing/account-id.js";
import type { ChatRef } from "../../sessions/chat-ref.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import type { SilentReplyConversationType } from "../../shared/silent-reply-policy.js";
import type { FinalDelivery } from "../../utils/delivery-context.types.js";
import { INTERNAL_MESSAGE_CHANNEL, normalizeMessageChannel } from "../../utils/message-channel.js";
import type { GetReplyOptions } from "../get-reply-options.types.js";
import {
  copyReplyPayloadMetadata,
  formatBtwTextForExternalDelivery,
  getReplyPayloadMetadata,
  hasExplicitReplyTarget,
  shouldSuppressReasoningPayload,
  type ReplyDeliveryContext,
} from "../reply-payload.js";
import type { OriginatingChannelType } from "../templating.js";
import type { ReplyPayload } from "../types.js";
import { mirrorDeliveredReplyToTranscript } from "./dispatch-from-config.transcript.js";
import { normalizeReplyPayloadOutcome } from "./normalize-reply.js";
import type { ReplyDispatchKind, ReplyDispatchOperation } from "./reply-dispatcher.types.js";
import type { ResponsePrefixContext } from "./response-prefix-template.js";

const messageRuntimeLoader = createLazyImportLoader(
  () => import("../../channels/message/runtime.js"),
);

const BLOCK_REPLY_COMPLETION_RETENTION = {
  idPrefix: "block-reply:v1:",
  maxAgeMs: 24 * 60 * 60_000,
  maxEntries: 2_000,
} as const;

type RouteReplyParams = {
  payload: ReplyPayload;
  channel: OriginatingChannelType;
  to: string;
  sessionKey?: string;
  sessionGeneration?: ChatRef;
  agentId?: string;
  policySessionKey?: string;
  policyConversationType?: SilentReplyConversationType;
  accountId?: string;
  requesterSenderId?: string;
  requesterSenderName?: string;
  requesterSenderUsername?: string;
  requesterSenderE164?: string;
  threadId?: string | number;
  currentMessageId?: string;
  implicitReply?: GetReplyOptions["queuedOriginReply"];
  replyDelivery?: ReplyDeliveryContext;
  cfg: OpenClawConfig;
  abortSignal?: AbortSignal;
  mirror?: boolean;
  isGroup?: boolean;
  groupId?: string;
  replyKind: ReplyDispatchKind;
  runId?: string;
  /** @internal Stable producer-owned block delivery intent. */
  deliveryIntentId?: string;
  responsePrefixContext?: ResponsePrefixContext;
  assertCurrent?: () => void;
  beforeDeliver?: () => Promise<void>;
  onFinalDelivery?: (delivery: FinalDelivery) => void | "recover";
};

type RouteReplyResult = {
  ok: boolean;
  delivered: boolean;
  ambiguous?: boolean;
  queueCustody?: "held" | "released";
  suppressed?: boolean;
  reason?: "channel_transform";
  messageId?: string;
  error?: string;
  cause?: unknown;
};

function summarizeVisibleRouteReplyDelivery(
  results: readonly { messageId?: string }[],
): Pick<RouteReplyResult, "delivered" | "messageId"> {
  let delivery: Pick<RouteReplyResult, "delivered" | "messageId"> | undefined;
  for (let index = results.length - 1; index >= 0; index -= 1) {
    const result = results[index];
    if (!result) {
      continue;
    }
    const messageId = result.messageId?.trim().toLowerCase();
    if (messageId === "skipped" || messageId === "suppressed") {
      continue;
    }
    delivery ??= { delivered: true, messageId: messageId ? undefined : result.messageId };
    if (messageId && messageId !== "unknown" && messageId !== "ok") {
      return { delivered: true, messageId: result.messageId };
    }
  }
  return delivery ?? { delivered: false, messageId: undefined };
}

export async function routeReply(params: RouteReplyParams): Promise<RouteReplyResult> {
  const { payload, ...route } = params;
  return await routeReplyFromProducer(route, { kind: "raw", payload });
}

export async function routePreparedReply(
  params: Omit<RouteReplyParams, "payload"> & { plan: OutboundPayloadPlan },
): Promise<RouteReplyResult> {
  const { plan, ...route } = params;
  return await routeReplyFromProducer(route, { kind: "prepared", plan });
}

async function routeReplyFromProducer(
  params: Omit<RouteReplyParams, "payload">,
  operation: ReplyDispatchOperation,
): Promise<RouteReplyResult> {
  const registry = getPluginRuntimeGatewayRequestScope()?.pluginRegistry;
  if (!registry || !isPluginRegistryRetired(registry)) {
    return await routeReplyOperation(params, operation);
  }
  const channel =
    normalizeChannelId(params.channel) ?? normalizeOptionalLowercaseString(params.channel);
  try {
    return await runAdmittingGatewayDelivery(
      { registry, cfg: params.cfg, channel: channel ?? String(params.channel) },
      (cfg, assertGatewayCurrent) =>
        routeReplyOperation({ ...params, cfg }, operation, assertGatewayCurrent),
    );
  } catch (err) {
    if (!isPlatformMessageNotDispatchedError(err)) {
      throw err;
    }
    return {
      ok: false,
      delivered: false,
      error: `Failed to route reply to ${params.channel}: ${formatErrorMessage(err)}`,
      cause: err,
    };
  }
}

function missingCaption(chunks: readonly string[], here: readonly boolean[]) {
  let missing = "",
    gap = "";
  const ranges: [number, number][] = [];
  let offset = 0;
  for (const [i, chunk] of chunks.entries()) {
    const end = offset + (chunk.match(/\S/gu)?.length ?? 0);
    if (here[i]) {
      gap ||= chunk.match(/^\s+|\s+$/u)?.[0] ?? "";
    } else if (chunk) {
      if (gap && !/\s$/u.test(missing) && !/^\s/u.test(chunk)) {
        missing += gap;
      }
      missing += chunk;
      gap = "";
      const previous = ranges.at(-1);
      if (previous?.[1] === offset) {
        previous[1] = end;
      } else if (end > offset) {
        ranges.push([offset, end]);
      }
    }
    offset = end;
  }
  return {
    captionRemainder: missing.trim(),
    captionRanges: ranges,
  };
}

async function routeReplyOperation(
  params: Omit<RouteReplyParams, "payload">,
  operation: ReplyDispatchOperation,
  assertGatewayCurrent?: () => void,
): Promise<RouteReplyResult> {
  const { channel, to, accountId, threadId, cfg, abortSignal } = params;
  const suppress = (
    reason?: "suppressed" | "channel_transform" | "adapter_returned_no_send",
  ): RouteReplyResult => {
    if (reason && reason !== "adapter_returned_no_send") {
      params.onFinalDelivery?.({ status: "rejected" });
    }
    return {
      ok: true,
      delivered: false,
      ...(reason ? { suppressed: true } : {}),
      ...(reason === "channel_transform" ? { reason } : {}),
    };
  };
  const payload = operation.kind === "raw" ? operation.payload : operation.plan.payload;
  if (operation.kind === "raw" && shouldSuppressReasoningPayload(payload)) {
    return suppress("suppressed");
  }
  const normalizedChannel = normalizeMessageChannel(channel);
  const channelId =
    normalizeChannelId(channel) ?? normalizeOptionalLowercaseString(channel) ?? null;
  const loadedPlugin = channelId ? getLoadedChannelPlugin(channelId) : undefined;
  const bundledPlugin = channelId && !loadedPlugin ? getBundledChannelPlugin(channelId) : undefined;
  const messaging = loadedPlugin?.messaging ?? bundledPlugin?.messaging;
  const threading = loadedPlugin?.threading ?? bundledPlugin?.threading;
  const resolvedAgentId = resolveSessionAgentId({
    sessionKey: params.sessionKey,
    config: cfg,
    fallbackAgentId: params.agentId,
  });

  const responsePrefix = resolveEffectiveMessagesConfig(cfg, resolvedAgentId, {
    channel: normalizedChannel,
    accountId,
  }).responsePrefix;
  const transformReplyPayload = createChannelReplyTransform({ messaging, cfg, accountId });
  const normalization = normalizeReplyPayloadOutcome(payload, {
    providerNotice: { cfg, channel: normalizedChannel },
    preserveLeadingSourceBoundary:
      params.replyKind === "block" &&
      getReplyPayloadMetadata(payload)?.streamedSourceBoundary === true,
    responsePrefix,
    responsePrefixContext: params.responsePrefixContext,
    transformReplyPayload,
  });
  if (normalization.kind === "suppress") {
    return suppress(
      normalization.reason === "channel_transform" ? normalization.reason : undefined,
    );
  }
  const normalized = normalization.payload;
  const externalPayload: ReplyPayload = {
    ...normalized,
    text: operation.kind === "raw" ? formatBtwTextForExternalDelivery(normalized) : normalized.text,
  };

  const text = externalPayload.text ?? "";
  let mediaUrls = externalPayload.mediaUrls?.filter(Boolean) ?? [];
  if (mediaUrls.length === 0 && externalPayload.mediaUrl) {
    mediaUrls = [externalPayload.mediaUrl];
  }
  const replyToId = externalPayload.replyToId;
  const hasChannelData = messaging?.hasStructuredReplyPayload?.({
    payload: externalPayload,
  });

  if (
    !hasReplyPayloadContent(
      {
        ...externalPayload,
        text,
        mediaUrls,
      },
      {
        hasChannelData,
      },
    )
  ) {
    return suppress();
  }

  const rejectBeforeSend = (error: string): RouteReplyResult => ({
    ok: false,
    delivered: false,
    error,
    cause: new PlatformMessageNotDispatchedError(error, { cause: undefined }),
  });
  if (channel === INTERNAL_MESSAGE_CHANNEL) {
    return rejectBeforeSend("Webchat routing not supported for queued replies");
  }
  if (!channelId) {
    return rejectBeforeSend(`Unknown channel: ${String(channel)}`);
  }
  if (abortSignal?.aborted) {
    return rejectBeforeSend("Reply routing aborted");
  }

  const payloadMetadata = getReplyPayloadMetadata(normalized);
  const payloadReplyDelivery = payloadMetadata?.replyDelivery;
  const replyDeliverySource = payloadMetadata?.replyDeliverySource;
  const payloadPolicyMatchesRoute =
    payloadReplyDelivery &&
    params.replyDelivery &&
    replyDeliverySource &&
    normalizeMessageChannel(replyDeliverySource.channel) === normalizeMessageChannel(channelId) &&
    normalizeAccountId(replyDeliverySource.accountId) === normalizeAccountId(accountId) &&
    normalizeChatType(payloadReplyDelivery.chatType ?? undefined) ===
      normalizeChatType(params.replyDelivery.chatType ?? undefined);
  const replyDelivery = payloadPolicyMatchesRoute
    ? payloadReplyDelivery
    : (params.replyDelivery ?? payloadReplyDelivery);
  const replyTransport =
    threading?.resolveReplyTransport?.({
      cfg,
      accountId,
      to,
      sessionKey: params.sessionKey,
      threadId,
      replyToId,
      currentMessageId: params.currentMessageId,
      replyToIsExplicit: hasExplicitReplyTarget(normalized),
      replyToCurrent: normalized.replyToCurrent,
      replyDelivery,
    }) ?? null;
  const implicitReply =
    replyTransport?.replyToId === undefined &&
    payload.replyToId === undefined &&
    replyToId == null &&
    payload.replyToCurrent !== false
      ? params.implicitReply
      : undefined;
  const resolvedReplyToId =
    replyTransport?.replyToId === null
      ? undefined
      : (replyTransport?.replyToId ?? replyToId ?? implicitReply?.replyToId);
  const resolvedThreadId =
    replyTransport && Object.hasOwn(replyTransport, "threadId")
      ? (replyTransport.threadId ?? null)
      : (threadId ?? null);
  const implicitReplyMode =
    implicitReply?.mode ??
    (replyTransport?.replyToIdSource === "implicit" ||
    (replyDelivery?.replyToMode === "batched" &&
      replyTransport?.replyToId === undefined &&
      replyToId === params.currentMessageId &&
      payloadMetadata?.replyToIdExplicit === false)
      ? (replyDelivery?.replyToMode ?? "all")
      : undefined);
  const deliveryPayload = copyReplyPayloadMetadata(normalized, {
    ...externalPayload,
    replyToId: implicitReplyMode ? undefined : resolvedReplyToId,
  });

  const deliveryEvidence = (
    outcome: OutboundPayloadDeliveryOutcome,
  ): RoutedDeliveryEvidence | undefined =>
    mediaResultsByOutcome.get(outcome) ??
    (outcome.status === "sent" && outcome.reportedPlacement
      ? { placement: outcome.reportedPlacement }
      : undefined);
  let evidence: RoutedDeliveryEvidence | undefined;
  const intended = { channel: channelId, to, accountId, threadId: resolvedThreadId ?? undefined };
  const placed = (placement: DeliveryPlacementEvidence) =>
    resolveDeliveryPlacementEvidence(placement, intended) ? intended : undefined;
  const fileRoutes = (outcome: RoutedDeliveryEvidence) =>
    outcome.media?.map((part) => {
      if (!part || part === "rejected") {
        return part;
      }
      return hasConflictingMediaPlacement(part, channelId, outcome.placement)
        ? ("rejected" as const)
        : placed(part);
    });
  const receiptRoute = (receipt?: MessageReceipt) => {
    const recipients = listMessageReceiptSourceTargets(receipt);
    const thread = receipt?.threadId ?? resolvedThreadId ?? undefined;
    if (
      recipients.length <= 1 &&
      !receipt?.parts.some(
        (part) => part.threadId !== undefined && part.threadId !== String(thread),
      )
    ) {
      return { channel: channelId, to: recipients[0] ?? to, accountId, threadId: thread };
    }
    return undefined;
  };
  let remaining: ReplyPayload | undefined;
  const report = (outcome: FinalDelivery, placements?: readonly unknown[]) => {
    if (
      params.onFinalDelivery?.(outcome) !== "recover" ||
      outcome.status === "rejected" ||
      !outcome.mediaRoutes ||
      !evidence?.files?.length
    ) {
      return;
    }
    const files = placements ? evidence.files.filter((_, i) => placements[i] === undefined) : [];
    const source = evidence.approvedText ?? "";
    const caption = outcome.captionRemainder ?? (outcome.route ? "" : source);
    if (
      (files.length || caption) &&
      (outcome.status === "confirmed" ||
        files.length < evidence.files.length ||
        caption !== source ||
        placements?.some((place, i) => place === undefined && Boolean(evidence?.media?.[i])))
    ) {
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
  const reportFinalDelivery = (status: "confirmed" | "pending", receipt?: MessageReceipt) => {
    if (!params.onFinalDelivery) {
      return;
    }
    const physical = evidence && fileRoutes(evidence);
    if (physical && evidence?.files && (physical.length || evidence.captionPages)) {
      const files = evidence.files.map(normalizeMediaReferenceForComparison);
      const original = operation.kind === "prepared" ? operation.plan.parts.mediaUrls : mediaUrls;
      const mediaRoutes = original.map((url) => {
        const index = files.indexOf(normalizeMediaReferenceForComparison(url));
        if (index < 0) {
          return "rejected" as const;
        }
        files[index] = "";
        return physical[index];
      });
      const pages = evidence.captionPages;
      const pageHere = pages?.map((page) => page !== "unknown" && Boolean(placed(page)));
      const captionRoute = pageHere
        ? pageHere.every(Boolean)
          ? intended
          : undefined
        : physical[0] === "rejected"
          ? undefined
          : physical[0];
      const embedded = evidence.embeddedCaption;
      const prefixHere = !embedded?.prefix || physical[0] === intended;
      const complete = prefixHere && captionRoute && !evidence.caption;
      let captionRanges: [number, number][] | undefined;
      let remainder = prefixHere && captionRoute ? evidence.captionRemainder : undefined;
      if (evidence.captionPlan && pageHere && evidence.caption === "missing") {
        const here = embedded?.prefix ? [prefixHere, ...pageHere] : pageHere;
        const accepted = evidence.captionPlan.filter((chunk) => chunk.accepted);
        if (
          accepted.length === here.length &&
          (!embedded?.prefix || accepted[0]?.text === embedded.prefix)
        ) {
          let index = 0;
          ({ captionRemainder: remainder, captionRanges } = missingCaption(
            evidence.captionPlan.map((chunk) => chunk.text),
            evidence.captionPlan.map((chunk) => chunk.accepted && Boolean(here[index++])),
          ));
        }
      } else if (embedded && pageHere && !complete && evidence.caption !== "rejected") {
        const tail = evidence.captionRemainder ?? "";
        if (embedded.pages && embedded.pages.join("") === embedded.rest) {
          ({ captionRemainder: remainder, captionRanges } = missingCaption(
            [embedded.prefix, ...embedded.pages, tail],
            [prefixHere, ...pageHere],
          ));
        } else if (!prefixHere && captionRoute && !evidence.caption) {
          remainder = embedded.prefix.trimEnd();
        } else if (prefixHere && embedded.prefix && !captionRoute) {
          remainder = embedded.rest + tail;
        }
      }
      report(
        {
          status: remainder ? "pending" : status,
          route: evidence.caption === "rejected" ? "rejected" : complete ? captionRoute : undefined,
          mediaRoutes,
          ...(evidence.pendingCaptionData
            ? { pendingCaptionData: evidence.pendingCaptionData }
            : {}),
          ...(remainder
            ? { captionRemainder: remainder, ...(captionRanges ? { captionRanges } : {}) }
            : {}),
        },
        physical,
      );
      return;
    }
    const route = evidence ? placed(evidence.placement) : receiptRoute(receipt);
    if (evidence?.textOnly && (evidence.caption === "missing" || !route)) {
      const { text: fallbackText, pages } = evidence.textOnly;
      let rest = fallbackText;
      const chunks: string[] = [];
      for (const page of pages) {
        const source = rest.startsWith(page.text) ? rest : rest.trimStart();
        if (!source.startsWith(page.text)) {
          break;
        }
        const length = rest.length - source.length + page.text.length;
        chunks.push(rest.slice(0, length));
        rest = rest.slice(length);
      }
      const here = pages.map((page) => Boolean(page.placement && placed(page.placement)));
      report({
        status: "pending",
        route: intended,
        mediaRoutes: [],
        ...(chunks.length === pages.length
          ? missingCaption([...chunks, rest], here)
          : { captionRemainder: fallbackText }),
      });
    } else if (route) {
      params.onFinalDelivery({ status, route, ...(evidence?.textOnly ? { mediaRoutes: [] } : {}) });
    }
  };

  try {
    const {
      durableMessageBatchMayHaveReachedRecipient,
      sendDurableMessageBatchCore,
      sendStructuredDurableMessageBatchCore,
    } = await messageRuntimeLoader.load();
    const outboundSession = buildOutboundSessionContext({
      cfg,
      agentId: resolvedAgentId,
      sessionKey: params.sessionKey,
      policySessionKey: params.policySessionKey,
      conversationType: params.policyConversationType,
      isGroup:
        params.policySessionKey || params.policyConversationType ? undefined : params.isGroup,
      requesterSenderId: params.requesterSenderId,
      requesterSenderName: params.requesterSenderName,
      requesterSenderUsername: params.requesterSenderUsername,
      requesterSenderE164: params.requesterSenderE164,
    });
    const deliveredPayloads: NormalizedOutboundPayload[] | undefined =
      params.mirror !== false && params.sessionKey ? [] : undefined;
    const sendParams = {
      cfg,
      channel: channelId,
      to,
      accountId: accountId ?? undefined,
      replyPayloadSendingHook: {
        kind: params.replyKind,
        channel: channelId,
        ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
        ...(params.runId ? { runId: params.runId } : {}),
        context: {
          channelId,
          ...(accountId ? { accountId } : {}),
          conversationId: to,
          ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
          ...(params.requesterSenderId ? { senderId: params.requesterSenderId } : {}),
          ...(params.runId ? { runId: params.runId } : {}),
        },
      },
      replyToId: resolvedReplyToId ?? null,
      ...(implicitReplyMode ? { replyToMode: implicitReplyMode } : {}),
      threadId: resolvedThreadId,
      session: outboundSession,
      signal: abortSignal,
      onPlatformSendDispatch: params.beforeDeliver,
      assertDirectAdapterHandoff:
        assertGatewayCurrent && params.assertCurrent
          ? () => {
              assertGatewayCurrent();
              params.assertCurrent?.();
            }
          : (assertGatewayCurrent ?? params.assertCurrent),
      ...(params.assertCurrent ? { deliveryRetryOwner: "caller" as const } : {}),
      ...(params.replyKind === "final" ? { retryAmbiguousFinalText: true as const } : {}),
      ...(params.deliveryIntentId
        ? {
            deliveryIntentId: params.deliveryIntentId,
            reusePendingDeliveryIntent: true,
            completionRetention: BLOCK_REPLY_COMPLETION_RETENTION,
            durability: "required" as const,
          }
        : {}),
      onPayloadDeliveryOutcome: params.onFinalDelivery
        ? (outcome) => {
            evidence = deliveryEvidence(outcome);
          }
        : undefined,
      onDeliveredPayload: deliveredPayloads
        ? (delivered: NormalizedOutboundPayload) => deliveredPayloads.push(delivered)
        : undefined,
    } satisfies Omit<Parameters<typeof sendDurableMessageBatchCore>[0], "payloads">;
    const send =
      operation.kind === "prepared"
        ? await sendStructuredDurableMessageBatchCore(
            {
              ...sendParams,
              plan: createStructuredOutboundPayloadPlan([deliveryPayload]),
            },
            params.sessionGeneration,
          )
        : await sendDurableMessageBatchCore(
            { ...sendParams, payloads: [deliveryPayload] },
            undefined,
            undefined,
            params.sessionGeneration,
          );
    if (params.sessionKey && deliveredPayloads && deliveredPayloads.length > 0) {
      const writerFence = getOwnedSessionTranscriptWriterFence({ sessionKey: params.sessionKey });
      await mirrorDeliveredReplyToTranscript({
        cfg,
        metadata: {
          sessionKey: params.sessionKey,
          agentId: resolvedAgentId,
          ...writerFence,
          text: deliveredPayloads
            .map(
              (delivered) => delivered.hookContent ?? resolveOutboundPayloadMirrorText(delivered),
            )
            .filter((deliveredText) => deliveredText.trim())
            .join("\n"),
          mediaUrls: deliveredPayloads.flatMap((delivered) => delivered.mediaUrls),
        },
      });
    }
    const finish = async (result: RouteReplyResult): Promise<RouteReplyResult> => {
      if (!remaining || result.ambiguous || (!result.delivered && result.queueCustody === "held")) {
        return result;
      }
      params.assertCurrent?.();
      const { createUnmodifiedPreparedOutboundBatch } =
        await import("../../infra/outbound/prepared-batch.js");
      const payloads = [remaining];
      let retryEvidence: RoutedDeliveryEvidence | undefined;
      const retry = await sendDurableMessageBatchCore(
        {
          ...sendParams,
          onPayloadDeliveryOutcome: (outcome) => {
            retryEvidence = deliveryEvidence(outcome);
          },
          payloads,
          preparedBatch: createUnmodifiedPreparedOutboundBatch(payloads),
        },
        undefined,
        undefined,
        params.sessionGeneration,
      );
      const retryRoute = retryEvidence && placed(retryEvidence.placement);
      const retryFiles = retryEvidence && fileRoutes(retryEvidence);
      if (
        retry.status === "sent" &&
        summarizeVisibleRouteReplyDelivery(retry.results).delivered &&
        !retry.payloadOutcomes?.some((item) => item.status !== "sent" || item.incompleteReason) &&
        retryRoute &&
        (retryFiles
          ? retryFiles.length === remaining.mediaUrls?.length &&
            retryFiles.every((file) => file === intended)
          : (remaining.mediaUrls?.length ?? 0) <= 1)
      ) {
        params.onFinalDelivery?.({ status: "confirmed", route: retryRoute });
        return { ok: true, delivered: true };
      }
      if (retry.status === "failed" || retry.status === "partial_failed") {
        return {
          ok: false,
          delivered: false,
          error: formatErrorMessage(retry.error),
          cause: retry.error,
          ...(durableMessageBatchMayHaveReachedRecipient(retry) ? { ambiguous: true } : {}),
        };
      }
      return {
        ok: false,
        delivered: false,
        ambiguous: true,
        error: "Delivery was not confirmed. Check the original conversation before sending again.",
      };
    };
    if (send.status === "failed" || send.status === "partial_failed") {
      const delivery = summarizeVisibleRouteReplyDelivery(
        send.status === "failed" ? [] : send.results,
      );
      const ambiguous = durableMessageBatchMayHaveReachedRecipient(send);
      const queueCustody = isOutboundDeliveryError(send.error)
        ? send.error.queueCustody
        : undefined;
      const rejectedPart =
        evidence?.caption === "rejected" || evidence?.media?.includes("rejected");
      if (queueCustody === "held" && !ambiguous && !rejectedPart) {
        evidence = undefined;
      }
      if (queueCustody === "held" && evidence?.reconciling) {
        params.onFinalDelivery?.({ status: "pending", route: intended });
      } else if (findPlatformMessageRejectedError(send.error) && !evidence?.media) {
        params.onFinalDelivery?.({ status: "rejected" });
      } else if (ambiguous || queueCustody === "held" || rejectedPart) {
        reportFinalDelivery("pending", send.status === "partial_failed" ? send.receipt : undefined);
      }
      return await finish({
        ok: false,
        delivered: delivery.delivered,
        error: `Failed to route reply to ${channel}: ${formatErrorMessage(send.error)}`,
        cause: send.error,
        messageId: delivery.messageId,
        ...(!delivery.delivered && ambiguous ? { ambiguous: true } : {}),
        ...(queueCustody ? { queueCustody } : {}),
      });
    }
    if (
      send.status === "suppressed" &&
      (send.reason === "cancelled_by_message_sending_hook" ||
        send.reason === "adapter_returned_no_send" ||
        send.reason === "cancelled_by_reply_payload_sending_hook" ||
        send.reason === "empty_after_message_sending_hook" ||
        send.reason === "empty_after_reply_payload_sending_hook")
    ) {
      if (send.reason === "adapter_returned_no_send" && evidence?.textOnly) {
        reportFinalDelivery("pending");
      }
      return await finish(
        suppress(send.reason === "adapter_returned_no_send" ? send.reason : "suppressed"),
      );
    }
    if (send.status === "suppressed" && durableMessageBatchMayHaveReachedRecipient(send)) {
      reportFinalDelivery("pending", send.receipt);
      return { ok: true, delivered: false, ambiguous: true };
    }
    const results = send.status === "sent" ? send.results : [];
    const delivery = summarizeVisibleRouteReplyDelivery(results);
    if (send.status === "sent" && delivery.delivered) {
      const incomplete = send.payloadOutcomes?.some(
        (outcome) => outcome.status !== "sent" || outcome.incompleteReason,
      );
      reportFinalDelivery(incomplete ? "pending" : "confirmed", send.receipt);
    }
    return await finish({ ok: true, ...delivery });
  } catch (err) {
    const message = formatErrorMessage(err);
    if (isOutboundDeliveryError(err) && (err.queueCustody === "held" || err.sentBeforeError)) {
      reportFinalDelivery("pending");
    }
    return {
      ok: false,
      delivered: false,
      ...(isOutboundDeliveryError(err)
        ? {
            queueCustody: err.queueCustody,
            ...(err.sentBeforeError ? { ambiguous: true } : {}),
          }
        : {}),
      error: `Failed to route reply to ${channel}: ${message}`,
      cause: err,
    };
  }
}

export function isRoutableChannel(
  channel: OriginatingChannelType | undefined,
): channel is Exclude<OriginatingChannelType, typeof INTERNAL_MESSAGE_CHANNEL> {
  if (!channel || channel === INTERNAL_MESSAGE_CHANNEL) {
    return false;
  }
  return normalizeChatChannelId(channel) !== null || normalizeChannelId(channel) !== null;
}
