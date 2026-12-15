import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { splitMediaOutput } from "../../../../../src/media/parse-output.js";
import type { readModelFallbackNotice } from "../../../../../src/shared/model-fallback-notice.js";
import { t } from "../../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatMessageMetadataEnglish } from "../../../i18n/locales/en-chat-message-metadata.ts";
import { extractTextCached } from "../../../lib/chat/message-extract.ts";
import { normalizeMessage } from "../../../lib/chat/message-normalizer.ts";
import { chatItemGroups } from "../chat-agent-run-grouping.ts";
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
  media?: "pending" | "directive";
  attachments?: string;
  prose?: string;
  runId?: string;
  streamed?: true;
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

function assistantMessageAttachmentText(message: unknown, prose = ""): string | null {
  const failures: string[] = [];
  const resized: string[] = [];
  for (const block of normalizeMessage(message).content) {
    if (block.type === "attachment_error") {
      const { label, code } = block.attachment;
      failures.push(`${label}: ${t("chat.attachments.notSent")}. ${attachmentFailureReason(code)}`);
    } else if (block.type === "image") {
      for (const image of block.sources) {
        if (image.downscaled) {
          resized.push(`${imageTitle(image)}: ${t("chat.imageLightbox.downscaledBadge")}.`);
        }
      }
    }
  }
  const details = [...failures, ...resized].join(" ");
  const available = ANNOUNCEMENT_MAX_CHARS - (prose ? prose.length + 1 : 0);
  if (resized.length && details.length > available) {
    const summary = [...failures, `${t("chat.imageLightbox.downscaledBadge")}.`].join(" ");
    return failures.length && summary.length > available ? failures.join(" ") : summary;
  }
  return details || null;
}

function assistantAnnouncement(
  key: string,
  message: unknown,
  active: boolean,
  frameRunId?: string,
): AnnouncementPart | null {
  const text = extractTextCached(message)?.trim();
  const parsed = text ? splitMediaOutput(text, { extractAudioDirectives: false }) : undefined;
  const attachmentText = assistantMessageAttachmentText(message, parsed?.text);
  const media = parsed?.mediaUrls?.length && !attachmentText;
  const description = [attachmentText, parsed?.text].filter(Boolean).join(" ");
  const attachments = parsed?.text ? assistantMessageAttachmentText(message) : null;
  const messageRunId = asOptionalRecord(message)?.runId;
  const runId = frameRunId ?? (typeof messageRunId === "string" ? messageRunId : undefined);
  if (!description && !(active && media)) {
    return null;
  }
  return {
    key,
    text: truncateUtf16Safe(description, ANNOUNCEMENT_MAX_CHARS),
    ...(media ? { media: active ? "pending" : "directive" } : {}),
    ...(attachments && parsed?.text ? { attachments, prose: parsed.text, runId } : {}),
  };
}

export function latestTranscriptAnnouncement(
  items: readonly ChatRenderItem[],
  liveItem?: ChatRenderItem,
): AnnouncementPart | null {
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
    let attachmentsOnly = false;
    if (item.kind === "agent-run-frame") {
      if (item.outcome.kind === "completed") {
        const owner = item.outcome.actionOwner;
        const reply = owner
          ? assistantAnnouncement(owner.key, owner.message, false, item.runId)
          : null;
        if (reply) {
          return reply;
        }
        attachmentsOnly = true;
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
            const streamed = text.text.trim();
            const prose = splitMediaOutput(streamed, { extractAudioDirectives: false }).text;
            return {
              ...announcement(text.key, streamed),
              prose,
              runId: item.runId,
              streamed: true,
            };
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
          const key = source?.key ?? group.key;
          if (attachmentsOnly) {
            const text = assistantMessageAttachmentText(source?.message);
            if (text) {
              return announcement(key, text);
            }
            continue;
          }
          const reply = assistantAnnouncement(
            key,
            source?.message,
            group.isStreaming ||
              (item.kind === "agent-run-frame" && item.outcome.kind === "active"),
            item.kind === "agent-run-frame" ? item.runId : undefined,
          );
          if (reply) {
            return reply;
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
  private pendingMediaKey?: string;
  private streamed?: { runId: string; prose: string | undefined };
  private fallbackKey?: string;
  private pendingAttempts?: { runId: string; models: Set<string> };
  private lastMessage: unknown;
  current: { text: string } | null = null;

  sync(announcement: TranscriptAnnouncement | null, announce: boolean): void {
    const reply = announcement?.reply;
    const awaitingMedia =
      reply?.media === "pending" ||
      (reply?.media === "directive" && reply.key === this.pendingMediaKey);
    if (awaitingMedia) {
      this.pendingMediaKey = reply.key;
    } else if (reply?.key === this.pendingMediaKey) {
      this.pendingMediaKey = undefined;
    }
    if (!announce && this.replyKey === undefined) {
      return;
    }
    const previousTail = this.lastMessage;
    const messages = announcement?.messages ?? [];
    this.lastMessage = messages.at(-1);
    const fallback = announcement?.fallback;
    if (this.replyKey === undefined || !announce) {
      if (!awaitingMedia || this.replyKey === undefined) {
        this.replyKey = reply?.key ?? null;
      }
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
    const newReply = !awaitingMedia && reply && reply.key !== this.replyKey;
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
      let replyText = newReply && reply.text;
      if (newReply) {
        this.replyKey = reply.key;
        const streamed = this.streamed;
        if (
          reply.attachments &&
          streamed &&
          reply.runId === streamed.runId &&
          reply.prose === streamed.prose
        ) {
          replyText = truncateUtf16Safe(reply.attachments, ANNOUNCEMENT_MAX_CHARS);
        }
        this.streamed =
          reply.streamed && reply.runId ? { runId: reply.runId, prose: reply.prose } : undefined;
      }
      const modelText = newAttempt
        ? attempt.text
        : newFallback && !alreadyAnnounced && fallback.text;
      const text = [modelText && truncateUtf16Safe(modelText, ANNOUNCEMENT_MAX_CHARS), replyText]
        .filter(Boolean)
        .join(" ");
      this.current = text ? { text } : null;
    }
  }
}
