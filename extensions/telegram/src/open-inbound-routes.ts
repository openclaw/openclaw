import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import { normalizeAccountId } from "openclaw/plugin-sdk/routing";
import { mergeTelegramAccountConfig, resolveTelegramAccountConfig } from "./account-config.js";
import { listTelegramAccountIds } from "./account-selection.js";
import { resolveTelegramEffectiveDmPolicy } from "./bot-access.js";
import {
  applyTelegramTargetSession,
  prepareTelegramConversationRoute,
} from "./conversation-route.js";
import { resolveTelegramEffectiveGroupPolicy } from "./group-access.js";
import { resolveTelegramScopedGroupConfig } from "./group-config-helpers.js";
import { parseTelegramTopicConversation } from "./topic-conversation.js";

/** Configured posture only: no credentials, pairing store, or runtime binding reads. */
export function listTelegramOpenInboundRoutes(cfg: OpenClawConfig) {
  const routes: Array<{ agentId: string; sessionKey: string; policyPath: string }> = [];
  if (cfg.channels?.telegram?.enabled === false) {
    return routes;
  }
  for (const accountId of listTelegramAccountIds(cfg)) {
    const account = mergeTelegramAccountConfig(cfg, accountId);
    if (account.enabled === false) {
      continue;
    }
    const accountOverride = resolveTelegramAccountConfig(cfg, accountId);
    const accountPath = `channels.telegram.accounts.${accountId}`;
    const scalarPath = (key: "dmPolicy" | "groupPolicy") =>
      `${accountOverride?.[key] == null ? "channels.telegram" : accountPath}.${key}`;
    const conversations = new Map<string, Set<number>>();
    const addConversation = (chatId: string, topicId?: number) => {
      if (chatId === "*") {
        return;
      }
      const topics = conversations.get(chatId) ?? new Set<number>();
      if (topicId != null) {
        topics.add(topicId);
      }
      conversations.set(chatId, topics);
    };
    for (const chatId of [
      ...Object.keys(account.groups ?? {}),
      ...Object.keys(account.direct ?? {}),
    ]) {
      addConversation(chatId);
    }
    for (const binding of cfg.bindings ?? []) {
      if (
        binding.match.channel !== "telegram" ||
        (binding.match.accountId &&
          binding.match.accountId !== "*" &&
          normalizeAccountId(binding.match.accountId) !== accountId)
      ) {
        continue;
      }
      const id = binding.match.peer?.id;
      if (id) {
        const topic = parseTelegramTopicConversation({ conversationId: id });
        addConversation(topic?.chatId ?? id, topic?.thread.id);
      }
    }
    // Witnesses for the otherwise-unbound DM/group scopes. They cannot collide
    // with an authored conversation, and retain Telegram's numeric chat kinds.
    for (const initial of [999999999, -100999999999]) {
      let id = initial;
      while (conversations.has(String(id))) {
        id += Math.sign(initial);
      }
      addConversation(String(id));
    }
    for (const [chatId, topics] of conversations) {
      const isGroup = chatId.startsWith("-");
      const scopes = isGroup ? account.groups : account.direct;
      const scopeKey = Object.hasOwn(scopes ?? {}, chatId) ? chatId : "*";
      const { groupConfig } = resolveTelegramScopedGroupConfig(account, chatId);
      // A configured group map is also Telegram's chat allowlist.
      if (isGroup && Object.keys(account.groups ?? {}).length > 0 && !groupConfig) {
        continue;
      }
      const configTopics = groupConfig?.topics;
      for (const topicId of Object.keys(configTopics ?? {})) {
        if (topicId !== "*") {
          topics.add(Number(topicId));
        }
      }
      if (configTopics?.["*"]) {
        let unmatchedTopic = 1;
        while (topics.has(unmatchedTopic)) {
          unmatchedTopic++;
        }
        topics.add(unmatchedTopic);
      }
      const scopeMap = isGroup ? "groups" : "direct";
      const scopePath = `${accountOverride?.[scopeMap] === scopes ? accountPath : "channels.telegram"}.${scopeMap}[${JSON.stringify(scopeKey)}]`;
      for (const topicId of [undefined, ...topics]) {
        const { topicConfig } = resolveTelegramScopedGroupConfig(account, chatId, topicId);
        if (groupConfig?.enabled === false || topicConfig?.enabled === false) {
          continue;
        }
        const policy = isGroup
          ? resolveTelegramEffectiveGroupPolicy({
              cfg,
              telegramCfg: account,
              groupConfig,
              topicConfig,
            })
          : resolveTelegramEffectiveDmPolicy({ isGroup, groupConfig, dmPolicy: account.dmPolicy });
        if (policy !== "open") {
          continue;
        }
        let policyPath = scalarPath(isGroup ? "groupPolicy" : "dmPolicy");
        if (isGroup && topicConfig?.groupPolicy != null) {
          const key =
            topicId != null && configTopics?.[String(topicId)]?.groupPolicy != null
              ? String(topicId)
              : "*";
          policyPath = `${scopePath}.topics[${JSON.stringify(key)}].groupPolicy`;
        } else if (
          isGroup &&
          groupConfig &&
          "groupPolicy" in groupConfig &&
          groupConfig.groupPolicy != null
        ) {
          policyPath = `${scopePath}.groupPolicy`;
        } else if (
          !isGroup &&
          groupConfig &&
          "dmPolicy" in groupConfig &&
          groupConfig.dmPolicy != null
        ) {
          policyPath = `${scopePath}.dmPolicy`;
        } else if (
          isGroup &&
          account.groupPolicy == null &&
          cfg.channels?.defaults?.groupPolicy != null
        ) {
          policyPath = "channels.defaults.groupPolicy";
        }
        try {
          const prepared = prepareTelegramConversationRoute({
            cfg,
            accountId,
            chatId,
            isGroup,
            threadSpec: { scope: topicId == null ? "none" : isGroup ? "forum" : "dm", id: topicId },
            topicAgentId: topicConfig?.agentId,
          });
          const route = applyTelegramTargetSession({
            cfg,
            route: prepared.route,
            bindingMode: prepared.bindingMode,
            chatId,
            isGroup,
            dmThreadId: isGroup ? undefined : topicId,
            botHasTopicsEnabled: topicId != null,
          });
          routes.push({ agentId: route.agentId, sessionKey: route.sessionKey, policyPath });
        } catch (error) {
          if (extractErrorCode(error) !== "AGENT_SELECTION_REQUIRED") {
            throw error;
          }
        }
      }
    }
  }
  return routes;
}
