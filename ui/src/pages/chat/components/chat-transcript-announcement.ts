import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { splitMediaOutput } from "../../../../../src/media/parse-output.js";
import type { readModelFallbackNotice } from "../../../../../src/shared/model-fallback-notice.js";
import { t } from "../../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatMessageMetadataEnglish } from "../../../i18n/locales/en-chat-message-metadata.ts";
import { prepareChatMessageRender } from "../../../lib/chat/message-display.ts";
import { extractTextCached } from "../../../lib/chat/message-extract.ts";
import { normalizeAttachmentContentBlock } from "../../../lib/chat/message-normalizer-attachments.ts";
import { chatItemGroups } from "../chat-agent-run-grouping.ts";
import type { SystemEventRenderItem } from "../chat-system-event-grouping.ts";
import { transcriptMessageSourceKey } from "../chat-thread-item-identity.ts";
import {
  isSessionActivityGroup,
  isInterSessionMessage,
  readInterSessionSummary,
} from "../chat-turn-boundary.ts";
import { readAsyncQuestions } from "./chat-async-question-content.ts";
import { attachmentFailureReason } from "./chat-message-attachment-status.ts";
import {
  messageAttachmentSlots,
  messageImageSlots,
  messageMediaLayout,
} from "./chat-message-media-projection.ts";

registerChatComposerEnglish();

registerChatMessageMetadataEnglish();

