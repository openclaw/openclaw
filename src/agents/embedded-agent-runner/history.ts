import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
} from "@openclaw/normalization-core/string-coerce";
import { resolveChannelEntryMatchWithFallback } from "../../channels/channel-config.js";
import { normalizeChatType, type ChatType } from "../../channels/chat-type.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { normalizeAccountId } from "../../routing/account-id.js";
import { resolveChannelAccountEntry } from "../../routing/account-lookup.js";
import { resolveLinkedDirectPeerId } from "../../routing/session-key.js";
import { isSchedulerNoticeContextMessage } from "../../shared/transcript-model-context.js";

const THREAD_SUFFIX_REGEX = /^(.*)(?::(?:thread|topic):\d+(\.\d+)?)$/i;
const SESSION_HISTORY_PRELUDE = Symbol.for("openclaw.sessionHistoryPrelude");

function stripThreadSuffix(
  value: string,
  identityLinks: Record<string, string[]> | undefined,
): string {
  const match = value.match(THREAD_SUFFIX_REGEX);
  if (
    match?.[2] &&
    Object.keys(identityLinks ?? {}).some(
      (canonical) =>
        normalizeLowercaseStringOrEmpty(canonical) === normalizeLowercaseStringOrEmpty(value),
    )
  ) {
    return value;
  }
  return match?.[1] ?? value;
}

export function limitHistoryTurns<T extends { role?: string }>(
  messages: T[],
  limit: number | undefined,
  options: { groupConsecutiveUserTurns?: boolean } = {},
): T[] {
  if (!limit || limit <= 0 || messages.length === 0) {
    return messages;
  }

  const conversationStart = messages.findIndex(
    (message) =>
      !(message as T & { [SESSION_HISTORY_PRELUDE]?: true })?.[SESSION_HISTORY_PRELUDE] &&
      (message?.role === "user" || message?.role === "assistant"),
  );
  if (conversationStart < 0) {
    return messages;
  }
  const userTurnIndexes: number[] = [];
  const admissionKeys = new Set<unknown>();
  let previousRole = messages[conversationStart - 1]?.role;
  let noticeStart: number | undefined;
  for (let i = conversationStart; i < messages.length; i++) {
    const message = asOptionalRecord(messages[i]);
    const key = message?.idempotencyKey;
    // A late-resolved attachment is its own user row keyed `<admission>:late-media`. It
    // continues that admission and never starts a turn; a row replay merged it into still does.
    if (
      asOptionalRecord(message?.["__openclaw"])?.lateMedia === true &&
      typeof key === "string" &&
      key.endsWith(":late-media") &&
      admissionKeys.has(key.slice(0, -":late-media".length))
    ) {
      continue;
    }
    admissionKeys.add(key);
    // Quoted scheduler context belongs to the user turn that follows it.
    if (isSchedulerNoticeContextMessage(message)) {
      noticeStart ??= i;
      continue;
    }
    if (
      messages[i]?.role === "user" &&
      (!options.groupConsecutiveUserTurns || previousRole !== "user")
    ) {
      userTurnIndexes.push(noticeStart ?? i);
    }
    noticeStart = undefined;
    previousRole = messages[i]?.role;
  }

  const targetUserTurns = Math.floor(limit);
  const maxUserTurns = Math.ceil(targetUserTurns * 1.5);
  const userCount = userTurnIndexes.length;
  if (userCount <= maxUserTurns) {
    return messages;
  }
  const evictionBatchSize = maxUserTurns - targetUserTurns + 1;
  const userTurnsToKeep = targetUserTurns + ((userCount - targetUserTurns) % evictionBatchSize);

  const firstKeptIndex = userTurnIndexes.at(-userTurnsToKeep) ?? messages.length;
  return [...messages.slice(0, conversationStart), ...messages.slice(firstKeptIndex)];
}

type HistoryLimitChannelConfig = {
  historyLimit?: number;
  dmHistoryLimit?: number;
  dms?: Record<string, { historyLimit?: number }>;
  accounts?: Record<string, HistoryLimitChannelConfig | undefined>;
};

