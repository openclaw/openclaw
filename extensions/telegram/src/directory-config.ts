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
import { telegramApiEndpointId, telegramTopicOwnerId } from "./api-root.js";
import { resolveTelegramBotHasTopicsEnabled } from "./bot-info.js";
import { resolveTelegramScopedGroupConfig } from "./group-config-helpers.js";
import { getOptionalTelegramRuntime } from "./runtime.js";
import { buildTelegramConversationId } from "./topic-conversation.js";

export function resolveTelegramDirectoryConfig(
  cfg: OpenClawConfig,
  accountId?: string | null,
): TelegramAccountConfig {
  const resolvedAccountId = accountId?.trim()
    ? normalizeAccountId(accountId)
    : resolveDefaultTelegramAccountSelection(cfg).accountId;
  return mergeTelegramAccountConfig(cfg, resolvedAccountId);
}

export function configuredTopicIds(config: TelegramAccountConfig, chatId: string) {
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

async function visibleTopics(params: DirectoryConfigParams, chatId: string, ids: number[]) {
  if (!ids.length || !getOptionalTelegramRuntime()) {
    return { ids, botUserId: undefined };
  }
  const { readDeletedTelegramTopics } = await import("./topic-discovery-state.js");
  const accountId = params.accountId?.trim()
    ? normalizeAccountId(params.accountId)
    : resolveDefaultTelegramAccountSelection(params.cfg).accountId;
  const { deleted, unverified, botUserId } = await readDeletedTelegramTopics(
    accountId,
    chatId,
    params.cfg,
    ids,
  );
  return { ids: ids.filter((id) => !deleted.has(id) && !unverified.has(id)), botUserId };
}

function topicQuery(params: DirectoryConfigParams) {
  const chatId = params.query?.trim().match(/^topics:(-?[1-9]\d*)$/i)?.[1];
  return chatId && parseStrictInteger(chatId) !== undefined ? chatId : undefined;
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

const listPeers = createResolvedDirectoryEntriesLister<TelegramAccountConfig>({
  kind: "user",
  resolveAccount: resolveTelegramDirectoryConfig,
  resolveSources: (config) => [
    mapAllowFromEntries(config.allowFrom).map(normalizeDirectoryPeer),
    Object.keys(config.dms ?? {}).map(normalizeDirectoryPeer),
    Object.keys(config.direct ?? {}).filter((key) => {
      const id = parseStrictPositiveInteger(key);
      return id !== undefined && String(id) === key && config.direct?.[key]?.enabled !== false;
    }),
  ],
  normalizeId: (entry) => entry,
});

export async function listTelegramDirectoryPeersFromConfig(params: DirectoryConfigParams) {
  const chatId = topicQuery(params);
  if (!chatId || chatId.startsWith("-")) {
    return listPeers(params);
  }
  const config = resolveTelegramDirectoryConfig(params.cfg, params.accountId);
  const visible = await visibleTopics(params, chatId, configuredTopicIds(config, chatId));
  const threadOwnerId = telegramTopicOwnerId(
    "dm",
    telegramApiEndpointId(config.apiRoot),
    visible.botUserId,
  );
  return visible.ids.slice(0, params.limit ?? undefined).map((id) => ({
    kind: "user" as const,
    threadOwnerId,
    id: buildTelegramConversationId({ chatId, thread: { id, scope: "dm" } }),
  }));
}

export const listTelegramDirectoryGroupsFromConfig =
  createResolvedDirectoryEntriesLister<TelegramAccountConfig>({
    kind: "group",
    resolveAccount: resolveTelegramDirectoryConfig,
    resolveSources: (config) => [Object.keys(config.groups ?? {})],
    normalizeId: (entry) => entry.trim() || null,
  });

export async function listTelegramDirectoryGroupsLive(params: DirectoryConfigParams) {
  const chatId = topicQuery(params);
  if (!chatId?.startsWith("-")) {
    return listTelegramDirectoryGroupsFromConfig(params);
  }
  const config = resolveTelegramDirectoryConfig(params.cfg, params.accountId);
  const ids = configuredTopicIds(config, chatId);
  if (!ids.length) {
    return [];
  }
  const scope = (await resolveTelegramThreadParent(params, chatId))?.scope;
  if (!scope) {
    return [];
  }
  const threadOwnerId = telegramTopicOwnerId(scope, telegramApiEndpointId(config.apiRoot));
  return (scope === "forum" ? (await visibleTopics(params, chatId, ids)).ids : ids)
    .map((id) => buildTelegramConversationId({ chatId, thread: { id, scope } }))
    .slice(0, params.limit ?? undefined)
    .map((id) => ({ kind: "group" as const, id, threadOwnerId }));
}

export async function resolveTelegramThreadParent(
  params: Pick<DirectoryConfigParams, "cfg" | "accountId"> & {
    expectedBotUserId?: number;
    expectedApiEndpointId?: string;
  },
  chatId: string,
  ownerAgentId?: string,
) {
  const [{ withTelegramApiContext }, { runTelegramDirectoryRead }] = await Promise.all([
    import("./send-context.js"),
    import("./account-throttler.js"),
  ]);
  return withTelegramApiContext(
    {
      cfg: params.cfg,
      accountId: params.accountId ?? undefined,
      expectedBotUserId: params.expectedBotUserId,
      expectedApiEndpointId: params.expectedApiEndpointId,
    },
    async ({ api, botUserId }) => {
      const chat = await runTelegramDirectoryRead(() => api.getChat(chatId));
      if (String(chat.id) !== chatId) {
        return undefined;
      }
      if (chat.type === "private" && !chatId.startsWith("-")) {
        const me = await runTelegramDirectoryRead(() => api.getMe());
        return me.id === botUserId && resolveTelegramBotHasTopicsEnabled(me)
          ? { scope: "dm" as const, username: undefined }
          : undefined;
      }
      if (
        !chatId.startsWith("-") ||
        chat.type !== "supergroup" ||
        (!chat.is_direct_messages && !chat.is_forum)
      ) {
        return undefined;
      }
      return {
        scope: chat.is_direct_messages ? ("direct-messages" as const) : ("forum" as const),
        username: chat.username,
      };
    },
    ownerAgentId,
  );
}