type AnnouncementPart = {
  key: string;
  text: string;
  attachments?: readonly string[];
  failures?: readonly string[];
  holding?: boolean;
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
const ATTACHMENT_CUE_MAX_CHARS = 100;
const CAPTION_RESERVE_CHARS = 100;

function assistantMessageAttachmentFailures(message: unknown): string[] {
  const rawContent = asOptionalRecord(message)?.content;
  const content: unknown[] = Array.isArray(rawContent) ? rawContent : [];
  const failures = content.flatMap((item) =>
    (normalizeAttachmentContentBlock(item) ?? []).filter(
      (block) => block.type === "attachment_error",
    ),
  );
  return failures.map(
    ({ attachment }) =>
      `${attachment.label}: ${t("chat.attachments.notSent")}. ${attachmentFailureReason(attachment.code)}`,
  );
}

function stripMediaDirectives(text: string): string {
  return splitMediaOutput(text, { extractAudioDirectives: false }).text;
}

function spokenProse(text: string | null | undefined): string {
  return text ? stripMediaDirectives(text).trim() : "";
}

const withoutDirectivesCache = new WeakMap<object, unknown>();

function withoutMediaDirectives(message: unknown): unknown {
  const record = asOptionalRecord(message);
  if (!record) {
    return message;
  }
  const cached = withoutDirectivesCache.get(record);
  if (cached) {
    return cached;
  }
  const { text, content } = record;
  const stripped = {
    ...record,
    ...(typeof text === "string" ? { text: stripMediaDirectives(text) } : {}),
    ...(typeof content === "string"
      ? { content: stripMediaDirectives(content) }
      : Array.isArray(content)
        ? {
            content: content.map((block) => {
              const item = asOptionalRecord(block);
              return item && typeof item.text === "string"
                ? Object.assign({}, item, { text: stripMediaDirectives(item.text) })
                : block;
            }),
          }
        : {}),
  };
  withoutDirectivesCache.set(record, stripped);
  return stripped;
}

function assistantMessageAttachmentLabels(message: unknown): string[] {
  const { projection, renderInOrder } = messageMediaLayout(prepareChatMessageRender(message), {
    asyncQuestions: Boolean(readAsyncQuestions(message)),
  });
  const label = (name: string | undefined) =>
    `${t("chat.attachments.attachedFile")}: ${name?.trim() || t("chat.imageLightbox.untitled")}`;
  return [
    ...messageImageSlots(projection, renderInOrder).map((image) =>
      label(image.fileName?.trim() || image.alt),
    ),
    ...messageAttachmentSlots(projection, renderInOrder).flatMap((item) =>
      item.type === "attachment" ? [label(item.attachment.label)] : [],
    ),
  ];
}

function composeAnnouncement(
  failures: readonly string[],
  labels: readonly string[],
  prose = "",
): { text: string; spokenAttachments: string[]; spokenProse: boolean } {
  const parts: string[] = [];
  const spokenAttachments: string[] = [];
  let used = 0;
  const room = () => ANNOUNCEMENT_MAX_CHARS - used - (parts.length ? 1 : 0);
  const add = (text: string) => {
    if (!text) {
      return false;
    }
    used += text.length + (parts.length ? 1 : 0);
    parts.push(text);
    return true;
  };
  if (failures.length) {
    add(truncateUtf16Safe(failures.join(" "), ANNOUNCEMENT_MAX_CHARS));
  }
  const reserve = prose ? Math.min(prose.length, CAPTION_RESERVE_CHARS) + 1 : 0;
  for (const label of labels) {
    const cue = truncateUtf16Safe(label, ATTACHMENT_CUE_MAX_CHARS);
    if (cue.length + reserve <= room() && add(cue)) {
      spokenAttachments.push(label);
    }
  }
  const proseSpoken = Boolean(prose) && add(truncateUtf16Safe(prose, Math.max(room(), 0)));
  return { text: parts.join(" "), spokenAttachments, spokenProse: proseSpoken };
}

type MessageAnnouncement = Omit<AnnouncementPart, "key">;

function assistantMessageAnnouncement(message: unknown): MessageAnnouncement | null {
  const text = extractTextCached(withoutMediaDirectives(message))?.trim() ?? "";
  const attachments = assistantMessageAttachmentLabels(message);
  const failures = assistantMessageAttachmentFailures(message);
  return text || attachments.length || failures.length ? { text, attachments, failures } : null;
}

function assistantMessageFailureAnnouncement(message: unknown): MessageAnnouncement | null {
  const failures = assistantMessageAttachmentFailures(message);
  return failures.length ? { text: "", failures } : null;
}

function unspokenNames(names: readonly string[], spoken: ReadonlyMap<string, number>): string[] {
  const remaining = new Map(spoken);
  return names.filter((name) => {
    const count = remaining.get(name) ?? 0;
    remaining.set(name, count - 1);
    return count <= 0;
  });
}

function replySignature(reply: AnnouncementPart): string {
  return JSON.stringify([reply.failures ?? [], reply.attachments ?? [], reply.text]);
}

type ReplyRecord = {
  key: string | null;
  signature: string;
  spokenProse: boolean;
  spokenAttachments: Map<string, number>;
};

function heardReply(reply: AnnouncementPart | null | undefined): ReplyRecord {
  return {
    key: reply?.key ?? null,
    signature: reply ? replySignature(reply) : "",
    spokenProse: true,
    spokenAttachments: countNames(reply?.attachments ?? []),
  };
}

function pendingParts(record: ReplyRecord, reply: AnnouncementPart) {
  return {
    attachments: unspokenNames(reply.attachments ?? [], record.spokenAttachments),
    prose: record.spokenProse ? "" : reply.text,
  };
}

function addNames(counts: Map<string, number>, names: readonly string[]): void {
  for (const name of names) {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
}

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
  let holding = false;
  const announcement = (key: string, spoken: MessageAnnouncement): AnnouncementPart => ({
    ...spoken,
    key,
    text: truncateUtf16Safe(spoken.text, ANNOUNCEMENT_MAX_CHARS),
    ...(holding ? { holding } : {}),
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
          return announcement(owner.key, spoken);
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
            (streamPart) => streamPart.kind === "stream" && streamPart.text.trim(),
          );
          if (text?.kind === "stream") {
            const prose = spokenProse(text.text);
            if (prose) {
              return announcement(text.key, { text: prose });
            }
            holding = true;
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
            return announcement(source.key, { text });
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
          return announcement(group.messages.at(-1)?.key ?? group.key, {
            text: source ? `${label} ${source}` : label,
          });
        }
        if (group.role.toLowerCase() !== "assistant") {
          continue;
        }
        for (let index = group.messages.length - 1; index >= 0; index -= 1) {
          const source = group.messages[index];
          const spoken = messageAnnouncement(source?.message);
          if (spoken) {
            return announcement(source?.key ?? group.key, spoken);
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
  private record: ReplyRecord | undefined;
  private fallbackKey?: string;
  private pendingAttempts?: { runId: string; models: Set<string> };
  private lastMessage: unknown;
  current: { text: string } | null = null;

  sync(announcement: TranscriptAnnouncement | null, announce: boolean): void {
    if (!announce && this.record === undefined) {
      return;
    }
    const previousTail = this.lastMessage;
    const messages = announcement?.messages ?? [];
    this.lastMessage = messages.at(-1);
    const latest = announcement?.reply;
    const reply = latest?.holding ? undefined : latest;
    const fallback = announcement?.fallback;
    if (this.record === undefined || !announce) {
      if (!latest || latest.key !== this.record?.key) {
        this.record = heardReply(latest);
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
    const newReply = reply && reply.key !== this.record.key;
    const pending =
      reply && !newReply && replySignature(reply) !== this.record.signature
        ? pendingParts(this.record, reply)
        : { attachments: [], prose: "" };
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
    if (
      newReply ||
      newAttempt ||
      pending.attachments.length ||
      pending.prose ||
      (newFallback && !alreadyAnnounced)
    ) {
      const modelText = newAttempt
        ? attempt.text
        : newFallback && !alreadyAnnounced && fallback.text;
      if (newReply) {
        this.record = {
          key: reply.key,
          signature: replySignature(reply),
          spokenProse: false,
          spokenAttachments: new Map(),
        };
      }
      const update = newReply
        ? composeAnnouncement(reply.failures ?? [], reply.attachments ?? [], reply.text)
        : composeAnnouncement([], pending.attachments, pending.prose);
      addNames(this.record.spokenAttachments, update.spokenAttachments);
      this.record.spokenProse ||= update.spokenProse;
      const text = [modelText && truncateUtf16Safe(modelText, ANNOUNCEMENT_MAX_CHARS), update.text]
        .filter(Boolean)
        .join(" ");
      this.current = text ? { text } : null;
    }
    if (reply && reply.key === this.record.key) {
      this.record.signature = replySignature(reply);
    }
  }
}
