import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { ConversationBindingInspection } from "openclaw/plugin-sdk/conversation-binding-inspection-runtime";
import {
  getSessionBindingService,
  resolveConfiguredBindingRoute,
  inspectRuntimeConversationBindingRoute,
  type ConfiguredBindingRouteResult,
  type RuntimeConversationBindingRouteResult,
} from "openclaw/plugin-sdk/conversation-binding-runtime";
import {
  buildAgentSessionKey,
  deriveLastRoutePolicy,
  resolveAgentRoute,
  resolveThreadSessionKeys,
  buildAgentMainSessionKey,
  normalizeAgentId,
  sanitizeAgentId,
} from "openclaw/plugin-sdk/routing";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { mergeTelegramAccountConfig } from "./account-config.js";
import { resolveDefaultTelegramAccountId } from "./accounts.js";
import { buildTelegramParentPeer, shouldUseTelegramDmThreadSession } from "./bot/helpers.js";
import {
  resolveTelegramDirectPeerId,
  resolveTelegramNamedAccountBaseSessionKey,
} from "./dm-session-key.js";
import { resolveTelegramScopedGroupConfig } from "./group-config-helpers.js";
import type { TelegramThreadSpec } from "./thread-spec.js";
import { buildTelegramConversationId, telegramBindingPeer } from "./topic-conversation.js";

type TelegramResolvedRoute = ReturnType<typeof resolveAgentRoute>;
type ConfiguredTelegramBinding = NonNullable<ConfiguredBindingRouteResult["bindingResolution"]>;

type TelegramConversationBindingMode =
  | { kind: "none" }
  | {
      kind: "configured";
      binding: ConfiguredTelegramBinding;
      sessionKey: string;
    }
  | {
      kind: "runtime-bound";
      sessionKey: string;
    }
  | { kind: "plugin-owned-runtime"; pluginId: string };

type TelegramConversationRouteResult = {
  route: TelegramResolvedRoute;
  bindingMode: TelegramConversationBindingMode;
  bindingOwnerAvailable: boolean;
  runtimeBinding?: NonNullable<RuntimeConversationBindingRouteResult["bindingRecord"]>;
};

type ResolveTelegramConversationRouteParams = {
  cfg: OpenClawConfig;
  accountId: string;
  chatId: number | string;
  isGroup: boolean;
  threadSpec: TelegramThreadSpec;
  senderId?: string | number | null;
  topicAgentId?: string | null;
  isDmTopic?: boolean;
};

const routeConfigs = new WeakMap<
  OpenClawConfig,
  { bindings: OpenClawConfig["bindings"]; config: OpenClawConfig }
>();

function telegramRouteConfig(cfg: OpenClawConfig) {
  const bindings = cfg.bindings;
  if (!bindings?.length) {
    return cfg;
  }
  const cached = routeConfigs.get(cfg);
  if (cached?.bindings === bindings) {
    return cached.config;
  }
  let normalized: typeof bindings | undefined;
  for (const [index, binding] of bindings.entries()) {
    const { match } = binding;
    const peer = match.peer;
    if (
      binding.type === "acp" ||
      match.channel.trim().toLowerCase() !== "telegram" ||
      match.accountId?.trim() === "*" ||
      !peer ||
      peer.id === "*"
    ) {
      continue;
    }
    const id = telegramBindingPeer(peer.id, match.accountId);
    if (id && id !== peer.id) {
      normalized ??= bindings.slice();
      normalized[index] = { ...binding, match: { ...match, peer: { ...peer, id } } };
    }
  }
  const config = normalized ? { ...cfg, bindings: normalized } : cfg;
  routeConfigs.set(cfg, { bindings, config });
  return config;
}

