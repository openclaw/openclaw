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

const THREAD_SUFFIX_REGEX = /^(.*)(?::(?:thread|topic):\d+)$/i;
const SLACK_DECIMAL_THREAD_SUFFIX_REGEX = /^(.*):thread:\d+\.\d+$/i;
const SESSION_HISTORY_PRELUDE = Symbol.for("openclaw.sessionHistoryPrelude");

function stripThreadSuffix(value: string, provider: string): string {
  return (
    value.match(THREAD_SUFFIX_REGEX)?.[1] ??
    (provider === "slack" ? value.match(SLACK_DECIMAL_THREAD_SUFFIX_REGEX)?.[1] : undefined) ??
    value
  );
}

function hasConfiguredIdentityLink(
  identityLinks: Record<string, string[]> | undefined,
  peerId: string,
): boolean {
  const normalized = normalizeLowercaseStringOrEmpty(peerId);
  return (
    Boolean(normalized) &&
    Object.keys(identityLinks ?? {}).some(
      (canonical) => normalizeLowercaseStringOrEmpty(canonical) === normalized,
    )
  );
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
  for (let i = conversationStart; i < messages.length; i++) {
    if (
      messages[i]?.role === "user" &&
      (!options.groupConsecutiveUserTurns || messages[i - 1]?.role !== "user")
    ) {
      userTurnIndexes.push(i);
    }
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

export function getHistoryLimitFromSessionKey(
  sessionKey: string | undefined,
  config: OpenClawConfig | undefined,
  route?: { accountId?: string | null; peerId?: string; chatType?: ChatType },
): number | undefined {
  if (!sessionKey || !config) {
    return undefined;
  }

  const parts = sessionKey.split(":");
  const providerParts = parts.length >= 3 && parts[0] === "agent" ? parts.slice(2) : parts;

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
          stripThreadSuffix(candidate.userId, provider) === logicalPeerId,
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
    (logicalPeerId ??
      (rawUserId &&
      provider === "slack" &&
      !THREAD_SUFFIX_REGEX.test(rawUserId) &&
      hasConfiguredIdentityLink(config.session?.identityLinks, rawUserId)
        ? rawUserId
        : stripThreadSuffix(resolved.userId, provider)));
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
    const useSlackDecimalFallback =
      !logicalPeerId &&
      rawUserId &&
      userId &&
      rawUserId !== userId &&
      !THREAD_SUFFIX_REGEX.test(rawUserId);
    const perDmLimit = userId
      ? resolveChannelEntryMatchWithFallback({
          entries: accountConfig?.dms ?? providerConfig.dms,
          keys: useSlackDecimalFallback ? [rawUserId] : [userId],
          ...(useSlackDecimalFallback ? { parentKeys: [userId] } : {}),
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
