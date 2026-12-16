import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { splitMediaOutput } from "../../../../../src/media/parse-output.js";
import type { readModelFallbackNotice } from "../../../../../src/shared/model-fallback-notice.js";
import { t } from "../../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatMessageMetadataEnglish } from "../../../i18n/locales/en-chat-message-metadata.ts";
import { extractTextCached } from "../../../lib/chat/message-extract.ts";
import { normalizeAttachmentContentBlock } from "../../../lib/chat/message-normalizer-attachments.ts";
import { normalizeMessage } from "../../../lib/chat/message-normalizer.ts";
import { chatItemGroups } from "../chat-agent-run-grouping.ts";
import type { SystemEventRenderItem } from "../chat-system-event-grouping.ts";
import { transcriptMessageSourceKey } from "../chat-thread-item-identity.ts";
import {
  isSessionActivityGroup,
  isInterSessionMessage,
  readInterSessionSummary,
} from "../chat-turn-boundary.ts";
import { attachmentFailureReason } from "./chat-message-attachment-status.ts";

registerChatComposerEnglish();

registerChatMessageMetadataEnglish();

type AnnouncementPart = {
  key: string;
  text: string;
  // Attachment labels already in `text`, so a later update to the same reply speaks only new ones.
  attachments?: readonly string[];
};

export type TranscriptAnnouncement = {
  reply: AnnouncementPart | null;
  fallback?: AnnouncementPart & { source: unknown };
  messages: readonly unknown[];
  attempt?: { runId: string; model: string; text: string };
  saved?: ReturnType<typeof readModelFallbackNotice>;
};

type ChatRenderItem = SystemEventRenderItem;
const ANNOUNCEMENT_MAX_CHARS = 500;

function assistantMessageAttachmentFailureText(message: unknown): string | null {
  const rawContent = asOptionalRecord(message)?.content;
  const content: unknown[] = Array.isArray(rawContent) ? rawContent : [];
  const failures = content.flatMap((item) =>
    (normalizeAttachmentContentBlock(item) ?? []).filter(
      (block) => block.type === "attachment_error",
    ),
  );
  const failureText = failures
    .map(
      ({ attachment }) =>
        `${attachment.label}: ${t("chat.attachments.notSent")}. ${attachmentFailureReason(attachment.code)}`,
    )
    .join(" ");
  return failureText || null;
}

// Media directives are delivery instructions, not prose: speak the attachment the chat shows instead.
function spokenProse(text: string | null | undefined): string {
  return text ? splitMediaOutput(text, { extractAudioDirectives: false }).text.trim() : "";
}

// Delivery replaces a directive's attachment with an image block, so name images as the frame does.
function assistantMessageAttachmentLabels(message: unknown): string[] {
  const label = (name: string | undefined) =>
    name ? `${t("chat.attachments.attachedFile")}: ${name}` : t("chat.attachments.attachedFile");
  return normalizeMessage(message).content.flatMap((item) => {
    if (item.type === "attachment") {
      return [label(item.attachment.label)];
    }
    if (item.type !== "image") {
      return [];
    }
    const named = item.sources.find((source) => source.fileName?.trim() || source.alt?.trim());
    return [label(named?.fileName?.trim() || named?.alt?.trim())];
  });
}

function assistantMessageAnnouncement(
  message: unknown,
): { text: string; attachments: string[] } | null {
  const attachments = assistantMessageAttachmentLabels(message);
  const text = [
    assistantMessageAttachmentFailureText(message),
    ...attachments,
    spokenProse(extractTextCached(message)),
  ]
    .filter(Boolean)
    .join(" ");
  return text ? { text, attachments } : null;
}

function assistantMessageFailureAnnouncement(message: unknown) {
  const text = assistantMessageAttachmentFailureText(message);
  return text ? { text, attachments: [] } : null;
}