function resolveTelegramAgentRoute(
  params: ResolveTelegramConversationRouteParams,
  defaultAgentId?: string,
  conversationId = buildTelegramConversationId({
    chatId: params.chatId,
    thread: params.threadSpec,
  }),
) {
  const resolvedThreadId = params.threadSpec.id;
  const peerId = params.isGroup
    ? conversationId
    : resolveTelegramDirectPeerId({ chatId: params.chatId, senderId: params.senderId });
  const dmTopic = !params.isGroup && params.threadSpec.scope === "dm" && resolvedThreadId != null;
  // A configured topic can be the only owner in a multi-agent account.
  // Supply it before routing asks for a channel-wide owner, preserving binding session scopes.
  const rawTopicAgentId = params.topicAgentId?.trim();
  const configuredAgentId = rawTopicAgentId ? sanitizeAgentId(rawTopicAgentId) : undefined;
  let route = resolveAgentRoute({
    cfg: telegramRouteConfig(params.cfg),
    channel: "telegram",
    defaultAgentId: configuredAgentId ?? defaultAgentId,
    accountId: params.accountId,
    peer: {
      kind: params.isGroup ? "group" : "direct",
      id: dmTopic ? conversationId : peerId,
    },
    parentPeer: dmTopic
      ? { kind: "direct", id: peerId }
      : buildTelegramParentPeer({
          isGroup: params.isGroup,
          resolvedThreadId,
          chatId: params.chatId,
        }),
  });

  if (dmTopic || (configuredAgentId && configuredAgentId !== route.agentId)) {
    const topicAgentId = configuredAgentId ?? route.agentId;
    const sessionKey = normalizeLowercaseStringOrEmpty(
      buildAgentSessionKey({
        agentId: topicAgentId,
        mainKey: params.cfg.session?.mainKey,
        channel: "telegram",
        accountId: params.accountId,
        peer: { kind: params.isGroup ? "group" : "direct", id: peerId },
        dmScope: route.dmScope,
        groupScope: route.groupScope,
        identityLinks: params.cfg.session?.identityLinks,
      }),
    );
    const mainSessionKey = normalizeLowercaseStringOrEmpty(
      buildAgentMainSessionKey({
        agentId: topicAgentId,
        mainKey: params.cfg.session?.mainKey,
      }),
    );
    route = {
      ...route,
      agentId: topicAgentId,
      sessionKey,
      mainSessionKey,
      lastRoutePolicy: deriveLastRoutePolicy({
        sessionKey,
        mainSessionKey,
      }),
    };
  }

  return { route, peerId };
}

function resolveTelegramRouteInspection(
  params: ResolveTelegramConversationRouteParams,
  conversationId: string,
  inspection: ConversationBindingInspection,
): TelegramConversationRouteResult & { explicitlyBound: boolean } {
  let bindingMode: TelegramConversationBindingMode = { kind: "none" };
  let explicitlyBound = Boolean(params.topicAgentId?.trim());
  // A live binding can be the only agent on an explicitly owned account.
  // Use the SDK's selected owner without looking up the binding a second time.
  const runtime = inspectRuntimeConversationBindingRoute({
    inspection,
    resolveRoute({ boundAgentId }) {
      const { route, peerId } = resolveTelegramAgentRoute(params, boundAgentId, conversationId);
      const configured = resolveConfiguredBindingRoute({
        cfg: params.cfg,
        route,
        conversation: {
          channel: "telegram",
          accountId: params.accountId,
          conversationId: params.isGroup ? conversationId : peerId,
          parentConversationId:
            conversationId !== String(params.chatId) || params.isGroup
              ? String(params.chatId)
              : undefined,
        },
      });
      if (configured.bindingResolution) {
        bindingMode = {
          kind: "configured",
          binding: configured.bindingResolution,
          sessionKey: configured.boundSessionKey ?? configured.route.sessionKey,
        };
      }
      explicitlyBound ||=
        Boolean(configured.bindingResolution) ||
        route.matchedBy === "binding.peer" ||
        route.matchedBy === "binding.peer.parent" ||
        route.matchedBy === "binding.peer.wildcard";
      return configured.route;
    },
  });
  if (runtime.bindingRecord) {
    bindingMode = runtime.boundSessionKey
      ? { kind: "runtime-bound", sessionKey: runtime.boundSessionKey }
      : { kind: "plugin-owned-runtime", pluginId: runtime.pluginId ?? "" };
  }
  return {
    route: runtime.route,
    explicitlyBound,
    bindingMode,
    bindingOwnerAvailable: runtime.bindingOwnerAvailable ?? true,
    runtimeBinding: runtime.bindingRecord ?? undefined,
  };
}

export function prepareTelegramConversationRouteInspection(
  input: ResolveTelegramConversationRouteParams,
) {
  // A reply-chain ID can address delivery, but must not match a native topic
  // binding. Explicit direct-chat routing policy still applies to the parent.
  const params =
    input.threadSpec.scope === "dm" && input.threadSpec.id != null && !input.isDmTopic
      ? { ...input, threadSpec: { scope: "dm" as const } }
      : input;
  const conversationId = buildTelegramConversationId({
    chatId: params.chatId,
    thread: params.threadSpec,
  });
  return {
    conversation: { channel: "telegram", accountId: params.accountId, conversationId },
    resolve: (inspection: ConversationBindingInspection) =>
      resolveTelegramRouteInspection(params, conversationId, inspection),
  };
}

