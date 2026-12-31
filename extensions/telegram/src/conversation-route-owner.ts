import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import {
  prepareConversationBindingInspections,
  type ConversationBindingInspection,
} from "openclaw/plugin-sdk/conversation-binding-inspection-runtime";
import { resolveThreadBindingSpawnPolicy } from "openclaw/plugin-sdk/conversation-runtime";
import type { ChannelMessagingAdapter } from "openclaw/plugin-sdk/core";
import {
  parseStrictNonNegativeInteger,
  parseStrictPositiveInteger,
} from "openclaw/plugin-sdk/number-runtime";
import { hasTelegramAccountConfig, mergeTelegramAccountConfig } from "./account-config.js";
import { readTelegramThreadId } from "./action-params.js";
import { resolveTelegramAutoThreadId } from "./action-threading.js";
import { TELEGRAM_GENERAL_TOPIC_ID } from "./bot/helpers.js";
import { prepareTelegramConversationRouteInspection } from "./conversation-route.js";
import { resolveTelegramScopedGroupConfig } from "./group-config-helpers.js";
import { parseTelegramThreadId } from "./outbound-params.js";
import {
  isNumericTelegramChatId,
  normalizeTelegramLookupTarget,
  normalizeTelegramOutboundTarget,
  parseTelegramTarget,
} from "./targets.js";
import { listBindingsForAccount } from "./thread-bindings-state.js";
import { resolveTelegramSendThreadSpec, type TelegramThreadSpec } from "./thread-spec.js";
import { buildTelegramConversationId, resolveTelegramTargetThread } from "./topic-conversation.js";

export async function prepareTelegramConversationRouteOwnersAsync(
  inputs: readonly Parameters<
    NonNullable<ChannelMessagingAdapter["resolveConversationRouteOwner"]>
  >[0][],
  inspectBindings: Parameters<
    NonNullable<ChannelMessagingAdapter["prepareConversationRouteOwnersAsync"]>
  >[1],
  scope: "effective" | "explicit" = "effective",
) {
  const prepared = inputs.map((params) => {
    const conversation = params.conversation;
    const target = parseTelegramTarget(conversation.target?.trim() || conversation.peerId);
    const chatId = target.chatId.trim();
    if (!chatId) {
      return null;
    }
    let threadSpec: TelegramThreadSpec;
    if (target.directMessagesTopicId != null) {
      threadSpec = { id: target.directMessagesTopicId, scope: "direct-messages" };
    } else if (target.messageThreadId != null) {
      threadSpec = { id: target.messageThreadId, scope: "forum" };
    } else {
      const id = parseStrictNonNegativeInteger(conversation.threadId);
      threadSpec =
        id == null
          ? { scope: "none" }
          : { id, scope: conversation.kind === "direct" ? "dm" : "forum" };
    }
    const accountId = normalizeAccountId(params.accountId);
    const accountConfig = mergeTelegramAccountConfig(params.cfg, accountId);
    if (
      params.cfg.channels?.telegram?.enabled === false ||
      accountConfig.enabled === false ||
      !hasTelegramAccountConfig(params.cfg, accountId)
    ) {
      return null;
    }
    const { topicConfig } = resolveTelegramScopedGroupConfig(accountConfig, chatId, threadSpec.id);
    const routeInspection = prepareTelegramConversationRouteInspection({
      cfg: params.cfg,
      accountId,
      chatId,
      isGroup: conversation.kind !== "direct",
      threadSpec,
      senderId: conversation.kind === "direct" ? conversation.peerId : undefined,
      topicAgentId: topicConfig?.agentId,
    });
    return {
      conversation: routeInspection.conversation,
      resolve(inspection: ConversationBindingInspection) {
        const result = routeInspection.resolve(inspection);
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
          !routeInspection.explicitlyBound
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
    const parsed = parseTelegramTarget(target);
    if (!isNumericTelegramChatId(parsed.chatId)) {
      return;
    }
    const chat = chats.get(parsed.chatId) ?? { scope: parsed.chatId, topics: new Set<string>() };
    const thread = resolveTelegramTargetThread(parsed);
    if (thread.id !== undefined) {
      chat.topics.add(buildTelegramConversationId({ chatId: parsed.chatId, thread }));
    }
    chats.set(parsed.chatId, chat);
  };

  for (const { match, type } of cfg.bindings ?? []) {
    if (
      match.channel.trim().toLowerCase() === "telegram" &&
      (match.accountId?.trim() === "*" || normalizeAccountId(match.accountId) === accountId) &&
      match.peer?.id
    ) {
      if (type !== "acp" && match.peer.id.trim() === "*") {
        wildcardKinds.add(match.peer.kind === "channel" ? "group" : match.peer.kind);
      } else {
        include(match.peer.id);
      }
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
  for (const binding of listBindingsForAccount(accountId)) {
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
  const chatId = normalizeTelegramLookupTarget(target.chatId)?.toLowerCase();
  if (!chatId) {
    return [];
  }
  const scopedThreadId =
    typeof params.threadId === "string" ? parseTelegramThreadId(params.threadId) : undefined;
  const override =
    readTelegramThreadId(
      scopedThreadId === undefined ? params : { ...params, threadId: scopedThreadId },
    ) ??
    (params.topLevel !== true && params.threadId !== null
      ? parseTelegramThreadId(resolveTelegramAutoThreadId({ to, toolContext }))
      : undefined);
  const thread = resolveTelegramSendThreadSpec({
    targetDirectMessagesTopicId: target.directMessagesTopicId,
    targetMessageThreadId: target.messageThreadId,
    messageThreadId: override,
    chatType: target.chatType,
  });
  let keys =
    target.chatType === "group"
      ? [`${chatId}:topic:${TELEGRAM_GENERAL_TOPIC_ID}`, chatId]
      : [chatId];
  if (thread?.id !== undefined) {
    params.threadId = String(thread.id);
    if (thread.scope !== "forum" || thread.id !== TELEGRAM_GENERAL_TOPIC_ID) {
      keys = [buildTelegramConversationId({ chatId, thread }), topicDefaultKey(chatId)];
    }
  }
  const wildcard = `${target.chatType}:*`;
  return [...keys, ...keys.map((key) => wildcard + key.slice(chatId.length))];
};
