import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { splitMediaOutput } from "../../../../../src/media/parse-output.js";
import type { readModelFallbackNotice } from "../../../../../src/shared/model-fallback-notice.js";
import { t } from "../../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatMessageMetadataEnglish } from "../../../i18n/locales/en-chat-message-metadata.ts";
import { resolveMessageDisplayMarkdown } from "../../../lib/chat/message-display.ts";
import { extractText, extractTextCached } from "../../../lib/chat/message-extract.ts";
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
import { readAsyncQuestions } from "./chat-async-question-content.ts";
import { attachmentFailureReason } from "./chat-message-attachment-status.ts";
import { projectMessageMedia } from "./chat-message-media-projection.ts";
import { transcriptImageName } from "./chat-transcript-attachments.ts";

registerChatComposerEnglish();

registerChatMessageMetadataEnglish();

type AnnouncementPart = {
  key: string;
  text: string;
  cues?: readonly string[];
  runId?: string;
  streaming?: boolean;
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
const CUE_LABEL_MAX_CHARS = 100;
const CAPTION_RESERVE_CHARS = 100;

function stripMediaDirectives(text: string): string {
  return splitMediaOutput(text, { extractAudioDirectives: false }).text;
}

function stripTextDirectives(value: unknown): unknown {
  if (typeof value === "string") {
    return stripMediaDirectives(value);
  }
  const block = asOptionalRecord(value);
  return typeof block?.text === "string"
    ? { ...block, text: stripMediaDirectives(block.text) }
    : value;
}

function assistantMessageProse(message: unknown): string {
  const text = extractTextCached(message)?.trim() ?? "";
  const record = asOptionalRecord(message);
  if (!record || !/media:/iu.test(text)) {
    return text;
  }
  const { content } = record;
  const stripped = {
    ...record,
    text: stripTextDirectives(record.text),
    content: Array.isArray(content)
      ? content.map(stripTextDirectives)
      : stripTextDirectives(content),
  };
  return extractText(stripped)?.trim() ?? "";
}

function assistantMessageCues(message: unknown) {
  const normalized = normalizeMessage(message);
  const media = projectMessageMedia(message, normalized.content);
  const inline =
    media.orderedContent.some((item) => item.type !== "text") &&
    resolveMessageDisplayMarkdown(message, normalized) &&
    !readAsyncQuestions(message);
  const images = inline ? media.supplementalImages : media.images;
  const attachments = inline
    ? [...media.supplementalAttachments, ...media.orderedContent]
    : media.attachments;
  const label = (name: string | undefined) =>
    truncateUtf16Safe(name?.trim() || t("chat.imageLightbox.untitled"), CUE_LABEL_MAX_CHARS);
  const delivered = (name: string | undefined) =>
    `${t("chat.attachments.attachedFile")}: ${label(name)}`;
  return {
    failures: attachments.flatMap((item) =>
      item.type === "attachment_error"
        ? `${label(item.attachment.label)}: ${t("chat.attachments.notSent")}. ${attachmentFailureReason(item.attachment.code)}`
        : [],
    ),
    files: [
      ...images.map((image) => delivered(transcriptImageName(image))),
      ...attachments.flatMap((item) => {
        if (item.type === "image") {
          return delivered(transcriptImageName(item.image));
        }
        return item.type === "attachment" ? delivered(item.attachment.label) : [];
      }),
    ],
  };
}

type MessageAnnouncement = Omit<AnnouncementPart, "key">;

function assistantMessageAnnouncement(message: unknown): MessageAnnouncement | null {
  const text = assistantMessageProse(message);
  const { failures, files } = assistantMessageCues(message);
  const cues = [...failures, ...files];
  return text || cues.length ? { text, cues } : null;
}

function assistantMessageFailures(message: unknown): MessageAnnouncement | null {
  const cues = assistantMessageCues(message).failures;
  return cues.length ? { text: "", cues } : null;
}

function unspokenCues(cues: readonly string[], spoken: readonly string[]): string[] {
  const remaining = [...spoken];
  return cues.filter((cue) => {
    const index = remaining.indexOf(cue);
    if (index >= 0) {
      remaining.splice(index, 1);
    }
    return index < 0;
  });
}

function cuesThatFit(cues: readonly string[], prose: string): string[] {
  let room =
    ANNOUNCEMENT_MAX_CHARS - (prose ? Math.min(prose.length, CAPTION_RESERVE_CHARS) + 1 : 0);
  return cues.filter((cue) => {
    const fits = cue.length <= room;
    room -= fits ? cue.length + 1 : 0;
    return fits;
  });
}

export function latestTranscriptAnnouncement(
  items: readonly ChatRenderItem[],
  liveItem?: ChatRenderItem,
  sideChat = false,
): AnnouncementPart | null {
  const inherited = (message: unknown) =>
    sideChat && nativeHistoryMessagePosition(message)?.inherited;
  const announcement = (key: string, text: string, cues?: readonly string[]): AnnouncementPart => ({
    key,
    text: truncateUtf16Safe(text, ANNOUNCEMENT_MAX_CHARS),
    cues,
  });
  for (let itemIndex = items.length - 1; itemIndex >= 0; itemIndex -= 1) {
    const base = items[itemIndex];
    const item = base?.key === liveItem?.key ? liveItem : base;
    if (!item) {
      continue;
    }
    let readMessage = assistantMessageAnnouncement;
    if (item.kind === "agent-run-frame") {
      if (item.outcome.kind === "completed") {
        const owner = item.outcome.actionOwner;
        if (owner && inherited(owner.message)) {
          return null;
        }
        const reply = owner ? assistantMessageAnnouncement(owner.message) : null;
        if (owner && reply) {
          return { ...announcement(owner.key, reply.text, reply.cues), runId: item.runId };
        }
        readMessage = assistantMessageFailures;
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
          const prose = text?.kind === "stream" ? stripMediaDirectives(text.text).trim() : "";
          if (text && prose) {
            return {
              ...announcement(text.key, prose),
              streaming: true,
              runId: item.outcome.kind === "active" ? item.runId : undefined,
            };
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
          const reply = readMessage(source?.message);
          if (reply) {
            return {
              ...announcement(source?.key ?? group.key, reply.text, reply.cues),
              runId: group.runId,
            };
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

type HeardReply = { spoken: readonly string[]; prose: boolean; seen: string };

export class TranscriptAnnouncementState {
  private replyKey: string | null | undefined;
  private readonly heardReplies = new Map<string, HeardReply>();
  private streamedProse?: AnnouncementPart;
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
    const stream = this.streamedProse;
    if (
      !announce ||
      !reply?.streaming ||
      reply.key !== stream?.key ||
      reply.runId !== stream.runId
    ) {
      this.streamedProse = undefined;
    }
    const seen = JSON.stringify(reply);
    const heard =
      reply && (!reply.streaming || reply.key === this.replyKey)
        ? this.heardReplies.get(reply.key)
        : undefined;
    const fallback = announcement?.fallback;
    if (this.replyKey === undefined || !announce) {
      this.replyKey = reply?.key ?? null;
      if (reply && !heard) {
        this.heardReplies.set(reply.key, {
          spoken: reply.cues ?? [],
          prose: Boolean(reply.text),
          seen,
        });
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
    const changed = reply && heard?.seen !== seen;
    const streamed =
      !heard &&
      !reply?.streaming &&
      stream?.runId &&
      reply?.runId === stream.runId &&
      reply.text === stream.text;
    const prose = changed && !heard?.prose && !streamed ? reply.text : "";
    const cues = changed
      ? cuesThatFit(unspokenCues(reply.cues ?? [], heard?.spoken ?? []), prose)
      : [];
    const replyText = truncateUtf16Safe(
      [...cues, prose].filter(Boolean).join(" "),
      ANNOUNCEMENT_MAX_CHARS,
    );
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
    if (reply) {
      this.replyKey = reply.key;
      this.heardReplies.set(reply.key, {
        spoken: [...(heard?.spoken ?? []), ...cues],
        prose: heard?.prose || Boolean(reply.text),
        seen,
      });
      if (reply.streaming && prose) {
        this.streamedProse = reply;
      }
    }
    if (replyText || newAttempt || (newFallback && !alreadyAnnounced)) {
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
