import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { onSettled, Show } from "solid-js";
import { CHAT_PENDING_INPUT_MESSAGE_PREFIX } from "../../../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import { CopyButton } from "../../../components/solid/copy-button.tsx";
import { registerChatMessageMetadataEnglish } from "../../../i18n/locales/en-chat-message-metadata.ts";
import type { ChatItem, NormalizedMessage } from "../../../lib/chat/chat-types.ts";
import {
  prepareChatMessageRender,
  type ChatMessageRenderPreparation,
} from "../../../lib/chat/message-display.ts";
import { normalizeRoleForGrouping } from "../../../lib/chat/message-normalizer.ts";
import type { ChatDisplayFacts } from "../../../lib/chat/row-display-facts.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { stripThinkingTags } from "../../../lib/strip-thinking-tags.ts";
import { assistantMessageCanOwnTurnActions } from "../chat-assistant-reply.ts";
import {
  type AssistantMessageExpansionState,
  isTruncatedChatMessage,
  resolveFullMessageRecovery,
  resolveSourceMessageId,
} from "../chat-message-recovery.ts";
import { persistedMessageEntryId } from "../chat-thread-items.ts";
import { MESSAGE_ACTION_BUTTON_CLASS, MessageActionButton } from "./chat-message-action-button.tsx";
import {
  registerMessageActionElements,
  type MessageActionElements,
} from "./chat-message-action-elements.ts";
import type { MessageActionDetails, MessageReplyTarget } from "./chat-message-markdown.types.ts";
import { extractMessageMediaText } from "./chat-message-media-projection.ts";
import { MessagePluginActions } from "./chat-message-plugin-actions.tsx";
import {
  hasActionRowReactionPicker,
  ownReactionEmoji,
  type MessageReactionOptions,
} from "./chat-message-reaction-model.ts";
import { MessageReactionPicker } from "./chat-message-reactions-view.tsx";
import { ReadAloud } from "./chat-read-aloud.tsx";

registerEnglishCatalog(registerChatMessageMetadataEnglish);

export const FULL_MESSAGE_RETRY_REVISION_LIMIT = 6;

const streamPreparations = new WeakMap<
  Extract<ChatItem, { kind: "stream" }>,
  ChatMessageRenderPreparation
>();

export function prepareChatStreamRender(part: Extract<ChatItem, { kind: "stream" }>) {
  let prepared = streamPreparations.get(part);
  if (!prepared) {
    prepared = prepareChatMessageRender({
      role: "assistant",
      content: [
        ...(part.thinking ? [{ type: "thinking", thinking: part.thinking }] : []),
        { type: "text", text: part.text },
      ],
      timestamp: part.startedAt,
    });
    streamPreparations.set(part, prepared);
  }
  return prepared;
}

export function resolveMessageReplyText(
  message: unknown,
  normalizedMessage: NormalizedMessage,
  markdown: string,
): string {
  return markdown || extractMessageMediaText(message, normalizedMessage.content);
}

