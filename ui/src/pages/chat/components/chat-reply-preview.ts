import type { NormalizedMessage } from "../../../lib/chat/chat-types.ts";
import { userTurnRunId } from "../../../lib/chat/history-message-identity.ts";
import { prepareChatMessageRender } from "../../../lib/chat/message-display.ts";
import { normalizeRoleForGrouping } from "../../../lib/chat/message-normalizer.ts";
import { DEFAULT_AGENT_ID } from "../../../lib/sessions/session-key.ts";
import { persistedMessageEntryId } from "../chat-thread-items.ts";
import { extractMessageMediaText } from "./chat-message-media-projection.ts";
import { resolveMessageGroupSenderLabel } from "./chat-message-sender.ts";
import type { ReplyPreview, ReplyPreviewLookup } from "./chat-reply-preview.types.ts";
import { resolveAssistantDisplayAvatar } from "./chat-welcome.ts";

export type LoadedReplySource = {
  message: unknown;
  messageId: string;
  senderLabel: string;
};

export type ReplyMessageStatus = "pending" | "missing" | "oversized";

const STATUS_PREVIEWS = {
  pending: { pending: true },
  missing: { missing: true },
  oversized: { oversized: true },
} as const;

type ReplyPreviewProps = Omit<
  Parameters<typeof resolveAssistantDisplayAvatar>[0],
  "assistantAvatar"
> & {
  assistantAvatar?: string | null;
  assistantName: string;
  userId?: string | null;
  userName?: string | null;
  senderAgentAvatars?: ReadonlyMap<string, string | null>;
  replyMessageAccess?: {
    read: (messageId: string) => unknown;
    status?: (messageId: string) => ReplyMessageStatus | undefined;
    [key: string]: unknown;
  };
};

export function resolveMessageReplyText(
  message: unknown,
  normalizedMessage: NormalizedMessage,
  markdown: string,
): string {
  return markdown || extractMessageMediaText(message, normalizedMessage.content);
}

function projectResolvedReplyPreview(
  message: unknown,
  replyToId: string,
  props: ReplyPreviewProps,
  loaded?: LoadedReplySource,
): ReplyPreview | undefined {
  const { normalizedMessage: normalized, displayMarkdown } = prepareChatMessageRender(message);
  const text = resolveMessageReplyText(message, normalized, displayMarkdown);
  const persistedId = persistedMessageEntryId(message);
  if (!text && !persistedId) {
    return undefined;
  }
  const group = {
    ...normalized,
    messages: [{ message }],
  };
  const sourceMessageId = persistedId ?? replyToId;
  const isAssistant = normalizeRoleForGrouping(normalized.role) === "assistant";
  const openingAgentId =
    !isAssistant && normalized.sender?.identity?.type === "agent"
      ? normalized.sender.identity.id
      : undefined;
  const isAgentAuthored = isAssistant || openingAgentId !== undefined;
  const agentId =
    openingAgentId ?? normalized.senderSession?.agentId ?? props.currentAgentId ?? DEFAULT_AGENT_ID;
  const isCurrentAgent = agentId === (props.currentAgentId ?? DEFAULT_AGENT_ID);
  const senderLabel =
    isAssistant && !isCurrentAgent
      ? normalized.senderLabel?.trim() ||
        props.agents?.find((agent) => agent.id === agentId)?.identity?.name?.trim() ||
        null
      : (loaded?.senderLabel ?? resolveMessageGroupSenderLabel(group, props, props.currentAgentId));
  return {
    messageId: loaded?.messageId ?? sourceMessageId,
    sourceMessageId: loaded ? replyToId : sourceMessageId,
    senderLabel,
    sender: isAgentAuthored
      ? {
          ...normalized.sender,
          ...(senderLabel ? { name: senderLabel } : {}),
          identity: normalized.sender?.identity ?? { type: "agent", id: agentId },
        }
      : normalized.sender,
    ...(isAgentAuthored
      ? {
          agentAvatar: resolveAssistantDisplayAvatar({
            currentAgentId: agentId,
            agents: props.agents,
            assistantAvatar: isCurrentAgent ? (props.assistantAvatar ?? null) : null,
            assistantAvatarUrl: isCurrentAgent
              ? props.assistantAvatarUrl
              : props.senderAgentAvatars?.get(agentId),
            assistantAvatarSource: isCurrentAgent ? props.assistantAvatarSource : undefined,
          }),
        }
      : {}),
    ...(isAssistant ? {} : { turnRunId: userTurnRunId(message) ?? undefined }),
    text,
  };
}

export function createReplyPreviewResolver(
  loadedReplySources: ReadonlyMap<string, LoadedReplySource>,
  props: ReplyPreviewProps,
): ReplyPreviewLookup {
  const resolved = new Map<string, ReturnType<ReplyPreviewLookup>>();
  return (replyToId) => {
    if (resolved.has(replyToId)) {
      return resolved.get(replyToId);
    }
    const loaded = loadedReplySources.get(replyToId);
    const message = loaded?.message ?? props.replyMessageAccess?.read(replyToId);
    const status = message ? undefined : props.replyMessageAccess?.status?.(replyToId);
    const preview = message
      ? projectResolvedReplyPreview(message, replyToId, props, loaded)
      : status && STATUS_PREVIEWS[status];
    resolved.set(replyToId, preview);
    return preview;
  };
}
