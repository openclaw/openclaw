import { asOptionalRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeOptionalTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { projectPluginMessageDeliveryFact } from "../../agents/embedded-agent-message-delivery.js";
import { isMessageToolSendActionName } from "../../agents/embedded-agent-messaging.js";
import type { ReplyPayload } from "../../auto-reply/types.js";
import { normalizeOutboundLocation } from "../../channels/location.js";
import { resolveReactionMessageId } from "../../channels/plugins/actions/reaction-message-id.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import { resolveChannelPluginRegistration } from "../../channels/plugins/registry.js";
import type { ChannelId, ChannelMessageActionName } from "../../channels/plugins/types.public.js";
import { resolveChannelThreadAddressing } from "../../channels/thread-addressing.js";
import type { InternalChannelThreadingToolContext } from "../../channels/threading-tool-context-internal.js";
import {
  appendAssistantMessageToSessionTranscript,
  resolveSessionStorePathCore,
} from "../../config/sessions.js";
import { resolveCurrentConversationByDelivery } from "../../config/sessions/conversation-registry.js";
import { buildGroupDisplayTitle } from "../../config/sessions/group-display.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { resolveMirroredTranscriptText } from "../../config/sessions/transcript-mirror.js";
import { getOwnedSessionTranscriptWriterFence } from "../../config/sessions/transcript-write-context.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { OutboundMediaAccess } from "../../media/load-options.js";
import { extractOriginalFilename, getMediaDir } from "../../media/store.js";
import { normalizeConversationPeerId } from "../../routing/conversation-ref.js";
import { normalizeAccountId, parseSessionDeliveryRoute } from "../../routing/session-key.js";
import { readAssistantDisplayContent } from "../../shared/assistant-display-content.js";
import { withChannelReadAuthority } from "../../shared/channel-read-authority.js";
import { createLazyRuntimeModule } from "../../shared/lazy-runtime.js";
import { readTrimmedStringAlias } from "../../utils/string-readers.js";
import { isPathInside } from "../path-guards.js";
import type { MessageActionResult } from "./message-action-contracts.js";
import { resolveImplicitMessageActionTarget } from "./message-action-normalization.js";
import { createOutboundPayloadPlan, projectOutboundPayloadPlanForMirror } from "./payloads.js";
import { normalizeTargetForProvider } from "./target-normalization.js";

const loadManagedMedia = createLazyRuntimeModule(
  () => import("../../gateway/managed-image-attachments.js"),
);

type SourceReplyTranscriptMirrorParams = {
  action: string;
  channel: string;
  actionParams: Record<string, unknown>;
  cfg: OpenClawConfig;
  accountId?: string | null;
  currentAccountId?: string | null;
  sessionKey?: string;
  sessionId?: string;
  agentId?: string;
  toolContext?: InternalChannelThreadingToolContext;
  idempotencyKey?: string;
  sourceReplyFinal?: boolean;
  toolCallId?: string;
  sentTo?: Extract<MessageActionResult, { kind: "send" }>["sentTo"];
  deliveredPayload?: unknown;
  deliveredPayloads?: readonly ReplyPayload[];
  mediaAccess?: OutboundMediaAccess;
  abortSignal?: AbortSignal;
  replyToIsExplicit?: boolean;
  runId?: string;
};

type MirrorableSourceReplyTranscriptParams = SourceReplyTranscriptMirrorParams & {
  sessionKey: string;
};

type SourceReplyThreadPlacement = "match" | "mismatch" | "unknown";

function resolveSourceReplyTarget(params: Record<string, unknown>): string | undefined {
  return readTrimmedStringAlias(params, ["target", "to", "channelId", "chatId"]);
}

function resolveDeliveryReceipt(
  params: SourceReplyTranscriptMirrorParams,
): Record<string, unknown> | undefined {
  const payload = asRecord(params.deliveredPayload);
  const result = asRecord(payload?.result);
  return asRecord(result?.receipt) ?? asRecord(payload?.receipt);
}

function resolveDeliveredThreadPlacement(
  params: SourceReplyTranscriptMirrorParams,
  currentThreadId: string | undefined,
): SourceReplyThreadPlacement | undefined {
  const receipt = resolveDeliveryReceipt(params);
  if (!receipt) {
    return undefined;
  }
  const deliveredThreadId = normalizeOptionalString(receipt.threadId);
  if (deliveredThreadId) {
    return deliveredThreadId === currentThreadId ? "match" : "mismatch";
  }
  const deliveredReplyToId = normalizeOptionalString(receipt.replyToId);
  if (deliveredReplyToId) {
    const currentMessageId = normalizeMessageIdValue(params.toolContext?.currentMessageId);
    return deliveredReplyToId === currentThreadId || deliveredReplyToId === currentMessageId
      ? "match"
      : "mismatch";
  }
  return currentThreadId ? "mismatch" : "match";
}

function resolveSourceReplyThreadPlacement(
  params: SourceReplyTranscriptMirrorParams,
  threadAddressing: ReturnType<typeof resolveChannelThreadAddressing>,
): SourceReplyThreadPlacement {
  const currentThreadId = normalizeOptionalString(params.toolContext?.currentThreadTs);
  const deliveredPlacement = resolveDeliveredThreadPlacement(params, currentThreadId);
  if (deliveredPlacement) {
    return deliveredPlacement;
  }
  if (params.actionParams.topLevel === true) {
    return currentThreadId ? "mismatch" : "match";
  }
  if (
    threadAddressing === "message" &&
    params.replyToIsExplicit === true &&
    !currentThreadId &&
    normalizeOptionalString(params.actionParams.replyTo)
  ) {
    return "mismatch";
  }
  for (const key of ["threadId", "messageThreadId"] as const) {
    if (!Object.hasOwn(params.actionParams, key)) {
      continue;
    }
    const explicitThreadId = normalizeOptionalString(params.actionParams[key]);
    if (!explicitThreadId) {
      return currentThreadId ? "mismatch" : "match";
    }
    return explicitThreadId === currentThreadId ? "match" : "mismatch";
  }
  return currentThreadId ? "unknown" : "match";
}

function hasCurrentSourceContext(params: SourceReplyTranscriptMirrorParams): boolean {
  const toolContext = params.toolContext;
  if (!params.sessionKey?.trim() || !toolContext) {
    return false;
  }
  const accountId = normalizeOptionalString(params.accountId);
  if (accountId) {
    const currentAccountId = normalizeOptionalString(params.currentAccountId);
    if (
      !currentAccountId ||
      normalizeAccountId(accountId) !== normalizeAccountId(currentAccountId)
    ) {
      return false;
    }
  }
  const currentChannel = normalizeOptionalLowercaseString(toolContext.currentChannelProvider);
  return Boolean(
    currentChannel && currentChannel === normalizeOptionalLowercaseString(params.channel),
  );
}

function matchesCurrentSourceTarget(
  params: SourceReplyTranscriptMirrorParams,
  threadPlacement: SourceReplyThreadPlacement,
  targetMode: "send" | "reply" = "send",
): boolean {
  let toolContext = params.toolContext;
  if (!toolContext) {
    return false;
  }
  if (
    toolContext.currentChatType !== "direct" &&
    (isMessageToolSendActionName(params.action) || params.action === "poll") &&
    resolveChannelThreadAddressing(params.channel) === "address"
  ) {
    const deliveryTarget = resolveImplicitMessageActionTarget(toolContext, "send");
    if (!deliveryTarget) {
      return false;
    }
    toolContext = {
      ...toolContext,
      currentChannelId: deliveryTarget,
      currentMessagingTarget: deliveryTarget,
    };
  }
  const currentTargets = [
    normalizeOptionalString(toolContext.currentMessagingTarget),
    normalizeOptionalString(toolContext.currentChannelId),
  ].filter((target): target is string => Boolean(target));
  if (currentTargets.length === 0 && targetMode === "send") {
    return false;
  }
  const requestedTarget = resolveSourceReplyTarget(params.actionParams);
  if (!requestedTarget) {
    return false;
  }
  if (threadPlacement === "mismatch") {
    return false;
  }
  const threadId =
    targetMode === "send"
      ? readTrimmedStringAlias(params.actionParams, ["threadId", "messageThreadId"])
      : undefined;
  const threadedTarget = threadId
    ? (normalizeOptionalString(
        getChannelPlugin(params.channel as ChannelId)?.threading?.resolveCurrentChannelId?.({
          to: requestedTarget,
          threadId,
        }),
      ) ?? requestedTarget)
    : requestedTarget;
  const plugin = getChannelPlugin(params.channel as ChannelId);
  const matchesToolContextTarget = plugin?.threading?.matchesToolContextTarget;
  if (
    threadPlacement === "match" &&
    (matchesToolContextTarget?.({
      target: requestedTarget,
      toolContext,
    }) ||
      (threadedTarget !== requestedTarget &&
        matchesToolContextTarget?.({
          target: threadedTarget,
          toolContext,
        })))
  ) {
    return true;
  }
  const normalize = (target: string) =>
    normalizeTargetForProvider(params.channel, target, plugin) ??
    (targetMode === "reply" ? target : undefined);
  const normalizedTargets = new Set(
    (targetMode === "reply" ? [requestedTarget] : [requestedTarget, threadedTarget])
      .map(normalize)
      .filter(
        (target): target is string =>
          target !== undefined && (targetMode === "reply" || Boolean(target)),
      ),
  );
  return currentTargets.some((target) => {
    const normalized = normalize(target);
    return normalized !== undefined && normalizedTargets.has(normalized);
  });
}

function matchesDeliveredSourceTargets(
  params: SourceReplyTranscriptMirrorParams,
  delivery: ReturnType<typeof projectPluginMessageDeliveryFact>,
): boolean {
  const receipt = resolveDeliveryReceipt(params);
  const deliveredThreadId = normalizeOptionalString(receipt?.threadId);
  const currentThreadId = normalizeOptionalString(params.toolContext?.currentThreadTs);
  if (
    Array.isArray(receipt?.parts) &&
    receipt.parts.some((part) => {
      const threadId = normalizeOptionalString(asRecord(part)?.threadId);
      return threadId !== undefined && threadId !== (deliveredThreadId ?? currentThreadId);
    })
  ) {
    return false;
  }
  return (delivery?.deliveredTargets ?? []).every((target) =>
    matchesCurrentSourceTarget(
      {
        ...params,
        actionParams: {
          target,
          ...(deliveredThreadId ? { threadId: deliveredThreadId } : {}),
        },
      },
      "match",
    ),
  );
}

function isCurrentSourceConversation(
  params: SourceReplyTranscriptMirrorParams,
  requireExactThread = false,
): params is MirrorableSourceReplyTranscriptParams {
  if ((params.action !== "send" && params.action !== "poll") || !hasCurrentSourceContext(params)) {
    return false;
  }
  const threadPlacement = resolveSourceReplyThreadPlacement(
    params,
    resolveChannelThreadAddressing(params.channel),
  );
  return (
    (!requireExactThread || threadPlacement === "match") &&
    matchesCurrentSourceTarget(params, threadPlacement)
  );
}

type SourceReplyMatch = boolean | (() => Promise<boolean>);

function resolveOwnerCurrentConversationMatch(
  params: SourceReplyTranscriptMirrorParams,
  allowAsync: boolean,
): SourceReplyMatch | undefined {
  const toolContext = params.toolContext;
  if (!toolContext) {
    return undefined;
  }
  // SAFETY: message actions reach this boundary only after channel resolution.
  const channel = params.channel as ChannelId;
  const registration = resolveChannelPluginRegistration(channel);
  if (registration?.origin !== "bundled") {
    return undefined;
  }
  const aliasSpec =
    registration.plugin.actions?.messageActionTargetAliases?.[
      // SAFETY: action alias lookup accepts the normalized runtime action name.
      params.action as ChannelMessageActionName
    ];
  if (!aliasSpec) {
    return undefined;
  }
  const matchParams = {
    args: params.actionParams,
    accountId: normalizeAccountId(params.accountId ?? params.currentAccountId),
    toolContext,
  };
  const matchAsync = aliasSpec.matchesCurrentConversationAsync;
  if (allowAsync && matchAsync) {
    const authority = registration.captureReadAuthority?.();
    const isRegistrationCurrent = () => {
      const current =
        registration.captureReadAuthority && !authority?.()
          ? undefined
          : resolveChannelPluginRegistration(channel, { loadedOnly: true });
      return current?.plugin === registration.plugin && current.origin === "bundled";
    };
    if (!isRegistrationCurrent()) {
      return false;
    }
    return async () => (await matchAsync(matchParams)) && isRegistrationCurrent();
  }
  return aliasSpec.matchesCurrentConversation?.(matchParams) === true;
}

function resolveDeliveredThreadPlacementSourceReply(
  params: SourceReplyTranscriptMirrorParams,
  allowAsync: boolean,
): SourceReplyMatch {
  if (!hasCurrentSourceContext(params)) {
    return false;
  }
  const receipt = resolveDeliveryReceipt(params);
  if (normalizeOptionalString(receipt?.threadId) || normalizeOptionalString(receipt?.replyToId)) {
    const threadPlacement = resolveSourceReplyThreadPlacement(
      params,
      resolveChannelThreadAddressing(params.channel),
    );
    return threadPlacement === "match" && matchesCurrentSourceTarget(params, threadPlacement);
  }
  return resolveOwnerCurrentConversationMatch(params, allowAsync) ?? false;
}

function resolveDeliveredCurrentSourceReply(
  params: SourceReplyTranscriptMirrorParams,
  allowAsync: boolean,
): SourceReplyMatch {
  const deliveryFact = projectPluginMessageDeliveryFact(params.deliveredPayload);
  if (
    (deliveryFact && deliveryFact.status !== "settled") ||
    !matchesDeliveredSourceTargets(params, deliveryFact)
  ) {
    return false;
  }
  switch (params.action.trim().toLowerCase()) {
    case "react":
      return (
        params.sourceReplyFinal === true &&
        params.actionParams.remove !== true &&
        Boolean(normalizeOptionalString(params.actionParams.emoji)) &&
        isDeliveredCurrentSourceReplyAction(params)
      );
    case "reply":
      return isDeliveredCurrentSourceReplyAction(params);
    case "thread-reply":
      return resolveDeliveredThreadPlacementSourceReply(params, allowAsync);
    default:
      return (
        (isMessageToolSendActionName(params.action) || params.action === "poll") &&
        isCurrentSourceConversation({ ...params, action: "send" }, true)
      );
  }
}

export function isDeliveredCurrentSourceReply(params: SourceReplyTranscriptMirrorParams): boolean {
  return resolveDeliveredCurrentSourceReply(params, false) === true;
}

export async function isDeliveredCurrentSourceReplyAsync(
  params: SourceReplyTranscriptMirrorParams,
): Promise<boolean> {
  const match = resolveDeliveredCurrentSourceReply(params, true);
  return typeof match === "function" ? await match() : match;
}

function normalizeMessageIdValue(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return normalizeOptionalString(value);
}

function isDeliveredCurrentSourceReplyAction(params: SourceReplyTranscriptMirrorParams): boolean {
  const toolContext = params.toolContext;
  if (!toolContext || !hasCurrentSourceContext(params)) {
    return false;
  }
  const requestedTarget = resolveSourceReplyTarget(params.actionParams);
  if (requestedTarget && !matchesCurrentSourceTarget(params, "match", "reply")) {
    return false;
  }
  const repliedToMessageId = normalizeMessageIdValue(
    params.action === "react"
      ? resolveReactionMessageId({ args: params.actionParams, toolContext })
      : (params.actionParams.messageId ?? params.actionParams.replyTo),
  );
  const currentMessageId = normalizeMessageIdValue(toolContext.currentMessageId);
  return Boolean(repliedToMessageId && currentMessageId && repliedToMessageId === currentMessageId);
}

function isEligibleSourceReplyTranscriptMirror(
  params: SourceReplyTranscriptMirrorParams,
  deliveryFact: ReturnType<typeof projectPluginMessageDeliveryFact>,
): params is MirrorableSourceReplyTranscriptParams {
  return (
    !(deliveryFact && (deliveryFact.status !== "settled" || deliveryFact.partialDelivery)) &&
    matchesDeliveredSourceTargets(params, deliveryFact) &&
    isCurrentSourceConversation(params, params.sourceReplyFinal === true)
  );
}

export function shouldMirrorDeliveredSourceReplyToTranscript(
  params: SourceReplyTranscriptMirrorParams,
): boolean {
  return isEligibleSourceReplyTranscriptMirror(
    params,
    projectPluginMessageDeliveryFact(params.deliveredPayload),
  );
}

export async function mirrorDeliveredSourceReplyToTranscript(
  params: SourceReplyTranscriptMirrorParams,
): Promise<boolean> {
  const deliveryFact = projectPluginMessageDeliveryFact(params.deliveredPayload);
  const { agentId, sessionKey, channel } = params;
  const source = isEligibleSourceReplyTranscriptMirror(params, deliveryFact);
  const sentTo = source ? undefined : params.sentTo;
  if (
    !sessionKey ||
    (!source &&
      (!sentTo ||
        !params.deliveredPayloads?.length ||
        deliveryFact?.status !== "settled" ||
        deliveryFact.partialDelivery))
  ) {
    return false;
  }
  const sourceReplyFinal = source ? params.sourceReplyFinal : undefined;
  const own =
    sentTo?.sessionKey === sessionKey &&
    (parseSessionDeliveryRoute(sessionKey)?.channel === channel ||
      (hasCurrentSourceContext(params) &&
        matchesCurrentSourceTarget(params, "match") &&
        matchesDeliveredSourceTargets(params, deliveryFact)));
  const destination = own ? undefined : sentTo;
  const addressOf = (value = "") =>
    normalizeConversationPeerId(channel, value).replace(/^team:[^:]+:(?:user|channel):/i, "");
  let recipient = destination?.displayName;
  const target = destination?.target;
  if (!recipient && target && agentId) {
    try {
      const storePath = resolveSessionStorePathCore(params.cfg.session?.store, { agentId });
      const scope = { agentId, storePath };
      const match = await resolveCurrentConversationByDelivery(scope, {
        channel,
        accountId: normalizeAccountId(params.accountId),
        target,
        threadId: destination?.threadId,
      });
      const chat = match.ambiguous ? undefined : match.conversation;
      const key = chat?.sessionKey ?? sessionKey;
      const entry =
        chat && (chat.kind === "direct" ? chat.label : chat.sessionKey)
          ? await readSessionEntryReadOnlyInWorker({ ...scope, sessionKey: key })
          : undefined;
      if (chat && chat.kind !== "direct") {
        recipient =
          entry &&
          buildGroupDisplayTitle(entry.groupChannel ? { groupChannel: entry.groupChannel } : entry);
        const groupId = addressOf(entry?.groupId);
        if (groupId && recipient?.toLowerCase().includes(groupId.toLowerCase())) {
          recipient = undefined;
        }
      } else if (chat?.label) {
        const { label, peerId, nativeChannelId, nativeDirectUserId } = chat;
        const ids = [target, peerId, nativeChannelId, nativeDirectUserId];
        recipient = [...ids, entry?.displayName, entry?.label].includes(label) ? undefined : label;
      }
    } catch {}
  }
  const address = addressOf(target);
  const decoration = /(?:^| )(?:(?:user|channel) )?id:\S+(?: topic:\d+)?$/;
  recipient = normalizeOptionalString(recipient?.replace(decoration, ""));
  const dmId = recipient === `Mattermost DM from ${address}`;
  const internalId =
    /^(?:-?\d+|channel|groupchat|(?:user|channel|group|id|uuid|\d+):\S+(?: topic:\d+)?|@\d+:.*|\S+@(?:g\.us|lid|newsletter|thread\.tacv2))$/i;
  const slackId = channel === "slack" && /^[CDUGT][A-Z0-9]{8,}$/.test(recipient ?? "");
  if (slackId || dmId || recipient === address || (recipient && internalId.test(recipient))) {
    recipient = undefined;
  }
  if (
    !recipient &&
    !address.includes(":") &&
    !internalId.test(address) &&
    /^(?:\+[\d ()-]+|@[\w.-]+|[^\s@]+@[^\s@]+\.[^\s@]+)$/.test(address)
  ) {
    recipient = address;
  }
  if (channel === "irc" && recipient?.includes("!")) {
    recipient = recipient.split("!")[0];
  }
  const plan = createOutboundPayloadPlan(
    params.deliveredPayloads ?? [
      {
        text:
          readTrimmedStringAlias(params.actionParams, ["message", "content", "text", "caption"]) ??
          "",
        mediaUrl: readTrimmedStringAlias(params.actionParams, [
          "mediaUrl",
          "media",
          "path",
          "filePath",
          "fileUrl",
        ]),
        mediaUrls: normalizeOptionalTrimmedStringList(params.actionParams.mediaUrls),
        presentation: params.actionParams.presentation as ReplyPayload["presentation"],
        interactive: params.actionParams.interactive as ReplyPayload["interactive"],
        channelData: params.actionParams.channelData as ReplyPayload["channelData"],
        location: normalizeOutboundLocation(params.actionParams.location),
      },
    ],
    { cfg: params.cfg, surface: params.channel },
  );
  const mirror = projectOutboundPayloadPlanForMirror(plan);
  if (destination && mirror.mediaUrls.length) {
    const mediaDir = getMediaDir();
    mirror.mediaUrls = mirror.mediaUrls.map((url) => {
      const sandbox = !url.includes("://") && /(?:^|[\\/])media[\\/]inbound[\\/]/.test(url);
      if (!sandbox && !/^media:\/\/inbound\//i.test(url)) {
        return isPathInside(mediaDir, url) ? extractOriginalFilename(url) : url;
      }
      try {
        return extractOriginalFilename(decodeURIComponent(url));
      } catch {
        return extractOriginalFilename(url);
      }
    });
  }
  if (!mirror.text && mirror.mediaUrls.length === 0) {
    return false;
  }
  const sourceTurnId = normalizeOptionalString(params.toolContext?.currentSourceTurnId);
  const writerFence = getOwnedSessionTranscriptWriterFence({ sessionKey: params.sessionKey });
  const mediaRuntime =
    !destination && params.mediaAccess && mirror.mediaUrls.length
      ? await loadManagedMedia()
      : undefined;
  const contentRuntime = mediaRuntime
    ? await import("../../gateway/server-methods/chat-assistant-content.js")
    : undefined;
  let preparedBlocks: Record<string, unknown>[] = [];
  let committed = false;
  return await withChannelReadAuthority(
    mediaRuntime ? () => params.abortSignal?.throwIfAborted() : undefined,
    async () => {
      try {
        const result = await appendAssistantMessageToSessionTranscript({
          agentId: params.agentId,
          sessionKey,
          ...(params.sessionId ? { expectedSessionId: params.sessionId } : {}),
          ...(writerFence?.expectedLifecycleRevision !== undefined
            ? { expectedLifecycleRevision: writerFence.expectedLifecycleRevision }
            : {}),
          ...(writerFence ? { expectedWriterRunId: writerFence.expectedWriterRunId } : {}),
          text: destination ? (resolveMirroredTranscriptText(mirror) ?? undefined) : mirror.text,
          mediaUrls: !destination && mirror.mediaUrls.length ? mirror.mediaUrls : undefined,
          deliveryMirror: sentTo
            ? {
                kind: "message-tool-send",
                ...(destination ? { channel, recipient } : {}),
              }
            : undefined,
          idempotencyKey:
            sourceReplyFinal === true && params.idempotencyKey && sourceTurnId
              ? `${params.idempotencyKey}:terminal-receipt:${sourceTurnId}`
              : params.idempotencyKey,
          ...(sourceReplyFinal !== undefined
            ? {
                deliveryMirror: {
                  kind: "message-tool-source-reply" as const,
                  final: sourceReplyFinal,
                  ...(params.toolCallId ? { toolCallId: params.toolCallId } : {}),
                  ...(sourceTurnId ? { sourceTurnId } : {}),
                },
              }
            : {}),
          config: params.cfg,
          ...(mediaRuntime && contentRuntime
            ? {
                assertCurrent: () => params.abortSignal?.throwIfAborted(),
                prepareDisplayContent: async () => {
                  const { assistantContent } = await contentRuntime.buildAssistantReplyContent({
                    sessionKey,
                    agentId: params.agentId,
                    payloads: plan.map(({ payload }) => payload),
                    mediaAccess: params.mediaAccess,
                    assertCurrent: () => params.abortSignal?.throwIfAborted(),
                    abortSignal: params.abortSignal,
                    includeSensitiveMedia: false,
                  });
                  preparedBlocks = assistantContent ?? [];
                  if (
                    deliveryFact?.primaryPlatformMessageId &&
                    assistantContent?.some((block) => block.type === "attachment_error")
                  ) {
                    return [
                      ...assistantContent.filter((block) => block.type !== "attachment_error"),
                      {
                        type: "text",
                        text: "Attachment sent to the channel. Preview unavailable in chat history.",
                      },
                    ];
                  }
                  return assistantContent;
                },
                onMessageCommitted: (message, acceptCompletion) => {
                  committed = message.appended;
                  const blocks = readAssistantDisplayContent(message.message);
                  if (contentRuntime.hasManagedOutgoingAssistantContent(blocks)) {
                    acceptCompletion(async () => {
                      if (
                        !(await mediaRuntime.attachManagedOutgoingMediaToMessage({
                          messageId: message.messageId,
                          blocks,
                        }))
                      ) {
                        throw new Error("Source reply media ownership could not be persisted");
                      }
                    });
                  }
                },
              }
            : {}),
        });
        return result.ok;
      } finally {
        if (!committed && preparedBlocks.length && mediaRuntime) {
          await mediaRuntime.removeManagedOutgoingMediaBlocks({
            blocks: preparedBlocks,
            messageId: null,
          });
        }
      }
    },
    mediaRuntime ? params.abortSignal : undefined,
  );
}