export function resolveMessageActionDetails(
  { message, normalizedMessage, displayMarkdown: previewMarkdown }: ChatMessageRenderPreparation,
  params: {
    messageId: string;
    canFetchFullMessage?: boolean;
    displayFacts?: ChatDisplayFacts;
    getAssistantMessageExpansion?: (
      messageId: string,
    ) => AssistantMessageExpansionState | undefined;
    onReply?: (target: MessageReplyTarget) => void;
    senderLabel: string;
  },
): MessageActionDetails | null {
  const { messageId: renderMessageId, onReply, senderLabel } = params;
  const normalizedRole = normalizeRoleForGrouping(normalizedMessage.role);
  const role =
    normalizedRole === "tool" &&
    asNullableRecord(message)?.role === "assistant" &&
    assistantMessageCanOwnTurnActions(message)
      ? "assistant"
      : normalizedRole;
  const pendingInput =
    resolveSourceMessageId(message)?.startsWith(CHAT_PENDING_INPUT_MESSAGE_PREFIX) === true;
  const fullMessage = resolveFullMessageRecovery(message, role, params);
  const expansion = fullMessage?.state;
  const expandedMarkdown = expansion?.status === "loaded" ? expansion.markdown : previewMarkdown;
  const visibleMarkdown =
    role === "assistant" && expansion?.status === "loaded"
      ? stripThinkingTags(expandedMarkdown)
      : expandedMarkdown;
  const isConversationMessage = role === "assistant" || role === "user";
  const markdown = isConversationMessage || pendingInput ? visibleMarkdown : undefined;
  const textIncomplete =
    role === "user" &&
    fullMessage !== undefined &&
    (expansion?.status !== "loaded" || isTruncatedChatMessage(expansion.message));
  const replyMarkdown = resolveMessageReplyText(message, normalizedMessage, visibleMarkdown);
  const copyMarkdown = textIncomplete ? "" : replyMarkdown;
  const replyText = onReply && !pendingInput ? truncateUtf16Safe(replyMarkdown, 500) : "";
  const sourceMessageId = persistedMessageEntryId(message);
  const reactionMessageId = isConversationMessage && !pendingInput ? sourceMessageId : null;
  if (!copyMarkdown && !markdown && !replyText && !fullMessage && !reactionMessageId) {
    return null;
  }
  return {
    copyMarkdown,
    ...(textIncomplete ? { textIncomplete } : {}),
    ...(role === "assistant" && visibleMarkdown ? { readAloudText: visibleMarkdown } : {}),
    ...(reactionMessageId ? { reactionMessageId } : {}),
    ...(markdown === undefined ? {} : { markdown }),
    fullMessage,
    ...(replyText
      ? {
          replyTarget: {
            messageId: renderMessageId,
            text: replyText,
            senderLabel,
            ...(sourceMessageId ? { sourceMessageId } : {}),
          },
        }
      : {}),
  };
}

type MessageActionOptions = MessageReactionOptions & {
  agentId?: string;
  sessionKey?: string;
  onReply?: (target: MessageReplyTarget) => void;
};

export function hasMessageActionButtons(
  details: MessageActionDetails | null | undefined,
  opts: MessageActionOptions,
): details is MessageActionDetails {
  return Boolean(
    details &&
    (details.markdown ||
      (details.replyTarget && opts.onReply) ||
      hasActionRowReactionPicker(details.reactionMessageId, opts)),
  );
}

export function MessageActions(props: {
  details: MessageActionDetails | null | undefined;
  options: MessageActionOptions;
  actionOwner?: () => HTMLElement | undefined;
  messageKey?: string;
}) {
  const elements: MessageActionElements = {};
  onSettled(() => {
    const owner = props.actionOwner?.();
    return owner
      ? registerMessageActionElements(owner, () => props.messageKey, elements)
      : undefined;
  });
  return (
    <>
      <Show when={props.details?.replyTarget && props.options.onReply}>
        <ReplyButton target={props.details!.replyTarget!} onReply={props.options.onReply!} />
      </Show>
      <Show when={!props.details?.textIncomplete && props.details?.markdown}>
        <CopyButton
          text={props.details!.markdown!}
          class={MESSAGE_ACTION_BUTTON_CLASS}
          bare
          ref={(element) => {
            elements.copy = element;
          }}
        />
      </Show>
      <Show when={props.details?.readAloudText}>
        <ReadAloud
          sessionKey={props.options.sessionKey}
          text={props.details!.readAloudText!}
          buttonRef={(element) => {
            elements.readAloud = element;
          }}
        />
      </Show>
      <Show when={hasActionRowReactionPicker(props.details?.reactionMessageId, props.options)}>
        <MessageReactionPicker
          class="chat-reaction-action"
          placement={props.options.reactionPlacement ?? "bottom-start"}
          activeEmoji={ownReactionEmoji(
            props.options.messageReactions?.get(props.details!.reactionMessageId!),
            props.options.userId,
          )}
          onSelect={(emoji: string, remove: boolean) =>
            props.options.onReact?.(props.details!.reactionMessageId!, emoji, remove)
          }
        />
      </Show>
      <Show when={props.options.sessionKey && props.details?.pluginMessageId} keyed>
        {(messageId) => (
          <MessagePluginActions
            sessionKey={props.options.sessionKey!}
            agentId={props.options.agentId}
            messageId={messageId}
          />
        )}
      </Show>
    </>
  );
}

export function ReplyButton(props: {
  target: MessageReplyTarget;
  onReply: (target: MessageReplyTarget) => void;
}) {
  return (
    <MessageActionButton
      class="chat-reply-btn"
      label={t("chat.messages.replyToMessage")}
      tooltip={t("chat.messages.reply")}
      icon="messageSquare"
      onClick={() => props.onReply(props.target)}
    />
  );
}
