import { normalizeAccountId } from "openclaw/plugin-sdk/account-core";
import { mapAllowFromEntries } from "openclaw/plugin-sdk/channel-config-helpers";
import type { OpenClawConfig, TelegramAccountConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  createResolvedDirectoryEntriesLister,
  type DirectoryConfigParams,
} from "openclaw/plugin-sdk/directory-config-runtime";
import { parseStrictInteger, parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import { mergeTelegramAccountConfig } from "./account-config.js";
import { resolveDefaultTelegramAccountSelection } from "./account-selection.js";
import { resolveTelegramScopedGroupConfig } from "./group-config-helpers.js";
import { buildTelegramConversationId } from "./topic-conversation.js";

function resolveTelegramDirectoryConfig(
  cfg: OpenClawConfig,
  accountId?: string | null,
): TelegramAccountConfig {
  const resolvedAccountId = accountId?.trim()
    ? normalizeAccountId(accountId)
    : resolveDefaultTelegramAccountSelection(cfg).accountId;
  return mergeTelegramAccountConfig(cfg, resolvedAccountId);
}

function configuredTopicIds(config: TelegramAccountConfig, chatId: string) {
  const settings = (chatId.startsWith("-") ? config.groups : config.direct)?.[chatId];
  if (settings?.enabled === false) {
    return [];
  }
  return Object.keys(settings?.topics ?? {}).flatMap((key) => {
    const id = parseStrictPositiveInteger(key);
    return id !== undefined &&
      String(id) === key &&
      resolveTelegramScopedGroupConfig(config, chatId, id).topicConfig?.enabled !== false
      ? [id]
      : [];
  });
}

function configuredPrivateTargets(config: TelegramAccountConfig) {
  const chats = Object.keys(config.direct ?? {}).filter((key) => {
    const id = parseStrictPositiveInteger(key);
    return id !== undefined && String(id) === key && config.direct?.[key]?.enabled !== false;
  });
  return [
    chats,
    chats.flatMap((chatId) =>
      configuredTopicIds(config, chatId).map((id) =>
        buildTelegramConversationId({ chatId, thread: { id, scope: "dm" } }),
      ),
    ),
  ];
}

function normalizeDirectoryPeer(entry: string) {
  const trimmed = entry
    .trim()
    .replace(/^(telegram|tg):/i, "")
    .trim();
  if (!trimmed || trimmed === "*") {
    return null;
  }
  return /^-?\d+$/.test(trimmed) || trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
}

export const listTelegramDirectoryPeersFromConfig =
  createResolvedDirectoryEntriesLister<TelegramAccountConfig>({
    kind: "user",
    resolveAccount: resolveTelegramDirectoryConfig,
    resolveSources: (config) => [
      mapAllowFromEntries(config.allowFrom).map(normalizeDirectoryPeer),
      Object.keys(config.dms ?? {}).map(normalizeDirectoryPeer),
      ...configuredPrivateTargets(config),
    ],
    normalizeId: (entry) => entry,
  });

export const listTelegramDirectoryGroupsFromConfig =
  createResolvedDirectoryEntriesLister<TelegramAccountConfig>({
    kind: "group",
    resolveAccount: resolveTelegramDirectoryConfig,
    resolveSources: (config) => [Object.keys(config.groups ?? {})],
    normalizeId: (entry) => entry.trim() || null,
  });

export async function listTelegramDirectoryGroupsLive(params: DirectoryConfigParams) {
  // Only an explicit chat query may trigger a lookup. A negative ID alone cannot
  // distinguish a forum from a channel inbox, and the two use different wire fields.
  const query = params.query?.trim().toLowerCase();
  const chatId = query?.match(/^(-[1-9]\d*):/)?.[1];
  if (!query || !chatId || parseStrictInteger(chatId) === undefined) {
    return listTelegramDirectoryGroupsFromConfig(params);
  }
  const config = resolveTelegramDirectoryConfig(params.cfg, params.accountId);
  const ids = configuredTopicIds(config, chatId);
  if (!ids.length) {
    return [];
  }
  const { withTelegramApiContext } = await import("./send-context.js");
  const chat = await withTelegramApiContext(
    { cfg: params.cfg, accountId: params.accountId ?? undefined },
    ({ api }) => api.getChat(chatId),
  );
  if (
    String(chat.id) !== chatId ||
    chat.type !== "supergroup" ||
    (!chat.is_direct_messages && !chat.is_forum)
  ) {
    return [];
  }
  const scope = chat.is_direct_messages ? "direct-messages" : "forum";
  return ids
    .map((id) => buildTelegramConversationId({ chatId, thread: { id, scope } }))
    .filter((id) => id.includes(query))
    .slice(0, params.limit ?? undefined)
    .map((id) => ({ kind: "group" as const, id }));
}
