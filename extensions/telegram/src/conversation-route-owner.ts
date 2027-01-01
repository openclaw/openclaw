import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import {
  prepareConversationBindingInspections,
  type ConversationBindingInspection,
} from "openclaw/plugin-sdk/conversation-binding-inspection-runtime";
import { resolveThreadBindingSpawnPolicy } from "openclaw/plugin-sdk/conversation-runtime";
import type { ChannelMessagingAdapter } from "openclaw/plugin-sdk/core";
import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import { hasTelegramAccountConfig, mergeTelegramAccountConfig } from "./account-config.js";
import { isAgentSelectionRequired } from "./account-owner.js";
import { readTelegramThreadId } from "./action-params.js";
import { resolveTelegramAutoThreadId } from "./action-threading.js";
import { telegramApiEndpointId, telegramTopicOwnerId } from "./api-root.js";
import { TELEGRAM_GENERAL_TOPIC_ID } from "./bot/helpers.js";
import { prepareTelegramConversationRouteInspection } from "./conversation-route.js";
import { resolveTelegramScopedGroupConfig } from "./group-config-helpers.js";
import { parseTelegramThreadId } from "./outbound-params.js";
import {
  isNumericTelegramChatId,
  normalizeTelegramOutboundTarget,
  parseTelegramTarget,
} from "./targets.js";
import {
  configuredBindingPeersForAccount,
  listBindingsForAccount,
} from "./thread-bindings-state.js";
import { resolveTelegramAccountBotId } from "./token.js";
import {
  buildTelegramConversationId,
  resolveTelegramDeliveryThread,
  resolveTelegramStoredConversation,
  resolveTelegramTargetThread,
  telegramTargetForAccount,
} from "./topic-conversation.js";
import { readTelegramTopicDeletions, telegramTopicDeletionKey } from "./topic-discovery-state.js";

export async function prepareTelegramConversationRouteOwnersAsync(
  inputs: readonly Parameters<
    NonNullable<ChannelMessagingAdapter["resolveConversationRouteOwner"]>
  >[0][],
  inspectBindings: Parameters<
    NonNullable<ChannelMessagingAdapter["prepareConversationRouteOwnersAsync"]>
  >[1],
  scope: "effective" | "explicit" = "effective",
) {
  const topicKeys = new Set<string>();
  const fileBotIds = new Map<string, number | undefined>();
  const prepared = inputs.map((params) => {
    const conversation = params.conversation;
    const accountId = normalizeAccountId(params.accountId);
    const stored = resolveTelegramStoredConversation(
      conversation,
      accountId,
      conversation.kind === "direct",
    );
    if (!stored) {
      return null;
    }
    const { chatId, threadSpec, isDmTopic, senderId } = stored;
    const accountConfig = mergeTelegramAccountConfig(params.cfg, accountId);
    if (
      params.cfg.channels?.telegram?.enabled === false ||
      accountConfig.enabled === false ||
      !hasTelegramAccountConfig(params.cfg, accountId)
    ) {
      return null;
    }
    let deletionKey: string | undefined;
    if (
      (scope === "effective" ||
        conversation.fromRegistry ||
        conversation.threadOwnerId !== undefined) &&
      threadSpec.id !== undefined &&
      (threadSpec.scope === "forum" || threadSpec.scope === "direct-messages" || isDmTopic)
    ) {
      // Usernames can move between forums. Only a numeric parent can prove
      // which deletion record and binding apply to a saved topic.
      if (!isNumericTelegramChatId(chatId)) {
        return null;
      }
      const botId = isDmTopic
        ? resolveTelegramAccountBotId(params.cfg, accountId, "inspect", fileBotIds)
        : undefined;
      // A live route can be new. Saved rows must match the listing namespace
      // even when the account or topic number is reused on a different server.
      if (conversation.fromRegistry || conversation.threadOwnerId !== undefined) {
        const owner = telegramTopicOwnerId(
          threadSpec.scope,
          telegramApiEndpointId(accountConfig.apiRoot),
          botId,
        );
        if ((isDmTopic && !owner) || conversation.threadOwnerId !== owner) {
          return null;
        }
      }
      // An inbox can reuse a forum number but it has no forum deletion receipt.
      if (
        scope === "effective" &&
        threadSpec.scope !== "direct-messages" &&
        (!isDmTopic || botId)
      ) {
        deletionKey = telegramTopicDeletionKey(
          accountId,
          chatId,
          threadSpec.id,
          botId,
          accountConfig.apiRoot,
        );
        topicKeys.add(deletionKey);
      }
    }
    const { topicConfig } = resolveTelegramScopedGroupConfig(accountConfig, chatId, threadSpec.id);
    const routeInspection = prepareTelegramConversationRouteInspection({
      cfg: params.cfg,
      accountId,
      chatId,
      isGroup: conversation.kind !== "direct",
      isDmTopic,
      threadSpec,
      senderId,
      topicAgentId: topicConfig?.agentId,
    });
    return {
      deletionKey,
      conversation: routeInspection.conversation,
      resolve(inspection: ConversationBindingInspection) {
        let result;
        try {
          result = routeInspection.resolve(inspection);
        } catch (error) {
          // An unassigned sibling must not hide a runtime-bound topic in the same batch.
          if (isAgentSelectionRequired(error)) {
            return null;
          }
          throw error;
        }
        if (
          !result.bindingOwnerAvailable &&
          resolveThreadBindingSpawnPolicy({
            cfg: params.cfg,
            channel: "telegram",
            accountId,
            kind: "subagent",
          }).enabled
        ) {
          return { kind: "unavailable" as const };
        }
        if (
          scope === "explicit" &&
          result.bindingMode.kind !== "runtime-bound" &&
          !result.explicitlyBound
        ) {
          return null;
        }
        if (result.bindingMode.kind !== "plugin-owned-runtime") {
          return { kind: "agent" as const, agentId: result.route.agentId };
        }
        return result.bindingMode.pluginId
          ? {
              kind: "plugin" as const,
              pluginId: result.bindingMode.pluginId,
              fallbackAgentId: result.route.agentId,
            }
          : null;
      },
    };
  });
  // A corrupt receipt blocks its own destination. Exclude it before
  // assigning binding positions so the other routes keep their owners.
  const unverified = new Set<string>();
  const deleted = await readTelegramTopicDeletions([...topicKeys], { unverified });
  for (const [index, item] of prepared.entries()) {
    if (item?.deletionKey && (deleted.has(item.deletionKey) || unverified.has(item.deletionKey))) {
      prepared[index] = null;
    }
  }
  const inspect = await inspectBindings(
    prepared.flatMap((item) => (item ? [item.conversation] : [])),
  );
  let index = 0;
  return prepared.map((item) => {
    if (!item) {
      return () => null;
    }
    const position = index++;
    return () => item.resolve(inspect()[position]!);
  });
}

