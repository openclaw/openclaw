import type { ChannelDirectoryAdapter } from "openclaw/plugin-sdk/channel-contract";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import {
  configuredTopicIds,
  resolveTelegramDirectoryConfig,
  resolveTelegramThreadParent,
} from "./directory-config.js";
import { resolveTelegramScopedGroupConfig } from "./group-config-helpers.js";
import { parseTelegramTarget, telegramThreadParent } from "./targets.js";
import { listBindingsForAccount } from "./thread-bindings-state.js";
import { buildTelegramConversationId } from "./topic-conversation.js";
import { openTelegramTopicProgress, readDeletedTelegramTopics } from "./topic-discovery-state.js";
import { parseTelegramTopicImport } from "./topic-links.js";
import {
  readTelegramTopicSnapshot,
  resolveTelegramTopicNameCacheScope,
} from "./topic-name-cache.js";

type PrepareListing = NonNullable<ChannelDirectoryAdapter["prepareThreadListing"]>;

const NOTICE_DISPLAY_WINDOW_MS = 60_000;

export const prepareTelegramThreadListing: PrepareListing = async ({
  cfg,
  agentId,
  accountId,
  parent,
}) => {
  const chatId = telegramThreadParent(parent);
  const direct = !chatId.startsWith("-");
  const config = resolveTelegramDirectoryConfig(cfg, accountId);
  if (resolveTelegramScopedGroupConfig(config, chatId).groupConfig?.enabled === false) {
    throw new Error("This Telegram conversation is disabled for the selected account.");
  }
  const group = direct ? undefined : await resolveTelegramThreadParent({ cfg, accountId }, chatId);
  const kind = direct ? "dm" : group?.scope;
  if (!kind) {
    throw new Error("Select a Telegram forum or a private chat with topics.");
  }
  const inbox = kind === "direct-messages";
  const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId, direct });
  const progress = openTelegramTopicProgress();
  const deleted = inbox
    ? new Set<number>()
    : await readDeletedTelegramTopics(accountId, chatId, cfg);
  const scopeKey = `${accountId}\0${chatId}\0${kind}`;
  const backfillKey = sha256Hex(`backfill.v1\0${scopeKey}\0${agentId}`);
  const backfilled = await progress.lookup(backfillKey);
  const snapshot = inbox ? undefined : await readTelegramTopicSnapshot(chatId, scope);
  const allowed = (id: number) =>
    !deleted.has(id) &&
    resolveTelegramScopedGroupConfig(config, chatId, id).topicConfig?.enabled !== false;
  const address = (id: number) =>
    buildTelegramConversationId({ chatId, thread: { id, scope: kind } });
  function match(target: string, threadId?: string) {
    const parsed = parseTelegramTarget(target);
    if (
      parsed.chatId !== chatId ||
      (inbox ? parsed.messageThreadId : parsed.directMessagesTopicId) !== undefined
    ) {
      return undefined;
    }
    const embedded = inbox ? parsed.directMessagesTopicId : parsed.messageThreadId;
    const separate = threadId ? parseStrictPositiveInteger(threadId) : undefined;
    if (threadId && (!separate || (embedded != null && embedded !== separate))) {
      return undefined;
    }
    const id = embedded ?? separate;
    return id && allowed(id) ? id : undefined;
  }
  const sources = new Map<number, "binding" | "observed" | "configured">();
  for (const id of configuredTopicIds(config, chatId)) {
    if (allowed(id)) {
      sources.set(id, "configured");
    }
  }
  for (const binding of listBindingsForAccount(accountId)) {
    const id = match(binding.conversationId);
    if (id) {
      sources.set(id, "binding");
    }
  }
  for (const [id, topic] of snapshot ?? []) {
    if (allowed(id) && (topic.observedBy?.[accountId] || (direct && !backfilled))) {
      sources.set(id, "observed");
    }
  }
  return {
    parent: chatId,
    entries: [...sources.keys()].map((id) => ({
      kind: direct ? "user" : "group",
      id: address(id),
      name: snapshot?.get(id)?.name,
    })),
    async resolveImport(entries) {
      if (inbox || (direct && (await resolveTelegramThreadParent({cfg,accountId}, chatId))?.scope !== "dm")) {
        throw new Error("Select a Telegram forum or a private bot chat before importing topics.");
      }
      return entries.map(({id: value, name}) => {
        const id = parseTelegramTopicImport(value, chatId, group?.username);
        if (!id || !allowed(id)) {
          throw new Error("Choose an enabled topic ID or a Telegram topic link from the selected chat. Check for deleted topics.");
        }
        return { kind: direct ? "user" : "group", id: address(id), name };
      });
    },
    resolve({ target, threadId }) {
      const id = match(target, threadId);
      if (!id) {
        return undefined;
      }
      const topic = snapshot?.get(id);
      return {
        target: address(id),
        threadId: String(id),
        name: topic?.name,
        source: sources.get(id),
        observedAt: topic?.observedBy?.[accountId],
        closed: topic?.closed,
        hidden: topic?.hidden,
      };
    },
    ...(!backfilled
      ? {
          onRegistered: async (assertCurrent: () => void) => {
            await progress.register(backfillKey, true, { assertCurrent });
          },
        }
      : {}),
    async notice({ operatorId, acknowledge, assertCurrent }) {
      const key = sha256Hex(`partial.v1\0${scopeKey}\0${operatorId}`);
      if (acknowledge) {
        await progress.register(key, true, { assertCurrent });
        return undefined;
      }
      const store = openTelegramTopicProgress(assertCurrent);
      const { value, comparison } = await store.observe(key);
      const now = Date.now();
      if (value === true || (value && value.displayUntil > now)) {
        return undefined;
      }
      const claim = await store.compareAndApply(key, comparison, {
        operation: "update",
        action: "set",
        value: { displayUntil: now + NOTICE_DISPLAY_WINDOW_MS },
      });
      return claim.status === "applied"
        ? "OpenClaw can only list known Telegram topics. Send a command in a missing topic or use message thread import with its ID or link."
        : undefined;
    },
  };
};