export function latestTranscriptAnnouncement(
  items: readonly ChatRenderItem[],
  liveItem?: ChatRenderItem,
): AnnouncementPart | null {
  const announcement = (
    key: string,
    text: string,
    attachments: readonly string[] = [],
  ): AnnouncementPart => ({
    key,
    text: truncateUtf16Safe(text, ANNOUNCEMENT_MAX_CHARS),
    ...(attachments.length ? { attachments } : {}),
  });
  for (let itemIndex = items.length - 1; itemIndex >= 0; itemIndex -= 1) {
    const base = items[itemIndex];
    const item = base?.key === liveItem?.key ? liveItem : base;
    if (!item) {
      continue;
    }
    let messageAnnouncement = assistantMessageAnnouncement;
    if (item.kind === "agent-run-frame") {
      if (item.outcome.kind === "completed") {
        const owner = item.outcome.actionOwner;
        const spoken = owner ? assistantMessageAnnouncement(owner.message) : null;
        if (owner && spoken) {
          return announcement(owner.key, spoken.text, spoken.attachments);
        }
        messageAnnouncement = assistantMessageFailureAnnouncement;
      }
      if (item.outcome.kind === "failed") {
        continue;
      }
    }
    for (const part of item.kind === "agent-run-frame" ? item.parts.toReversed() : [item]) {
      if (part.kind === "stream-run") {
        if (item.kind === "agent-run-frame" && item.outcome.kind !== "completed") {
          const text = part.parts.findLast(
            (streamPart) => streamPart.kind === "stream" && spokenProse(streamPart.text),
          );
          if (text?.kind === "stream") {
            return announcement(text.key, spokenProse(text.text));
          }
        }
        continue;
      }
      for (const group of chatItemGroups(part).toReversed()) {
        if (isSessionActivityGroup(group) && isInterSessionMessage(group.messages[0]?.message)) {
          const source = group.messages.at(-1);
          const text =
            readInterSessionSummary(source?.message) ?? extractTextCached(source?.message);
          if (source && text) {
            return announcement(source.key, text);
          }
        }
        if (isSessionActivityGroup(group)) {
          const count = group.messages.length;
          const source = group.senderSession?.label ?? group.senderSession?.sessionKey;
          const label = t(
            source
              ? count === 1
                ? "chat.messages.interSessionUpdateFrom"
                : "chat.messages.interSessionUpdatesFrom"
              : count === 1
                ? "chat.messages.interSessionUpdate"
                : "chat.messages.interSessionUpdates",
            { count: String(count) },
          );
          return announcement(
            group.messages.at(-1)?.key ?? group.key,
            source ? `${label} ${source}` : label,
          );
        }
        if (group.role.toLowerCase() !== "assistant") {
          continue;
        }
        for (let index = group.messages.length - 1; index >= 0; index -= 1) {
          const source = group.messages[index];
          const spoken = messageAnnouncement(source?.message);
          if (spoken) {
            return announcement(source?.key ?? group.key, spoken.text, spoken.attachments);
          }
        }
      }
    }
  }
  return null;
}

function sourceIndex(messages: readonly unknown[], source: unknown): number {
  const index = messages.indexOf(source);
  if (index >= 0) {
    return index;
  }
  const key = transcriptMessageSourceKey(source);
  return key === null
    ? -1
    : messages.findIndex((message) => transcriptMessageSourceKey(message) === key);
}

export class TranscriptAnnouncementState {
  private replyKey: string | null | undefined;
  private replyAttachments: readonly string[] = [];
  private fallbackKey?: string;
  private pendingAttempts?: { runId: string; models: Set<string> };
  private lastMessage: unknown;
  current: { text: string } | null = null;

  sync(announcement: TranscriptAnnouncement | null, announce: boolean): void {
    if (!announce && this.replyKey === undefined) {
      return;
    }
    const previousTail = this.lastMessage;
    const messages = announcement?.messages ?? [];
    this.lastMessage = messages.at(-1);
    const reply = announcement?.reply;
    const fallback = announcement?.fallback;
    if (this.replyKey === undefined || !announce) {
      this.replyKey = reply?.key ?? null;
      this.replyAttachments = reply?.attachments ?? [];
      this.fallbackKey = fallback?.key;
      this.current = null;
      return;
    }
    if (fallback && previousTail !== undefined && fallback.key !== this.fallbackKey) {
      const boundary = sourceIndex(messages, previousTail);
      const position = boundary >= 0 ? sourceIndex(messages, fallback.source) : -1;
      if (position >= 0 && position <= boundary) {
        this.fallbackKey = fallback.key;
      }
    }
    const newReply = reply && reply.key !== this.replyKey;
    // The same reply can gain its attachment later, as when delivery replaces a provisional row.
    const newAttachments =
      reply && !newReply
        ? (reply.attachments ?? []).filter((label) => !this.replyAttachments.includes(label))
        : [];
    const attempt = announcement?.attempt;
    const saved = announcement?.saved;
    const newFallback = fallback && fallback.key !== this.fallbackKey;
    let alreadyAnnounced = false;
    if (newFallback) {
      this.fallbackKey = fallback.key;
      if (saved && this.pendingAttempts?.runId === saved.runId) {
        if (saved.phase === "restored") {
          this.pendingAttempts.models.delete(saved.fromModel);
          alreadyAnnounced = attempt !== undefined;
        } else {
          alreadyAnnounced = this.pendingAttempts.models.delete(saved.toModel);
        }
      }
    }
    const newAttempt =
      attempt &&
      (attempt.runId !== this.pendingAttempts?.runId ||
        !this.pendingAttempts.models.has(attempt.model));
    if (newAttempt) {
      if (this.pendingAttempts?.runId !== attempt.runId) {
        this.pendingAttempts = { runId: attempt.runId, models: new Set() };
      }
      this.pendingAttempts.models.add(attempt.model);
    }
    if (newReply || newAttempt || newAttachments.length || (newFallback && !alreadyAnnounced)) {
      this.replyKey = reply?.key ?? this.replyKey;
      if (reply) {
        this.replyAttachments = reply.attachments ?? [];
      }
      const modelText = newAttempt
        ? attempt.text
        : newFallback && !alreadyAnnounced && fallback.text;
      const text = [
        modelText && truncateUtf16Safe(modelText, ANNOUNCEMENT_MAX_CHARS),
        newReply ? reply.text : newAttachments.join(" "),
      ]
        .filter(Boolean)
        .join(" ");
      this.current = text ? { text } : null;
    }
  }
}