const topicDefaultKey = (chatId: string) => `${chatId}:topic:*`;

export const captureTelegramBoundConversationPermissions: NonNullable<
  ChannelMessagingAdapter["captureBoundConversationPermissions"]
> = async ({ cfg, accountId, agentId, hasActivePluginClaimOwner }) => {
  const account = mergeTelegramAccountConfig(cfg, accountId);
  const chats = new Map<string, { scope: string; topics: Set<string> }>();
  const wildcardKinds = new Set<"group" | "direct">();
  const include = (target: string) => {
    const address = telegramTargetForAccount(target, accountId);
    const parsed = address ? parseTelegramTarget(address) : undefined;
    if (!parsed || !isNumericTelegramChatId(parsed.chatId)) {
      return;
    }
    const chat = chats.get(parsed.chatId) ?? { scope: parsed.chatId, topics: new Set<string>() };
    const thread = resolveTelegramTargetThread(parsed);
    if (thread.id !== undefined) {
      chat.topics.add(buildTelegramConversationId({ chatId: parsed.chatId, thread }));
    }
    chats.set(parsed.chatId, chat);
  };

  for (const { peer, type } of configuredBindingPeersForAccount(cfg, accountId)) {
    if (type !== "acp" && peer.id.trim() === "*") {
      wildcardKinds.add(peer.kind === "channel" ? "group" : peer.kind);
    } else {
      include(peer.id);
    }
  }
  for (const [kind, section] of [
    ["group", account.groups],
    ["direct", account.direct],
  ] as const) {
    const wildcardTopics = wildcardKinds.has(kind) && section?.["*"]?.topics;
    for (const [id, settings] of Object.entries(section ?? {})) {
      if (settings.topics || wildcardTopics) {
        include(id);
      }
    }
  }
  for (const binding of listBindingsForAccount(accountId, cfg)) {
    include(binding.conversationId);
  }

  for (const kind of wildcardKinds) {
    const step = kind === "group" ? -1 : 1;
    let id = step;
    while (chats.has(String(id))) {
      id += step;
    }
    chats.set(String(id), { scope: `${kind}:*`, topics: new Set() });
  }

  const targets: { key: string; to: string; fallback?: string }[] = [];
  for (const [chatId, { scope, topics }] of chats) {
    targets.push({ key: scope, to: chatId });
    const { groupConfig } = resolveTelegramScopedGroupConfig(account, chatId);
    for (const value of Object.keys(groupConfig?.topics ?? {})) {
      const id = parseStrictPositiveInteger(value);
      if (id !== undefined) {
        for (const threadScope of ["forum", "direct-messages"] as const) {
          topics.add(buildTelegramConversationId({ chatId, thread: { scope: threadScope, id } }));
        }
      }
    }
    let unassigned = TELEGRAM_GENERAL_TOPIC_ID + 1;
    while (topics.has(`${chatId}:topic:${unassigned}`)) {
      unassigned++;
    }
    const topicDefault = topicDefaultKey(scope);
    targets.push({ key: topicDefault, to: `${chatId}:topic:${unassigned}` });
    const general = `${chatId}:topic:${TELEGRAM_GENERAL_TOPIC_ID}`;
    if (groupConfig?.topics?.["*"]?.agentId && chatId.startsWith("-")) {
      topics.add(general);
    }
    for (const topic of topics) {
      targets.push({
        key: scope + topic.slice(chatId.length),
        to: topic,
        fallback: topic === general && chatId.startsWith("-") ? scope : topicDefault,
      });
    }
  }
  if (!targets.length) {
    return {};
  }

  const inputs = targets.map(({ to: target }) => {
    const { chatId } = parseTelegramTarget(target);
    const kind = chatId.startsWith("-") ? ("group" as const) : ("direct" as const);
    return { cfg, accountId, conversation: { kind, peerId: chatId, target } };
  });
  let release: (() => void) | undefined;
  try {
    const owners = await prepareTelegramConversationRouteOwnersAsync(
      inputs,
      async (refs) => {
        const snapshot = await prepareConversationBindingInspections(refs);
        release = snapshot.dispose;
        const inspections = snapshot.inspect();
        return () => inspections;
      },
      "explicit",
    );
    const permissions: Record<string, boolean> = {};
    for (const [i, { key, fallback }] of targets.entries()) {
      const owner = owners[i]!();
      const allowed =
        (owner?.kind === "agent" && owner.agentId === agentId) ||
        (owner?.kind === "plugin" &&
          owner.fallbackAgentId === agentId &&
          !hasActivePluginClaimOwner(owner.pluginId));
      const shadowsWildcard =
        fallback === undefined && wildcardKinds.has(inputs[i]!.conversation.kind);
      if (
        shadowsWildcard ||
        allowed !== (fallback !== undefined && permissions[fallback] === true)
      ) {
        permissions[key] = allowed;
      }
    }
    return permissions;
  } finally {
    release?.();
  }
};

