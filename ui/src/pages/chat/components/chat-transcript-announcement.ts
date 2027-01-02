import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { readModelFallbackNotice } from "../../../../../src/shared/model-fallback-notice.js";
import { t } from "../../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatMessageMetadataEnglish } from "../../../i18n/locales/en-chat-message-metadata.ts";
import { extractTextCached } from "../../../lib/chat/message-extract.ts";
import { normalizeAttachmentContentBlock } from "../../../lib/chat/message-normalizer-attachments.ts";
import { normalizeMessage } from "../../../lib/chat/message-normalizer.ts";
import { chatItemGroups } from "../chat-agent-run-grouping.ts";
import { nativeHistoryMessagePosition } from "../chat-history-pagination.ts";
import type { SystemEventRenderItem } from "../chat-system-event-grouping.ts";
import { transcriptMessageSourceKey } from "../chat-thread-item-identity.ts";
import {
  isSessionActivityGroup,
  isInterSessionMessage,
  readInterSessionSummary,
} from "../chat-turn-boundary.ts";
import { imageTitle } from "./chat-image-presentation.ts";
import { attachmentFailureReason } from "./chat-message-attachment-status.ts";

registerChatComposerEnglish();

registerChatMessageMetadataEnglish();

type AnnouncementPart = {
  key: string;
  text: string;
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

function assistantMessageResizeText(message: unknown): string {
  return normalizeMessage(message)
    .content.flatMap((block) => (block.type === "image" ? block.sources : []))
    .filter((image) => image.downscaled)
    .map((image) => `${imageTitle(image)}: ${t("chat.imageLightbox.downscaledBadge")}.`)
    .join(" ");
}

function assistantMessageAnnouncementText(message: unknown): string | null {
  const text = extractTextCached(message)?.trim();
  const failureText = assistantMessageAttachmentFailureText(message);
  const answer = [failureText, text].filter(Boolean).join(" ");
  const resizeText = assistantMessageResizeText(message);
  const statuses = resizeText ? [resizeText, `${t("chat.imageLightbox.downscaledBadge")}.`] : [];
  const announced = statuses
    .map((status) => [answer, status].filter(Boolean).join(" "))
    .find((candidate) => candidate.length <= ANNOUNCEMENT_MAX_CHARS);
  return announced ?? (answer || null);
}

export function latestTranscriptAnnouncement(
  items: readonly ChatRenderItem[],
  liveItem?: ChatRenderItem,
  sideChat = false,
): AnnouncementPart | null {
  const inherited = (message: unknown) =>
    sideChat && nativeHistoryMessagePosition(message)?.inherited;
  const announcement = (key: string, text: string): AnnouncementPart => ({
    key,
    text: truncateUtf16Safe(text, ANNOUNCEMENT_MAX_CHARS),
  });
  for (let itemIndex = items.length - 1; itemIndex >= 0; itemIndex -= 1) {
    const base = items[itemIndex];
    const item = base?.key === liveItem?.key ? liveItem : base;
    if (!item) {
      continue;
    }
    let messageText = assistantMessageAnnouncementText;
    if (item.kind === "agent-run-frame") {
      if (item.outcome.kind === "completed") {
        const owner = item.outcome.actionOwner;
        if (owner && inherited(owner.message)) {
          return null;
        }
        const text = owner ? assistantMessageAnnouncementText(owner.message) : null;
        if (owner && text) {
          return announcement(owner.key, text);
        }
        messageText = assistantMessageAttachmentFailureText;
      }
      if (item.outcome.kind === "failed") {
        continue;
      }
    }
    for (const part of item.kind === "agent-run-frame" ? item.parts.toReversed() : [item]) {
      if (part.kind === "stream-run") {
        if (item.kind === "agent-run-frame" && item.outcome.kind !== "completed") {
          const text = part.parts.findLast(
            (streamPart) => streamPart.kind === "stream" && streamPart.text.trim(),
          );
          if (text?.kind === "stream") {
            return announcement(text.key, text.text.trim());
          }
        }
        continue;
      }
      for (const group of chatItemGroups(part).toReversed()) {
        if (inherited(group.messages.at(-1)?.message)) {
          return null;
        }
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
          const text = messageText(source?.message);
          if (text) {
            return announcement(source?.key ?? group.key, text);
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
    if (newReply || newAttempt || (newFallback && !alreadyAnnounced)) {
      this.replyKey = reply?.key ?? this.replyKey;
      const modelText = newAttempt
        ? attempt.text
        : newFallback && !alreadyAnnounced && fallback.text;
      const text = [
        modelText && truncateUtf16Safe(modelText, ANNOUNCEMENT_MAX_CHARS),
        newReply && reply.text,
      ]
        .filter(Boolean)
        .join(" ");
      this.current = text ? { text } : null;
    }
  }
}
