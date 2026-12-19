import type { ChannelDirectoryAdapter } from "openclaw/plugin-sdk/channel-contract";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTelegramAccountOwnerAgentId } from "./account-owner.js";
import { telegramPrivateTopicOwnerId } from "./api-root.js";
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
  resolveTelegramStoredConversation,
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

function resolveEnabledThreadParent(params: Omit<Parameters<PrepareListing>[0], "agentId">) {
  const { cfg, accountId, parent, inputError } = params;
  const chatId = telegramThreadParent(parent, inputError);
  const config = resolveTelegramDirectoryConfig(cfg, accountId);
  if (resolveTelegramScopedGroupConfig(config, chatId).groupConfig?.enabled === false) {
    throw inputError(
      "This Telegram chat is disabled for the selected account. Check the account or choose an enabled chat.",
    );
  }
  return { chatId, config };
}

export const acknowledgeTelegramThreadNotice: NonNullable<
  ChannelDirectoryAdapter["acknowledgeThreadNotice"]
> = async (params) => {
  // A chat can be disabled between displaying the notice and acknowledging it.
  const { chatId } = resolveEnabledThreadParent(params);
  const { accountId, operatorId, assertCurrent } = params;
  const key = noticeKey(accountId, chatId, operatorId);
  const progress = openTelegramTopicProgress(assertCurrent);
  const pending = await progress.lookup(key);
  if (pending && pending !== true && "displayUntil" in pending) {
    await progress.register(key, true);
  }
};

export const prepareTelegramThreadListing: PrepareListing = async (params) => {
  const { chatId, config } = resolveEnabledThreadParent(params);
  const { cfg, agentId, accountId, assertCurrent, inputError } = params;
  const direct = !chatId.startsWith("-");
  const ownerAgentId = resolveTelegramAccountOwnerAgentId({
    cfg,
    accountId,
    defaultAgentId: agentId,
  });
  const group = direct
    ? undefined
    : await resolveTelegramThreadParent({ cfg, accountId }, chatId, ownerAgentId);
  const kind = direct ? "dm" : group?.scope;
  if (!kind) {
    throw inputError("Select a Telegram forum or a private chat with topics.");
  }
  const inbox = kind === "direct-messages";
  const { deleted, unverified, botUserId } = inbox
    ? { deleted: new Set<number>(), unverified: new Set<number>(), botUserId: undefined }
    : await readDeletedTelegramTopics(accountId, chatId, cfg);
  const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId, ownerAgentId, botUserId });
  // Opening captures runtime and request authority for callbacks after this call.
  // Storage reads start at lookup or observe, where optional failures are handled.
  const progress = openTelegramTopicProgress(assertCurrent);
  const snapshot = await readTelegramTopicSnapshot(chatId, scope, kind);
  const allowed = (id: number) =>
    !deleted.has(id) &&
    !unverified.has(id) &&
    resolveTelegramScopedGroupConfig(config, chatId, id).topicConfig?.enabled !== false;
  const address = (id: number) =>
    buildTelegramConversationId({ chatId, thread: { id, scope: kind } });
  const sources = new Map<number, "binding" | "observed" | "configured">();
  function match(target: string, threadId?: string, peerId?: string) {
    const stored = resolveTelegramStoredConversation(
      { target, threadId, peerId },
      accountId,
      direct,
    );
    if (
      stored?.chatId !== chatId ||
      stored.threadSpec.scope !== kind ||
      (direct && !stored.isDmTopic)
    ) {
      return undefined;
    }
    const id = stored.threadSpec.id;
    if (!id || (threadId && id !== parseStrictPositiveInteger(threadId))) {
      return undefined;
    }
    return allowed(id) ? id : undefined;
  }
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
  for (const binding of listBindingsForAccount(accountId, cfg, scope)) {
    includeBoundTopic(binding.conversationId);
  }
  const legacy: number[] = [];
  for (const [id, topic] of snapshot) {
    if (topic.observedAt && allowed(id)) {
      sources.set(id, "observed");
    } else if (direct && !topic.observedAt && !deleted.has(id)) {
      legacy.push(id);
    }
  }
  const threadOwnerId = direct
    ? telegramPrivateTopicOwnerId(scope.botUserId, scope.topicEndpoint)
    : undefined;
  const entryIds = [...sources.keys()];
  let onRegistered: (() => Promise<void>) | undefined;
  if (legacy.length && threadOwnerId) {
    const store = resolveStorePath(cfg.session?.store, { agentId });
    // The Gateway registers private addresses under their bot and endpoint. A prior
    // owner's checkpoint cannot cover them, nor can it cover a newly cached address.
    const key = sha256Hex(
      JSON.stringify(["backfill", scope.accountScope, chatId, agentId, store, threadOwnerId]),
    );
    const registeredTopics = sha256Hex(legacy.toSorted((a, b) => a - b).join(","));
    const registered: unknown = await progress.lookup(key).catch(() => {
      assertCurrent();
      logVerbose("telegram: could not read topic backfill progress, rechecking known topics");
      return false;
    });
    if (!isRecord(registered) || registered.registeredTopics !== registeredTopics) {
      const enabled = legacy.filter(allowed);
      for (const id of enabled) {
        if (!sources.has(id)) {
          entryIds.push(id);
        }
      }
      // Retry unresolved legacy entries after local receipt repair.
      if (enabled.length === legacy.length && !unverified.size) {
        onRegistered = () => progress.register(key, { registeredTopics });
      }
    }
  }
  return {
    parent: chatId,
    ...(threadOwnerId ? { threadOwnerId } : {}),
    entries: entryIds.map((id) => ({
      kind: direct ? "user" : "group",
      id: address(id),
      name: snapshot.get(id)?.name,
    })),
    async resolveImport(entries) {
      if (
        inbox ||
        (direct &&
          (!scope.botUserId ||
            (
              await resolveTelegramThreadParent(
                {
                  cfg,
                  accountId,
                  expectedBotUserId: scope.botUserId,
                  expectedApiEndpointId: scope.topicEndpoint,
                },
                chatId,
                ownerAgentId,
              )
            )?.scope !== "dm"))
      ) {
        throw inputError(
          "Select a Telegram forum or a private chat with topics enabled for this bot.",
        );
      }
      return entries.map(({ id: value, name }) => {
        const id = parseTelegramTopicImport(value, chatId, group?.username);
        if (!id || !allowed(id)) {
          throw inputError(
            direct
              ? "Choose an enabled numeric topic ID from this private chat. Check for deleted topics."
              : "Choose an enabled topic ID or a Telegram topic link from the selected chat. Check for deleted topics.",
          );
        }
        return { kind: direct ? "user" : "group", id: address(id), name };
      });
    },
    resolve({ target, threadId, peerId }) {
      const id = match(target, threadId, peerId);
      if (!id) {
        return undefined;
      }
      const topic = snapshot.get(id);
      return {
        target: address(id),
        threadId: String(id),
        name: topic?.name,
        source: sources.get(id) ?? (direct && topic ? "imported" : undefined),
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