export const prepareTelegramOutboundConversationPermissionKeys: NonNullable<
  ChannelMessagingAdapter["prepareOutboundConversationPermissionKeys"]
> = ({ to: rawTarget, params, toolContext }) => {
  const to = normalizeTelegramOutboundTarget(rawTarget);
  const target = parseTelegramTarget(to);
  if (!isNumericTelegramChatId(target.chatId)) {
    return [];
  }
  const override =
    readTelegramThreadId(params) ??
    (params.topLevel !== true && params.threadId !== null
      ? parseTelegramThreadId(resolveTelegramAutoThreadId({ to, toolContext }))
      : undefined);
  const thread = resolveTelegramDeliveryThread(target, override);
  let keys =
    target.chatType === "group"
      ? [`${target.chatId}:topic:${TELEGRAM_GENERAL_TOPIC_ID}`, target.chatId]
      : [target.chatId];
  if (thread.id !== undefined) {
    params.threadId = String(thread.id);
    if (thread.scope !== "forum" || thread.id !== TELEGRAM_GENERAL_TOPIC_ID) {
      keys = [
        buildTelegramConversationId({ chatId: target.chatId, thread }),
        topicDefaultKey(target.chatId),
      ];
    }
  }
  const wildcard = `${target.chatType}:*`;
  return [...keys, ...keys.map((key) => wildcard + key.slice(target.chatId.length))];
};
