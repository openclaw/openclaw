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
import { mergeTelegramAccountConfig } from "./account-config.js";
import { hasTelegramAccountConfig } from "./account-selection.js";
import { readTelegramThreadId } from "./action-params.js";
import { resolveTelegramAutoThreadId } from "./action-threading.js";
import { TELEGRAM_GENERAL_TOPIC_ID } from "./bot/helpers.js";
import { prepareTelegramConversationRouteInspection } from "./conversation-route.js";
import { resolveTelegramScopedGroupConfig } from "./group-config-helpers.js";
import { parseTelegramThreadId } from "./outbound-params.js";
import {
  isNumericTelegramChatId,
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

// Keys are private to Telegram. The host persists the decisions and tries the
// keys in order without loading config or asking the live binding store again.
const topicDefaultKey = (chatId: string) => `${chatId}:topic:*`;

export const captureTelegramBoundConversationPermissions: NonNullable<
  ChannelMessagingAdapter["captureBoundConversationPermissions"]
> = async ({ cfg, accountId, agentId, hasActivePluginClaimOwner }) => {
  const account = mergeTelegramAccountConfig(cfg, accountId);
  const chats = new Map<string, Set<string>>();
  const include = (target: string) => {
    const parsed = parseTelegramTarget(target);
    if (!isNumericTelegramChatId(parsed.chatId)) {
      return;
    }
    const topics = chats.get(parsed.chatId) ?? new Set<string>();
    const thread = resolveTelegramTargetThread(parsed);
    if (thread.id !== undefined) {
      topics.add(buildTelegramConversationId({ chatId: parsed.chatId, thread }));
    }
    chats.set(parsed.chatId, topics);
  };

  for (const { match } of cfg.bindings ?? []) {
    if (
      match.channel.trim().toLowerCase() === "telegram" &&
      (match.accountId?.trim() === "*" || normalizeAccountId(match.accountId) === accountId) &&
      match.peer?.id
    ) {
      include(match.peer.id);
    }
  }
  for (const [id, settings] of Object.entries({ ...account.groups, ...account.direct })) {
    if (settings.topics && Object.keys(settings.topics).length) {
      include(id);
    }
  }
  for (const binding of listBindingsForAccount(accountId)) {
    include(binding.conversationId);
  }

  const targets: { key: string; to: string; fallback?: string }[] = [];
  for (const [chatId, topics] of chats) {
    targets.push({ key: chatId, to: chatId });
    const { groupConfig } = resolveTelegramScopedGroupConfig(account, chatId);
    for (const value of Object.keys(groupConfig?.topics ?? {})) {
      const id = parseStrictPositiveInteger(value);
      if (id !== undefined) {
        for (const scope of ["forum", "direct-messages"] as const) {
          topics.add(buildTelegramConversationId({ chatId, thread: { scope, id } }));
        }
      }
    }
    // Resolve the ordinary inherited topic with the same route owner as every
    // explicit exception. Pick an unused ID so no exact binding can match it.
    let unassigned = TELEGRAM_GENERAL_TOPIC_ID + 1;
    while (topics.has(`${chatId}:topic:${unassigned}`)) {
      unassigned++;
    }
    const topicDefault = topicDefaultKey(chatId);
    targets.push({ key: topicDefault, to: `${chatId}:topic:${unassigned}` });
    const general = `${chatId}:topic:${TELEGRAM_GENERAL_TOPIC_ID}`;
    if (groupConfig?.topics?.["*"]?.agentId && chatId.startsWith("-")) {
      topics.add(general);
    }
    for (const topic of topics) {
      targets.push({
        key: topic,
        to: topic,
        fallback: topic === general && chatId.startsWith("-") ? chatId : topicDefault,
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
      if (allowed !== (fallback !== undefined && permissions[fallback] === true)) {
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
  const thread = resolveTelegramSendThreadSpec({
    targetDirectMessagesTopicId: target.directMessagesTopicId,
    targetMessageThreadId: target.messageThreadId,
    messageThreadId: override,
    chatType: target.chatType,
  });
  if (thread?.id !== undefined) {
    // Core durable sends and native actions read different thread aliases.
    // Pin the selected thread so the transport uses the destination checked here.
    params.threadId = String(thread.id);
    if (thread.scope !== "forum" || thread.id !== TELEGRAM_GENERAL_TOPIC_ID) {
      return [
        buildTelegramConversationId({ chatId: target.chatId, thread }),
        topicDefaultKey(target.chatId),
      ];
    }
  }
  // A bare forum post lands in General. Its specific binding takes precedence
  // when present, while a plain group without a General binding keeps its route.
  return target.chatType === "group"
    ? [`${target.chatId}:topic:${TELEGRAM_GENERAL_TOPIC_ID}`, target.chatId]
    : [target.chatId];
};
