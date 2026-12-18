import type { ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { ConversationBindingInspection } from "openclaw/plugin-sdk/conversation-binding-inspection-runtime";
import {
  inspectRuntimeConversationBindingRoute,
  resolveConfiguredBindingRoute,
  type resolveRuntimeConversationBindingRoute,
  resolveRuntimeConversationBindingRouteAsync,
  type RuntimeConversationBindingRouteResult,
} from "openclaw/plugin-sdk/conversation-binding-runtime";
import { isSlackWorkspaceInstallation } from "./installation-identity-state.js";
import { parseSlackTarget } from "./targets.js";

export const slackConversationBindings = {
  prepareFork: async (params) => (await import("./fork.js")).prepareSlackFork(params),
  isCurrentConversationBindingSupported: ({ accountId }) => isSlackWorkspaceInstallation(accountId),
} satisfies NonNullable<ChannelPlugin["conversationBindings"]>;

type SlackRouteBinding = NonNullable<OpenClawConfig["bindings"]>[number];
type SlackRouteBindingPeer = NonNullable<SlackRouteBinding["match"]["peer"]>;

const slackRouteBindingConfigCache = new WeakMap<
  OpenClawConfig,
  { bindingsRef: OpenClawConfig["bindings"]; normalizedCfg: OpenClawConfig }
>();

function normalizeSlackRouteBindingPeer(peer: SlackRouteBindingPeer): SlackRouteBindingPeer {
  const rawId = peer.id.trim();
  if (!rawId || rawId === "*") {
    return peer;
  }

  try {
    const target = parseSlackTarget(rawId, {
      defaultKind: peer.kind === "direct" ? "user" : "channel",
    });
    if (!target || (target.kind === "user") !== (peer.kind === "direct")) {
      return peer;
    }
    const normalizedId = target.teamId
      ? `team:${target.teamId}:${target.kind}:${target.id}`
      : target.id;
    return normalizedId === peer.id ? peer : { ...peer, id: normalizedId };
  } catch {
    return peer;
  }
}

export function normalizeSlackRouteBindingConfig(cfg: OpenClawConfig): OpenClawConfig {
  const bindings = cfg.bindings;
  const cached = slackRouteBindingConfigCache.get(cfg);
  if (cached && cached.bindingsRef === bindings) {
    return cached.normalizedCfg;
  }
  if (!bindings) {
    return cfg;
  }

  let changed = false;
  const normalizedBindings: NonNullable<OpenClawConfig["bindings"]> = bindings.map((binding) => {
    if (binding.type === "acp" || binding.match.channel.trim().toLowerCase() !== "slack") {
      return binding;
    }
    const peer = binding.match.peer;
    if (!peer) {
      return binding;
    }
    const normalizedPeer = normalizeSlackRouteBindingPeer(peer);
    if (normalizedPeer === peer) {
      return binding;
    }
    changed = true;
    return {
      ...binding,
      match: {
        ...binding.match,
        peer: normalizedPeer,
      },
    };
  });

  const normalizedCfg: OpenClawConfig = changed ? { ...cfg, bindings: normalizedBindings } : cfg;
  slackRouteBindingConfigCache.set(cfg, { bindingsRef: bindings, normalizedCfg });
  return normalizedCfg;
}

type SlackConversationBindingRouteParams = {
  cfg: OpenClawConfig;
  resolveRoute: NonNullable<
    Parameters<typeof resolveRuntimeConversationBindingRoute>[0]["resolveRoute"]
  >;
  accountId: string;
  baseConversationId: string;
  runtimeBindingThreadId?: string;
  bindingsEnabled: boolean;
  touchBinding?: boolean;
  inspections?: Record<"base" | "thread", ConversationBindingInspection>;
};

const selectBoundThreadRoute = (route: RuntimeConversationBindingRouteResult | null) =>
  route && (route.bindingRecord || route.bindingOwnerAvailable === false) ? route : null;

const wrapThreadInspection = (
  resolveRoute: SlackConversationBindingRouteParams["resolveRoute"],
  inspection?: ConversationBindingInspection,
): SlackConversationBindingRouteParams["resolveRoute"] =>
  inspection
    ? (s) => inspectRuntimeConversationBindingRoute({ route: resolveRoute(s), inspection }).route
    : resolveRoute;

export function resolveSlackConversationBindingRoute(
  params: SlackConversationBindingRouteParams & {
    inspections: NonNullable<SlackConversationBindingRouteParams["inspections"]>;
  },
) {
  if (!params.bindingsEnabled) {
    return applySlackConfiguredBindingRoute(params, resolveUnboundSlackRoute(params));
  }
  let baseRuntimeRoute: RuntimeConversationBindingRouteResult | undefined;
  const resolveBase = (inspection?: ConversationBindingInspection) =>
    (baseRuntimeRoute ??= inspectRuntimeConversationBindingRoute({
      resolveRoute: wrapThreadInspection(params.resolveRoute, inspection),
      inspection: params.inspections.base,
    }));
  const boundThread = params.runtimeBindingThreadId
    ? inspectRuntimeConversationBindingRoute({
        resolveRoute: (s) =>
          s.bindingRecord || !s.bindingOwnerAvailable
            ? params.resolveRoute(s)
            : resolveBase(s.inspection).route,
        inspection: params.inspections.thread,
      })
    : null;
  return applySlackConfiguredBindingRoute(
    params,
    selectBoundThreadRoute(boundThread) ?? resolveBase(),
  );
}

export async function resolveSlackConversationBindingRouteAsync(
  params: Omit<SlackConversationBindingRouteParams, "inspections">,
) {
  if (!params.bindingsEnabled) {
    return applySlackConfiguredBindingRoute(params, resolveUnboundSlackRoute(params));
  }
  const base = {
    channel: "slack" as const,
    accountId: params.accountId,
    conversationId: params.baseConversationId,
  };
  let baseRuntimeRoute: Promise<RuntimeConversationBindingRouteResult> | undefined;
  const resolveBase = (inspection?: ConversationBindingInspection) =>
    (baseRuntimeRoute ??= resolveRuntimeConversationBindingRouteAsync({
      resolveRoute: wrapThreadInspection(params.resolveRoute, inspection),
      touchBinding: params.touchBinding,
      conversation: base,
    }));
  const boundThread = params.runtimeBindingThreadId
    ? await resolveRuntimeConversationBindingRouteAsync({
        resolveRoute: async (s) =>
          s.bindingRecord || !s.bindingOwnerAvailable
            ? params.resolveRoute(s)
            : (await resolveBase(s.inspection)).route,
        touchBinding: params.touchBinding,
        conversation: {
          ...base,
          conversationId: params.runtimeBindingThreadId,
          parentConversationId: params.baseConversationId,
        },
      })
    : null;
  return applySlackConfiguredBindingRoute(
    params,
    selectBoundThreadRoute(boundThread) ?? (await resolveBase()),
  );
}

function resolveUnboundSlackRoute(
  params: SlackConversationBindingRouteParams,
): RuntimeConversationBindingRouteResult {
  return {
    bindingOwnerAvailable: true,
    route: params.resolveRoute({
      inspection: { status: "available", binding: null },
      bindingOwnerAvailable: true,
      bindingRecord: null,
    }),
    bindingRecord: null,
    boundSessionKey: undefined,
  };
}

function applySlackConfiguredBindingRoute(
  params: SlackConversationBindingRouteParams,
  runtimeRoute: RuntimeConversationBindingRouteResult,
) {
  const configuredRoute =
    params.bindingsEnabled && !runtimeRoute.boundSessionKey && !runtimeRoute.bindingRecord
      ? resolveConfiguredBindingRoute({
          cfg: params.cfg,
          route: runtimeRoute.route,
          conversation: {
            channel: "slack",
            accountId: params.accountId,
            conversationId: params.baseConversationId,
          },
        })
      : null;
  return {
    runtimeRoute,
    configuredRoute,
    route: runtimeRoute.boundSessionKey
      ? runtimeRoute.route
      : (configuredRoute?.route ?? runtimeRoute.route),
  };
}