export async function resolveTelegramConversationRoute(
  params: ResolveTelegramConversationRouteParams,
): Promise<TelegramConversationRouteResult> {
  const inspected = await inspectTelegramConversationRouteAsync(params);
  await touchTelegramConversationRoute(inspected);
  return inspected;
}

export async function inspectTelegramConversationRouteAsync(
  params: ResolveTelegramConversationRouteParams,
): Promise<TelegramConversationRouteResult> {
  const prepared = prepareTelegramConversationRouteInspection(params);
  const inspection = await getSessionBindingService().inspectByConversationAsync(
    prepared.conversation,
  );
  return prepared.resolve(inspection);
}

export async function touchTelegramConversationRoute(
  inspected: TelegramConversationRouteResult,
): Promise<void> {
  const captured = inspected.runtimeBinding;
  if (!captured) {
    return;
  }
  const bindings = getSessionBindingService();
  await bindings.touchAsync(captured.bindingId, undefined, captured.conversation);
}

export function resolveTelegramOutboundDirectBaseSessionKey(params: {
  cfg: OpenClawConfig;
  route: Pick<TelegramResolvedRoute, "agentId" | "accountId" | "sessionKey">;
  chatId: string;
  threadSpec: TelegramThreadSpec;
}): string {
  const { cfg, route, chatId, threadSpec } = params;
  const topicAgentId =
    threadSpec.scope === "dm" && threadSpec.id != null
      ? resolveTelegramScopedGroupConfig(
          mergeTelegramAccountConfig(cfg, route.accountId),
          chatId,
          threadSpec.id,
        ).topicConfig?.agentId
      : undefined;
  const { route: resolvedRoute } = resolveTelegramAgentRoute(
    { cfg, accountId: route.accountId, chatId, isGroup: false, threadSpec, topicAgentId },
    route.agentId,
  );
  const isOwnBinding =
    normalizeAgentId(resolvedRoute.agentId) === normalizeAgentId(params.route.agentId);
  return resolveTelegramNamedAccountBaseSessionKey(resolveDefaultTelegramAccountId(params.cfg), {
    cfg: params.cfg,
    route: isOwnBinding ? resolvedRoute : { ...params.route, matchedBy: "default" },
    chatId: params.chatId,
    isGroup: false,
  });
}

export function hasTelegramDmThreadSession(params: {
  bindingMode: TelegramConversationBindingMode;
  dmThreadId?: number;
  botHasTopicsEnabled?: boolean;
}): boolean {
  return (
    params.bindingMode.kind !== "runtime-bound" &&
    params.bindingMode.kind !== "configured" &&
    shouldUseTelegramDmThreadSession(params)
  );
}

export function resolveTelegramTargetSession(params: {
  cfg: OpenClawConfig;
  route: TelegramResolvedRoute;
  bindingMode: TelegramConversationBindingMode;
  chatId: number | string;
  isGroup: boolean;
  senderId?: string | number | null;
  dmThreadId?: number;
  botHasTopicsEnabled?: boolean;
}): string {
  if (params.bindingMode.kind === "runtime-bound" || params.bindingMode.kind === "configured") {
    return params.bindingMode.sessionKey;
  }
  const baseSessionKey = resolveTelegramNamedAccountBaseSessionKey(
    resolveDefaultTelegramAccountId(params.cfg),
    params,
  );
  return hasTelegramDmThreadSession(params) && params.dmThreadId != null
    ? resolveThreadSessionKeys({
        baseSessionKey,
        threadId: `${params.chatId}:${params.dmThreadId}`,
      }).sessionKey
    : baseSessionKey;
}

export function applyTelegramTargetSession(
  params: Parameters<typeof resolveTelegramTargetSession>[0],
): TelegramResolvedRoute {
  const sessionKey = resolveTelegramTargetSession(params);
  return {
    ...params.route,
    sessionKey,
    lastRoutePolicy: deriveLastRoutePolicy({
      sessionKey,
      mainSessionKey: params.route.mainSessionKey,
    }),
  };
}
