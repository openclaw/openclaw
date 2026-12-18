import type { Message } from "grammy/types";
import type { ChannelMessageDurableFinalAdapter } from "openclaw/plugin-sdk/channel-outbound";
import {
  copyReplyPayloadMetadata,
  resolveSendableOutboundReplyParts,
  type ReplyPayload,
} from "openclaw/plugin-sdk/reply-payload";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export type TelegramPromptContextSource = { transcriptMessageId: string };
export type TelegramPromptContextProjection = TelegramPromptContextSource & {
  partIndex: number;
  finalPart: boolean;
};
export type TelegramPromptContextProjectionMarker =
  | { kind: "valid"; projection: TelegramPromptContextProjection }
  | { kind: "invalid"; transcriptMessageId: string };
type TelegramPromptContextRecord = { messageId: number; message?: Message; text?: string };

function parseTranscriptMessageId(value: unknown): string | undefined {
  const id = isRecord(value) ? value.transcriptMessageId : undefined;
  return typeof id === "string" && id.trim() ? id : undefined;
}

function isTelegramTextOnlyChannelData(
  channelData: NonNullable<ReplyPayload["channelData"]>,
): boolean {
  if (Object.keys(channelData).length !== 1 || !isRecord(channelData.telegram)) {
    return false;
  }
  const telegram = channelData.telegram;
  if (Object.keys(telegram).length !== 1 || !isRecord(telegram.promptContextSource)) {
    return false;
  }
  const source = telegram.promptContextSource;
  return (
    Object.keys(source).length === 2 &&
    typeof source.transcriptMessageId === "string" &&
    typeof source.deliverySignature === "string"
  );
}

export function resolveTelegramPromptContextDeliverySignature(payload: ReplyPayload): string {
  const parts = resolveSendableOutboundReplyParts(payload);
  const spokenText = payload.spokenText ?? "";
  return JSON.stringify([parts.text, parts.mediaUrls, payload.audioAsVoice === true, spokenText]);
}

export function parseTelegramPromptContextProjection(
  value: unknown,
): TelegramPromptContextProjectionMarker | undefined {
  const transcriptMessageId = parseTranscriptMessageId(value);
  if (!transcriptMessageId || !isRecord(value)) {
    return undefined;
  }
  const { partIndex, finalPart } = value;
  return typeof partIndex === "number" &&
    Number.isSafeInteger(partIndex) &&
    partIndex >= 0 &&
    typeof finalPart === "boolean"
    ? { kind: "valid", projection: { transcriptMessageId, partIndex, finalPart } }
    : { kind: "invalid", transcriptMessageId };
}

export function resolveTelegramPromptContextSource(
  payload: ReplyPayload,
): TelegramPromptContextSource | undefined {
  const telegram = payload.channelData?.telegram;
  const taggedSource = isRecord(telegram) ? telegram.promptContextSource : undefined;
  const transcriptMessageId = parseTranscriptMessageId(taggedSource);
  const deliverySignature = isRecord(taggedSource) ? taggedSource.deliverySignature : undefined;
  return transcriptMessageId &&
    deliverySignature === resolveTelegramPromptContextDeliverySignature(payload)
    ? { transcriptMessageId }
    : undefined;
}

export function withTelegramPromptContextSource(
  payload: ReplyPayload,
  source: TelegramPromptContextSource | undefined,
): ReplyPayload {
  if (!source) {
    return payload;
  }
  const telegram = payload.channelData?.telegram;
  return copyReplyPayloadMetadata(payload, {
    ...payload,
    channelData: {
      ...payload.channelData,
      telegram: {
        ...(isRecord(telegram) ? telegram : {}),
        promptContextSource: {
          ...source,
          deliverySignature: resolveTelegramPromptContextDeliverySignature(payload),
        },
      },
    },
  });
}

export function createTelegramPromptContextProjectionCursor(source: TelegramPromptContextSource) {
  return {
    source,
    nextPartIndex: 0,
    complete: true,
    invalidate() {
      this.complete = false;
    },
    take(finalPart: boolean): TelegramPromptContextProjection {
      return {
        ...this.source,
        partIndex: this.nextPartIndex++,
        finalPart: this.complete && finalPart,
      };
    },
  };
}

