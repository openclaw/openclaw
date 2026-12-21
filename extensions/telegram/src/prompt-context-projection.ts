import type { Message } from "grammy/types";
import type { ChannelMessageDurableFinalAdapter } from "openclaw/plugin-sdk/channel-outbound";
import {
  copyReplyPayloadMetadata,
  resolveSendableOutboundReplyParts,
  type ReplyPayload,
} from "openclaw/plugin-sdk/reply-payload";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { mergeTelegramAccountConfig, resolveDefaultTelegramAccountId } from "./accounts.js";
import { lookupTelegramChat } from "./api-fetch.js";
import { telegramApiEndpointId, telegramTopicOwnerId } from "./api-root.js";
import { parseTelegramThreadId } from "./outbound-params.js";
import {
  normalizeTelegramChatId,
  normalizeTelegramLookupTarget,
  parseTelegramTarget,
  replaceTelegramTargetChatId,
} from "./targets.js";
import { resolveTelegramSupergroupThreadScope } from "./thread-spec.js";
import { resolveTelegramBotUserIdFromToken } from "./token-fingerprint.js";
import { prepareTelegramDeliveryToken } from "./token.js";
import { resolveTelegramDeliveryThread } from "./topic-conversation.js";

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

// Classify the hook's output before restoring routing. The queue records
// the decision once. Equal-looking stored metadata cannot opt into a retry.
const textOnlyRecaps = new WeakSet<object>();

export function bindTelegramRecapDelivery(
  payload: Readonly<ReplyPayload>,
  {
    expectedApiEndpointId,
    expectedBotUserId,
  }: {
    expectedApiEndpointId: string;
    expectedBotUserId?: number;
  },
) {
  const data = payload.channelData?.telegram;
  const telegram = isRecord(data) ? data : {};
  if (payload.location || telegram.reaction !== undefined) {
    throw new Error(
      "Keep the Telegram fork recap as a message. Check reply hooks for reactions or locations.",
    );
  }
  const bound = {
    ...payload.channelData,
    telegram: { ...telegram, linkPreview: false, expectedApiEndpointId, expectedBotUserId },
  };
  if (payload.channelData === undefined || isTelegramTextOnlyChannelData(payload.channelData)) {
    textOnlyRecaps.add(bound);
  }
  return bound;
}

function isTelegramTextOnlyChannelData(
  channelData: NonNullable<ReplyPayload["channelData"]>,
): boolean {
  if (textOnlyRecaps.has(channelData)) {
    return true;
  }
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

// v2026.12.15 sent a fenced recap without a requester or an endpoint.
// Reply hooks could replace everything. Message hooks could replace only
// the text, leaving the disabled preview as evidence of a possible recap.
function isUnattributedForkRecap(
  payload: ReplyPayload,
  replyHookChanged: boolean,
  messageHookChanged: boolean,
) {
  const data = payload.channelData?.telegram;
  if (isRecord(data) && data.expectedApiEndpointId !== undefined) {
    return false;
  }
  if (replyHookChanged) {
    return true;
  }
  if (!isRecord(data) || data.linkPreview !== false) {
    return false;
  }
  if (messageHookChanged) {
    return true;
  }
  const text = payload.text ?? "";
  const header =
    "Forked from the original thread. Earlier context is copied; new messages stay here.\n\nRecent messages:\n";
  const fence = text.slice(text.lastIndexOf("\n") + 1);
  return /^`{3,}$/u.test(fence) && text.includes(fence + "\n" + header);
}

export const telegramDurableFinalPolicy = {
  isTextOnlyChannelData: isTelegramTextOnlyChannelData,
  admitDeferredDelivery: ({ cfg, to, accountId, phase, threadId, queued }) => {
    if (phase === "live" || queued?.unownedLifecycleNotice) {
      const target = parseTelegramTarget(to);
      const thread = resolveTelegramDeliveryThread(target, parseTelegramThreadId(threadId));
      if (thread.scope !== "none") {
        if (phase === "recovery") {
          return {
            status: "permanent_rejection",
            reason:
              "A queued Telegram restart or update notice has no saved thread owner. Check the result locally before contacting the original chat.",
          };
        }
        const account = accountId ?? resolveDefaultTelegramAccountId(cfg);
        const config = mergeTelegramAccountConfig(cfg, account);
        return {
          status: "allowed",
          ...(target.chatType === "unknown"
            ? {
                resolveNoticeRecipient: async () => {
                  const chatId = normalizeTelegramLookupTarget(target.chatId);
                  const token = chatId && (await prepareTelegramDeliveryToken(cfg, account));
                  // Lifecycle notices have a ten-second update budget. Leave time
                  // for enqueue and send, and never write back an unconfirmed lookup.
                  const resolved =
                    chatId &&
                    token &&
                    (await lookupTelegramChat({
                      token,
                      chatId,
                      apiRoot: config.apiRoot,
                      proxyUrl: config.proxy,
                      network: config.network,
                      signal: AbortSignal.timeout(5_000),
                    }));
                  if (resolved && resolved.status === "missing") {
                    return null;
                  }
                  if (!resolved || resolved.status !== "found") {
                    throw new Error(
                      "Cannot verify the Telegram topic recipient. Check the username or use a numeric chat ID.",
                    );
                  }
                  const id = normalizeTelegramChatId(resolved.id);
                  // A public channel is not its inbox. Only the same supergroup
                  // namespace can receive this address's original topic field.
                  if (
                    !id ||
                    !Number.isSafeInteger(Number(id)) ||
                    Number(id) >= 0 ||
                    resolveTelegramSupergroupThreadScope(resolved) !== thread.scope
                  ) {
                    return null;
                  }
                  return replaceTelegramTargetChatId(to, id);
                },
              }
            : {}),
          prepareDeliveryThreadOwner: async () => {
            const endpoint = telegramApiEndpointId(config.apiRoot);
            if (thread.scope !== "dm") {
              return telegramTopicOwnerId(thread.scope, endpoint) ?? null;
            }
            const owner = telegramTopicOwnerId(
              "dm",
              endpoint,
              resolveTelegramBotUserIdFromToken(await prepareTelegramDeliveryToken(cfg, account)),
            );
            if (!owner) {
              throw new Error(
                "Cannot verify the Telegram bot for this private topic. Restore the account credential and retry.",
              );
            }
            return owner;
          },
        };
      }
    }
    if (
      phase === "recovery" &&
      threadId != null &&
      queued &&
      !queued.deliveryBindingsApplied &&
      !queued.hasRequester &&
      // The released recap producer always declared a group. A scheduled
      // session event on the same fork key can run the same hooks without one.
      queued.conversationType === "group" &&
      /^agent:[^:]+:fork:[^:]+$/u.test(queued.sessionKey ?? "") &&
      // From v2026.11.10, /fork routed a final reply. If a hook left only
      // plain text, it retained the retry flag. SDK sends could omit it.
      queued.plainTextRetry !== false &&
      queued.entries.some(({ payload, replyHookChanged, messageHookChanged }) =>
        isUnattributedForkRecap(payload, replyHookChanged, messageHookChanged),
      )
    ) {
      return {
        status: "permanent_rejection",
        reason:
          "A queued Telegram reply may contain a fork recap with no saved Bot API endpoint. Check the topic and copied session before resending.",
      };
    }
    return { status: "allowed" };
  },
} satisfies ChannelMessageDurableFinalAdapter;