function historyLimitKeyParts(sessionKey: string): string[] {
  const parts = sessionKey.split(":");
  return parts.length >= 3 && parts[0] === "agent" ? parts.slice(2) : parts;
}

export function isHistoryLimitSessionKey(sessionKey: string): boolean {
  return historyLimitKeyParts(sessionKey)
    .slice(1, 3)
    .some((part) => normalizeChatType(part) !== undefined);
}

export function getHistoryLimitFromSessionKey(
  sessionKey: string | undefined,
  config: OpenClawConfig | undefined,
  route?: { accountId?: string | null; peerId?: string; chatType?: ChatType },
): number | undefined {
  if (!sessionKey || !config) {
    return undefined;
  }

  const providerParts = historyLimitKeyParts(sessionKey);
  const provider = normalizeProviderId(providerParts[0] ?? "");
  if (!provider) {
    return undefined;
  }

  const candidates = [0, 1].flatMap((accountSegments) => {
    const kind = normalizeChatType(providerParts[1 + accountSegments]);
    const accountId = accountSegments ? providerParts[1] : undefined;
    if (
      !kind ||
      (route?.chatType && kind !== route.chatType) ||
      (accountSegments && kind !== "direct")
    ) {
      return [];
    }
    return [
      {
        kind,
        accountId,
        userId: providerParts.slice(2 + accountSegments).join(":"),
      },
    ];
  });
  const rawPeerId = route?.peerId?.trim();
  const logicalPeerId = rawPeerId
    ? normalizeOptionalLowercaseString(
        resolveLinkedDirectPeerId({
          identityLinks: config.session?.identityLinks,
          channel: provider,
          peerId: rawPeerId,
        }) ?? rawPeerId,
      )
    : undefined;
  const matching = logicalPeerId
    ? candidates.filter(
        (candidate) =>
          candidate.kind !== "direct" ||
          candidate.userId === logicalPeerId ||
          stripThreadSuffix(candidate.userId, config.session?.identityLinks) === logicalPeerId,
      )
    : candidates;
  const resolved = matching.length === 1 ? matching[0] : undefined;
  const kind =
    resolved?.kind ??
    (candidates.every((candidate) => candidate.kind === candidates[0]?.kind)
      ? candidates[0]?.kind
      : undefined);
  const rawUserId = resolved?.userId;
  const userId =
    resolved &&
    (logicalPeerId ?? stripThreadSuffix(resolved.userId, config.session?.identityLinks));
  const routedAccountId =
    route?.accountId ?? (candidates.length === 1 ? candidates[0]?.accountId : resolved?.accountId);

  const providerConfig = asOptionalRecord(
    Object.entries(config.channels ?? {}).find(
      ([channel]) => normalizeProviderId(channel) === provider,
    )?.[1],
  ) as HistoryLimitChannelConfig | undefined;
  if (!providerConfig) {
    return undefined;
  }

  const trimmedAccountId = routedAccountId?.trim();
  const accountConfig = trimmedAccountId
    ? resolveChannelAccountEntry(
        providerConfig.accounts,
        normalizeAccountId(trimmedAccountId),
        provider,
        normalizeAccountId,
      )
    : undefined;

  if (kind === "direct") {
    const decimalFallback =
      !logicalPeerId &&
      rawUserId &&
      rawUserId !== userId &&
      THREAD_SUFFIX_REGEX.exec(rawUserId)?.[2];
    const perDmLimit = userId
      ? resolveChannelEntryMatchWithFallback({
          entries: accountConfig?.dms ?? providerConfig.dms,
          keys: decimalFallback ? [rawUserId] : [userId],
          ...(decimalFallback ? { parentKeys: [userId] } : {}),
          normalizeKey: normalizeLowercaseStringOrEmpty,
        }).entry?.historyLimit
      : undefined;
    return perDmLimit !== undefined
      ? perDmLimit
      : (accountConfig?.dmHistoryLimit ?? providerConfig.dmHistoryLimit);
  }

  return kind === "channel" || kind === "group"
    ? (accountConfig?.historyLimit ?? providerConfig.historyLimit)
    : undefined;
}