export function createTelegramPromptContextProjectionSequence(params: {
  source?: TelegramPromptContextSource;
  record: (
    record: TelegramPromptContextRecord & {
      projection?: TelegramPromptContextProjection;
    },
  ) => Promise<boolean>;
}) {
  let cursor = params.source
    ? createTelegramPromptContextProjectionCursor(params.source)
    : undefined;
  let pending: TelegramPromptContextRecord | undefined;
  let started = false;
  const invalidate = () => cursor?.invalidate();
  const flush = async (finalPart: boolean) => {
    if (!pending) {
      return;
    }
    const record = pending;
    pending = undefined;
    const projection = cursor?.take(finalPart);
    const recorded = await params.record({ ...record, ...(projection ? { projection } : {}) });
    if (!recorded) {
      invalidate();
    }
  };
  return {
    get source() {
      return cursor?.source;
    },
    isFresh: () => !started && (cursor?.complete ?? true),
    async accept(record: TelegramPromptContextRecord) {
      started = true;
      await flush(false);
      pending = record;
    },
    finish: () => flush(true),
    invalidate,
    detach() {
      invalidate();
      cursor = undefined;
    },
    async fail() {
      invalidate();
      await flush(false);
    },
  };
}

export type TelegramPromptContextProjectionSequence = ReturnType<
  typeof createTelegramPromptContextProjectionSequence
>;

export function resolveCompleteTelegramPromptContextProjectionIds(
  markers: readonly (TelegramPromptContextProjectionMarker | undefined)[],
): ReadonlySet<string> {
  const grouped = new Map<string, TelegramPromptContextProjection[] | undefined>();
  for (const marker of markers) {
    if (!marker) {
      continue;
    }
    const id =
      marker.kind === "valid" ? marker.projection.transcriptMessageId : marker.transcriptMessageId;
    if (marker.kind === "invalid") {
      grouped.set(id, undefined);
    } else if (grouped.get(id) !== undefined || !grouped.has(id)) {
      grouped.set(id, [...(grouped.get(id) ?? []), marker.projection]);
    }
  }
  const complete = new Set<string>();
  for (const [id, parts] of grouped) {
    const ordered = parts?.toSorted((left, right) => left.partIndex - right.partIndex);
    if (
      ordered?.every(
        (part, index) =>
          part.partIndex === index && part.finalPart === (index === ordered.length - 1),
      )
    ) {
      complete.add(id);
    }
  }
  return complete;
}

// v2026.12.15 forum forks queued this fenced header without an endpoint.
// A response prefix or a longer fence may precede it. Never infer ownership
// from the destination, fork session, or disabled previews alone.
function isUnattributedForkRecap(payload: ReplyPayload, rewritten: boolean) {
  const data = payload.channelData?.telegram;
  const text = payload.text;
  if (!text || (isRecord(data) && data.expectedApiEndpointId !== undefined)) {
    return false;
  }
  const header =
    "Forked from the original thread. Earlier context is copied; new messages stay here.\n\nRecent messages:\n";
  // A hook can append a footer or replace the wrapper entirely. With a recorded
  // rewrite, a remaining copy of this header is ambiguous and needs a human check.
  if (rewritten) {
    return text.includes(header);
  }
  const fence = text.slice(text.lastIndexOf("\n") + 1);
  return (
    isRecord(data) &&
    data.linkPreview === false &&
    /^`{3,}$/u.test(fence) &&
    text.includes(fence + "\n" + header)
  );
}

export const telegramDurableFinalPolicy = {
  isTextOnlyChannelData: isTelegramTextOnlyChannelData,
  admitDeferredDelivery: ({ phase, threadId, queued }) => {
    if (
      phase === "recovery" &&
      threadId != null &&
      queued &&
      /^agent:[^:]+:fork:[^:]+$/u.test(queued.sessionKey ?? "") &&
      queued.entries.some(({ payload, replyHookChanged, messageHookChanged }) =>
        isUnattributedForkRecap(payload, replyHookChanged || messageHookChanged),
      )
    ) {
      return {
        status: "permanent_rejection",
        reason:
          "An older Telegram fork recap has no saved Bot API endpoint. Check the new topic and its copied session before sharing any history.",
      };
    }
    return { status: "allowed" };
  },
} satisfies ChannelMessageDurableFinalAdapter;
