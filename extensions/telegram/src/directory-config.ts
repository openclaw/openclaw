import { normalizeAccountId } from "openclaw/plugin-sdk/account-core";
import { mapAllowFromEntries } from "openclaw/plugin-sdk/channel-config-helpers";
import type { OpenClawConfig, TelegramAccountConfig } from "openclaw/plugin-sdk/config-contracts";
import { createResolvedDirectoryEntriesLister } from "openclaw/plugin-sdk/directory-config-runtime";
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

function configuredTelegramTargets(config: TelegramAccountConfig, kind: "group" | "direct") {
  const section = (kind === "group" ? config.groups : config.direct) ?? {};
  const chats = kind === "group" ? Object.keys(section) : [];
  const topics: string[] = [];
  for (const [chatId, settings] of Object.entries(section)) {
    const chat = parseStrictInteger(chatId);
    if (
      !chat ||
      String(chat) !== chatId ||
      chat < 0 !== (kind === "group") ||
      settings?.enabled === false
    ) {
      continue;
    }
    if (kind === "direct") {
      chats.push(chatId);
    }
    for (const key of Object.keys(settings?.topics ?? {})) {
      const id = parseStrictPositiveInteger(key);
      if (id === undefined || String(id) !== key) {
        continue;
      }
      if (resolveTelegramScopedGroupConfig(config, chatId, id).topicConfig?.enabled === false) {
        continue;
      }
      topics.push(
        buildTelegramConversationId({
          chatId,
          thread: { id, scope: kind === "group" ? "forum" : "dm" },
        }),
      );
    }
  }
  return [chats, topics];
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
      ...configuredTelegramTargets(config, "direct"),
    ],
    normalizeId: (entry) => entry,
  });

export const listTelegramDirectoryGroupsFromConfig =
  createResolvedDirectoryEntriesLister<TelegramAccountConfig>({
    kind: "group",
    resolveAccount: resolveTelegramDirectoryConfig,
    resolveSources: (config) => configuredTelegramTargets(config, "group"),
    normalizeId: (entry) => entry.trim() || null,
  });
