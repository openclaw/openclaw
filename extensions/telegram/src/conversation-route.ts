import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { ConversationBindingInspection } from "openclaw/plugin-sdk/conversation-binding-inspection-runtime";
import {
  getSessionBindingService,
  resolveConfiguredBindingRoute,
  inspectRuntimeConversationBindingRoute,
  resolveRuntimeConversationBindingRouteAsync,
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
import { resolveDefaultTelegramAccountId } from "./accounts.js";
import { buildTelegramParentPeer, shouldUseTelegramDmThreadSession } from "./bot/helpers.js";
import {
  resolveTelegramDirectPeerId,
  resolveTelegramNamedAccountBaseSessionKey,
} from "./dm-session-key.js";
import type { TelegramThreadSpec } from "./thread-spec.js";
import { buildTelegramConversationId, telegramGroupBindingPeer } from "./topic-conversation.js";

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
};

const routeConfigs = new WeakMap<
  OpenClawConfig,
  { bindings: OpenClawConfig["bindings"]; config: OpenClawConfig }
>();

function telegramGroupRouteConfig(cfg: OpenClawConfig) {
  const bindings = cfg.bindings;
  if (!bindings?.length) {
    return cfg;
  }
  const cached = routeConfigs.get(cfg);
  if (cached?.bindings === bindings) {
    return cached.config;
  }
  let changed = false;
  const normalized = bindings.map((binding) => {
    const { match } = binding;
    const peer = match.peer;
    if (
      binding.type === "acp" ||
      match.channel.trim().toLowerCase() !== "telegram" ||
      match.accountId?.trim() === "*" ||
      !peer ||
      peer.kind === "direct" ||
      peer.id === "*"
    ) {
      return binding;
    }
    const id = telegramGroupBindingPeer(peer.id, match.accountId);
    if (!id || id === peer.id) {
      return binding;
    }
    changed = true;
    return { ...binding, match: { ...match, peer: { ...peer, id } } };
  });
  const config = changed ? { ...cfg, bindings: normalized } : cfg;
  routeConfigs.set(cfg, { bindings, config });
  return config;
}

function prepareTelegramConversationRoute(params: ResolveTelegramConversationRouteParams) {
  const resolvedThreadId = params.threadSpec.id;
  const conversationId = buildTelegramConversationId({
    chatId: params.chatId,
    thread: params.threadSpec,
  });
  const peerId = params.isGroup
    ? conversationId
    : resolveTelegramDirectPeerId({ chatId: params.chatId, senderId: params.senderId });
  const parentPeer = buildTelegramParentPeer({
    isGroup: params.isGroup,
    resolvedThreadId,
    chatId: params.chatId,
  });
  let route = resolveAgentRoute({
    cfg: params.isGroup ? telegramGroupRouteConfig(params.cfg) : params.cfg,
    channel: "telegram",
    accountId: params.accountId,
    peer: {
      kind: params.isGroup ? "group" : "direct",
      id: peerId,
    },
    parentPeer,
  });

  const rawTopicAgentId = params.topicAgentId?.trim();
  if (rawTopicAgentId) {
    const topicAgentId = sanitizeAgentId(rawTopicAgentId);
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

  const configuredRoute = resolveConfiguredBindingRoute({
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
  route = configuredRoute.route;
  const bindingMode: TelegramConversationBindingMode = configuredRoute.bindingResolution
    ? {
        kind: "configured",
        binding: configuredRoute.bindingResolution,
        sessionKey: configuredRoute.boundSessionKey ?? route.sessionKey,
      }
    : { kind: "none" };

  return {
    route,
    bindingMode,
    conversation: {
      channel: "telegram",
      accountId: params.accountId,
      conversationId,
    },
  };
}

function applyTelegramRuntimeRoute(
  prepared: ReturnType<typeof prepareTelegramConversationRoute>,
  runtimeRoute: RuntimeConversationBindingRouteResult,
): TelegramConversationRouteResult {
  const route = runtimeRoute.route;
  let bindingMode: TelegramConversationBindingMode = prepared.bindingMode;
  if (runtimeRoute.bindingRecord) {
    bindingMode = runtimeRoute.boundSessionKey
      ? { kind: "runtime-bound", sessionKey: runtimeRoute.boundSessionKey }
      : { kind: "plugin-owned-runtime", pluginId: runtimeRoute.pluginId ?? "" };
  }

  return {
    route,
    bindingMode,
    bindingOwnerAvailable: runtimeRoute.bindingOwnerAvailable ?? true,
    runtimeBinding: runtimeRoute.bindingRecord ?? undefined,
  };
}

export async function resolveTelegramConversationRoute(
  params: ResolveTelegramConversationRouteParams,
): Promise<TelegramConversationRouteResult> {
  const prepared = prepareTelegramConversationRoute(params);
  return applyTelegramRuntimeRoute(
    prepared,
    await resolveRuntimeConversationBindingRouteAsync(prepared),
  );
}

export function prepareTelegramConversationRouteInspection(
  params: ResolveTelegramConversationRouteParams,
) {
  const prepared = prepareTelegramConversationRoute(params);
  return {
    conversation: prepared.conversation,
    explicitlyBound:
      prepared.bindingMode.kind === "configured" ||
      Boolean(params.topicAgentId?.trim()) ||
      prepared.route.matchedBy === "binding.peer" ||
      prepared.route.matchedBy === "binding.peer.parent" ||
      prepared.route.matchedBy === "binding.peer.wildcard",
    resolve(inspection: ConversationBindingInspection) {
      return applyTelegramRuntimeRoute(
        prepared,
        inspectRuntimeConversationBindingRoute({ route: prepared.route, inspection }),
      );
    },
  };
}

export async function inspectTelegramConversationRouteAsync(
  params: ResolveTelegramConversationRouteParams,
): Promise<TelegramConversationRouteResult> {
  const prepared = prepareTelegramConversationRoute(params);
  return applyTelegramRuntimeRoute(
    prepared,
    await resolveRuntimeConversationBindingRouteAsync({ ...prepared, touchBinding: false }),
  );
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
}): string {
  const resolvedRoute = resolveAgentRoute({
    cfg: params.cfg,
    channel: "telegram",
    defaultAgentId: params.route.agentId,
    accountId: params.route.accountId,
    peer: { kind: "direct", id: params.chatId },
  });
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
