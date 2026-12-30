import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  normalizeUniqueStringEntries,
  normalizeUniqueTrimmedStringList,
  uniqueStrings,
} from "@openclaw/normalization-core/string-normalization";
import type {
  MessageReceipt,
  MessageReceiptPart,
  MessageReceiptPartKind,
  MessageReceiptSourceResult,
} from "./types.js";

const receiptDestinationKey = Symbol.for("openclaw.messageReceipt.destination");

export function annotateMessageReceiptPartDestination(
  part: MessageReceiptPart,
  destination: string | undefined,
): void {
  const normalized = normalizeOptionalString(destination);
  if (!normalized) {
    return;
  }
  Object.assign(part, { [receiptDestinationKey]: normalized });
}

export function readMessageReceiptPartDestination(part?: MessageReceiptPart): string | undefined {
  if (!part || !(receiptDestinationKey in part)) {
    return undefined;
  }
  const value = part[receiptDestinationKey];
  return typeof value === "string" ? normalizeOptionalString(value) : undefined;
}

type MessageReceiptInputResult = MessageReceiptSourceResult & {
  receipt?: MessageReceipt;
};

export function listMessageReceiptSourceTargets(value: unknown): string[] {
  const targets = new Set<string>();
  const seen = new Set<object>();
  const pending = [value];
  for (const entry of pending) {
    if (!entry || typeof entry !== "object" || seen.has(entry)) {
      continue;
    }
    seen.add(entry);
    if (Array.isArray(entry)) {
      pending.push(...entry);
      continue;
    }
    const record = asOptionalRecord(entry);
    if (!record || record.outcome === "not_sent") {
      continue;
    }
    const target = asOptionalRecord(record.target);
    const ids = [
      target?.id,
      record.chatId,
      record.channelId,
      record.roomId,
      record.conversationId,
      record.toJid,
    ];
    for (const id of ids) {
      const normalized = normalizeOptionalString(id);
      if (normalized) {
        targets.add(normalized);
      }
    }
    pending.push(record.receipt, record.raw, record.parts, record.sourceResults);
  }
  return [...targets];
}

export function resolveReceiptSourceId(result: MessageReceiptInputResult): string | undefined {
  if (result.outcome === "not_sent") {
    return undefined;
  }
  return (
    normalizeOptionalString(result.messageId) ??
    (result.receipt ? resolveMessageReceiptPrimaryId(result.receipt) : undefined) ??
    normalizeOptionalString(result.pollId)
  );
}

export function createMessageReceiptFromOutboundResults(params: {
  results: readonly MessageReceiptInputResult[];
  kind?: MessageReceiptPartKind;
  threadId?: string;
  replyToId?: string;
  sentAt?: number;
}): MessageReceipt {
  const sentResults = params.results.filter((result) => result.outcome !== "not_sent");
  const requestedThreadId = normalizeOptionalString(params.threadId);
  const providerThreadIds = uniqueStrings(
    sentResults.flatMap(({ receipt }) =>
      receipt?.parts.length
        ? receipt.parts.flatMap(
            (part) =>
              normalizeOptionalString(part.threadId) ??
              normalizeOptionalString(receipt.threadId) ??
              [],
          )
        : (normalizeOptionalString(receipt?.threadId) ?? []),
    ),
  );
  const aggregateThreadId =
    providerThreadIds.length > 1 ? undefined : (providerThreadIds[0] ?? requestedThreadId);
  const parts = sentResults.flatMap((result, resultIndex) => {
    const receipt = result.receipt;
    const threadId = normalizeOptionalString(receipt?.threadId) ?? requestedThreadId;
    if (receipt?.parts.length) {
      const hasPartReplyMetadata = receipt.parts.some((part) => part.replyToId);
      return receipt.parts.map((part, partIndex) => ({
        ...part,
        index: part.index ?? partIndex,
        ...(normalizeOptionalString(part.threadId) || !threadId ? {} : { threadId }),
        ...(part.nativeReplyAbsent || part.replyToId || !params.replyToId || hasPartReplyMetadata
          ? {}
          : { replyToId: params.replyToId }),
      }));
    }
    const sourceId = receipt ? undefined : resolveReceiptSourceId(result);
    const ids = receipt ? receipt.platformMessageIds : sourceId ? [sourceId] : [];
    return ids.map((platformMessageId, partIndex) =>
      Object.assign(
        {
          platformMessageId,
          kind: params.kind ?? "unknown",
          index: receipt ? partIndex : resultIndex,
        },
        threadId ? { threadId } : {},
        params.replyToId ? { replyToId: params.replyToId } : {},
        receipt ? {} : { raw: result },
      ),
    );
  });
  const platformMessageIds = normalizeUniqueTrimmedStringList(
    sentResults.flatMap((result) =>
      result.receipt
        ? [
            result.receipt.primaryPlatformMessageId,
            ...result.receipt.platformMessageIds,
            ...result.receipt.parts.map((part) => part.platformMessageId),
          ]
        : [resolveReceiptSourceId(result)],
    ),
  );
  const firstNestedReceipt = sentResults.find((result) => result.receipt)?.receipt;
  return {
    ...(platformMessageIds[0] ? { primaryPlatformMessageId: platformMessageIds[0] } : {}),
    platformMessageIds,
    parts,
    ...(aggregateThreadId ? { threadId: aggregateThreadId } : {}),
    ...((params.replyToId ?? firstNestedReceipt?.replyToId)
      ? { replyToId: params.replyToId ?? firstNestedReceipt?.replyToId }
      : {}),
    sentAt: params.sentAt ?? firstNestedReceipt?.sentAt ?? Date.now(),
    raw: params.results,
    sourceResults: params.results.flatMap((result) =>
      result.outcome !== "not_sent" && result.receipt?.sourceResults?.length
        ? result.receipt.sourceResults.map((source) => ({
            ...(source.channel !== undefined ? { channel: source.channel } : {}),
            ...(source.outcome === "not_sent" ? { outcome: "not_sent" as const } : {}),
            messageId: source.messageId ?? "",
          }))
        : [
            {
              ...(result.channel ? { channel: result.channel } : {}),
              ...(result.outcome === "not_sent" ? { outcome: "not_sent" as const } : {}),
              messageId: resolveReceiptSourceId(result) ?? "",
            },
          ],
    ),
  };
}

export function listMessageReceiptPlatformIds(receipt: MessageReceipt): string[] {
  return normalizeUniqueStringEntries(receipt.platformMessageIds);
}

export function resolveMessageReceiptPrimaryId(receipt: MessageReceipt): string | undefined {
  return (
    normalizeOptionalString(receipt.primaryPlatformMessageId) ??
    listMessageReceiptPlatformIds(receipt)[0] ??
    receipt.parts.map((part) => normalizeOptionalString(part.platformMessageId)).find(Boolean)
  );
}

export function resolveMessageReceiptThreadId(
  receipt: MessageReceipt,
  requestedThreadId?: string,
): string | undefined {
  const partThreadIds = uniqueStrings(
    receipt.parts.flatMap((part) => normalizeOptionalString(part.threadId) ?? []),
  );
  if (partThreadIds.length > 1) {
    return undefined;
  }
  return (
    partThreadIds[0] ??
    normalizeOptionalString(receipt.threadId) ??
    normalizeOptionalString(requestedThreadId)
  );
}
