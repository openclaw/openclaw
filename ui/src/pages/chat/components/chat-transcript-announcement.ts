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
import { projectMessageMedia } from "./chat-message-media-projection.ts";
import type { ImageBlock } from "./chat-message-media.ts";

registerChatComposerEnglish();

registerChatMessageMetadataEnglish();

type AnnouncementPart = {
  key: string;
  text: string;
  // Every attachment name the reply shows, one entry per card or image.
  attachments?: readonly string[];
  // The names `text` actually speaks; a name the budget left out is still unannounced.
  spokenAttachments?: readonly string[];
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

// Name each card and image the transcript shows, from the same projection that renders them.
function assistantMessageAttachmentLabels(message: unknown): string[] {
  const { orderedContent, supplementalImages, supplementalAttachments } = projectMessageMedia(
    message,
    normalizeMessage(message).content,
  );
  const label = (name: string | undefined) =>
    `${t("chat.attachments.attachedFile")}: ${name?.trim() || t("chat.imageLightbox.untitled")}`;
  const imageLabel = (image: ImageBlock) => label(image.fileName?.trim() || image.alt);
  return [
    ...orderedContent.flatMap((item) =>
      item.type === "attachment"
        ? [label(item.attachment.label)]
        : item.type === "image"
          ? [imageLabel(item.image)]
          : [],
    ),
    ...supplementalImages.map(imageLabel),
    ...supplementalAttachments.flatMap((item) =>
      item.type === "attachment" ? [label(item.attachment.label)] : [],
    ),
  ];
}

// Failures go first so they stay audible past long prose; names come next and are kept whole,
// so a name is either spoken or left for a later update.
function boundedAnnouncement(
  lead: string | null | undefined,
  labels: readonly string[],
  prose = "",
): { text: string; spokenAttachments: string[] } {
  const parts: string[] = [];
  const spokenAttachments: string[] = [];
  let used = 0;
  const room = () => ANNOUNCEMENT_MAX_CHARS - used - (parts.length ? 1 : 0);
  const add = (text: string) => {
    used += text.length + (parts.length ? 1 : 0);
    parts.push(text);
  };
  if (lead) {
    add(truncateUtf16Safe(lead, ANNOUNCEMENT_MAX_CHARS));
  }
  for (const label of labels) {
    if (label.length > room()) {
      break;
    }
    add(label);
    spokenAttachments.push(label);
  }
  if (prose && room() > 0) {
    add(truncateUtf16Safe(prose, room()));
  }
  return { text: parts.join(" "), spokenAttachments };
}

type MessageAnnouncement = Omit<AnnouncementPart, "key">;

function assistantMessageAnnouncement(message: unknown): MessageAnnouncement | null {
  const attachments = assistantMessageAttachmentLabels(message);
  const { text, spokenAttachments } = boundedAnnouncement(
    assistantMessageAttachmentFailureText(message),
    attachments,
    spokenProse(extractTextCached(message)),
  );
  return text ? { text, attachments, spokenAttachments } : null;
}

function assistantMessageFailureAnnouncement(message: unknown): MessageAnnouncement | null {
  const text = assistantMessageAttachmentFailureText(message);
  return text ? { text } : null;
}

// Count how many times each name appears, so two files with one name stay two occurrences.
function countNames(names: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const name of names) {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}

export function latestTranscriptAnnouncement(
  items: readonly ChatRenderItem[],
  liveItem?: ChatRenderItem,
): AnnouncementPart | null {
  const announcement = (key: string, text: string, spoken?: MessageAnnouncement) => ({
    ...spoken,
    key,
    text: truncateUtf16Safe(text, ANNOUNCEMENT_MAX_CHARS),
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
          return announcement(owner.key, spoken.text, spoken);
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
          // A stream of only a directive speaks nothing yet, but still owns the reply, so an
          // earlier reply is not read again; its attachment is named once delivered.
          const text = part.parts.findLast(
            (streamPart) => streamPart.kind === "stream" && streamPart.text.trim(),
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
            return announcement(source?.key ?? group.key, spoken.text, spoken);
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
  private spokenAttachments = new Map<string, number>();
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
      // Restored history counts as heard; a quiet refresh of the reply keeps what was spoken.
      if (!reply || reply.key !== this.replyKey) {
        this.spokenAttachments = countNames(reply?.attachments ?? []);
      }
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
    // The same reply can gain attachments later, as when delivery replaces a provisional row.
    // Delivery of a file already named keeps its count; another file with the same name adds one.
    const attachments = reply?.attachments ?? [];
    const changed =
      reply &&
      !newReply &&
      (attachments.length !== this.replyAttachments.length ||
        attachments.some((label, index) => label !== this.replyAttachments[index]));
    const unspoken = new Map(this.spokenAttachments);
    const newAttachments = changed
      ? attachments.filter((label) => {
          const remaining = unspoken.get(label) ?? 0;
          unspoken.set(label, remaining - 1);
          return remaining <= 0;
        })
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
      const modelText = newAttempt
        ? attempt.text
        : newFallback && !alreadyAnnounced && fallback.text;
      const update = newReply
        ? { text: reply.text, spokenAttachments: reply.spokenAttachments ?? [] }
        : boundedAnnouncement(null, newAttachments);
      if (newReply) {
        this.spokenAttachments = new Map();
      }
      for (const label of update.spokenAttachments) {
        this.spokenAttachments.set(label, (this.spokenAttachments.get(label) ?? 0) + 1);
      }
      this.replyKey = reply?.key ?? this.replyKey;
      const text = [modelText && truncateUtf16Safe(modelText, ANNOUNCEMENT_MAX_CHARS), update.text]
        .filter(Boolean)
        .join(" ");
      this.current = text ? { text } : null;
    }
    if (reply) {
      this.replyAttachments = attachments;
    }
  }
}
