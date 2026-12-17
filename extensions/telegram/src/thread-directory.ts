import type { ChannelDirectoryAdapter } from "openclaw/plugin-sdk/channel-contract";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import {
  configuredTopicIds,
  resolveTelegramDirectoryConfig,
  resolveTelegramThreadParent,
} from "./directory-config.js";
import { resolveTelegramScopedGroupConfig } from "./group-config-helpers.js";
import { telegramThreadParent } from "./targets.js";
import {
  configuredBindingPeersForAccount,
  listBindingsForAccount,
} from "./thread-bindings-state.js";
import {
  buildTelegramConversationId,
  resolveTelegramConversationRef,
  telegramTargetForAccount,
} from "./topic-conversation.js";
import { openTelegramTopicProgress, readDeletedTelegramTopics } from "./topic-discovery-state.js";
import { parseTelegramTopicImport } from "./topic-links.js";
import {
  readTelegramTopicSnapshot,
  resolveTelegramTopicNameCacheScope,
} from "./topic-name-cache.js";

type PrepareListing = NonNullable<ChannelDirectoryAdapter["prepareThreadListing"]>;

const NOTICE_DISPLAY_WINDOW_MS = 60_000;

function noticeKey(accountId: string, chatId: string, operatorId: string) {
  return sha256Hex(`partial.v1\0${accountId}\0${chatId}\0${operatorId}`);
}

export const acknowledgeTelegramThreadNotice: NonNullable<
  ChannelDirectoryAdapter["acknowledgeThreadNotice"]
> = async ({ accountId, parent, operatorId, assertCurrent }) => {
  const key = noticeKey(accountId, telegramThreadParent(parent), operatorId);
  const progress = openTelegramTopicProgress(assertCurrent);
  const pending = await progress.lookup(key);
  if (pending && pending !== true && "displayUntil" in pending) {
    await progress.register(key, true);
  }
};

export const prepareTelegramThreadListing: PrepareListing = async ({
  cfg,
  agentId,
  accountId,
  parent,
  assertCurrent,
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
  const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId });
  const progress = openTelegramTopicProgress(assertCurrent);
  const deleted = inbox
    ? new Set<number>()
    : await readDeletedTelegramTopics(accountId, chatId, cfg);
  const snapshot = inbox ? undefined : await readTelegramTopicSnapshot(chatId, scope);
  const allowed = (id: number) =>
    !deleted.has(id) &&
    resolveTelegramScopedGroupConfig(config, chatId, id).topicConfig?.enabled !== false;
  const address = (id: number) =>
    buildTelegramConversationId({ chatId, thread: { id, scope: kind } });
  function match(target: string, threadId?: string) {
    const conversationId = telegramTargetForAccount(target, accountId);
    const parsed = conversationId ? resolveTelegramConversationRef({ conversationId }) : null;
    if (
      parsed?.chatId !== chatId ||
      (parsed.thread.scope !== "none" && parsed.thread.scope !== kind)
    ) {
      return undefined;
    }
    const embedded = parsed.thread.id;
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
  const includeBoundTopic = (target: string) => {
    const id = match(target);
    if (id) {
      sources.set(id, "binding");
    }
  };
  for (const { peer, allAccounts } of configuredBindingPeersForAccount(cfg, accountId)) {
    if (!allAccounts && (peer.kind === "direct") === direct) {
      includeBoundTopic(peer.id);
    }
  }
  for (const binding of listBindingsForAccount(accountId)) {
    includeBoundTopic(binding.conversationId);
  }
  const legacy: number[] = [];
  for (const [id, topic] of snapshot ?? []) {
    if (topic.observedAt && allowed(id)) {
      sources.set(id, "observed");
    } else if (direct && !topic.observedAt) {
      legacy.push(id);
    }
  }
  let onRegistered: (() => Promise<void>) | undefined;
  if (legacy.length) {
    const store = resolveStorePath(cfg.session?.store, { agentId });
    const key = sha256Hex(`backfill.v1\0${scope}\0${chatId}\0${agentId}\0${store}`);
    if (!(await progress.lookup(key))) {
      const enabled = legacy.filter(allowed);
      for (const id of enabled) {
        sources.set(id, "observed");
      }
      if (enabled.length === legacy.length) {
        onRegistered = () => progress.register(key, true);
      }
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
      if (
        inbox ||
        (direct && (await resolveTelegramThreadParent({ cfg, accountId }, chatId))?.scope !== "dm")
      ) {
        throw new Error("Select a Telegram forum or a private bot chat before importing topics.");
      }
      return entries.map(({ id: value, name }) => {
        const id = parseTelegramTopicImport(value, chatId, group?.username);
        if (!id || !allowed(id)) {
          throw new Error(
            direct
              ? "Choose an enabled numeric topic ID from this private chat. Check for deleted topics."
              : "Choose an enabled topic ID or a Telegram topic link from the selected chat. Check for deleted topics.",
          );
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
        observedAt: topic?.observedAt,
        closed: topic?.closed,
        hidden: topic?.hidden,
      };
    },
    onRegistered,
    async notice({ operatorId }) {
      const key = noticeKey(accountId, chatId, operatorId);
      const { value, comparison } = await progress.observe(key);
      const now = Date.now();
      if (value === true || (value && "displayUntil" in value && value.displayUntil > now)) {
        return undefined;
      }
      const claim = await progress.compareAndApply(key, comparison, {
        operation: "update",
        action: "set",
        value: { displayUntil: now + NOTICE_DISPLAY_WINDOW_MS },
      });
      if (claim.status !== "applied") {
        return undefined;
      }
      const guidance = inbox
        ? "For a missing inbox conversation, check that this bot received a message there."
        : `Send a command in a missing topic or use message thread import with its ${direct ? "numeric ID" : "ID or link"}.`;
      return `OpenClaw can only list known Telegram topics. ${guidance}`;
    },
  };
};
