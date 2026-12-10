import type { ChannelGroupContext } from "openclaw/plugin-sdk/channel-contract";
import {
  resolveScopeKeyCaseInsensitive,
  resolveScopeRequireMention,
  resolveScopeToolsPolicy,
  type GroupToolPolicyBySenderConfig,
  type GroupToolPolicyConfig,
  type ScopeTree,
} from "openclaw/plugin-sdk/channel-policy";
import type { IrcChannelConfig } from "./types.js";

// Zod infers optional sender entries; the shared sender matcher needs defined policies.
// Cache by identity so the core compiled-policy cache keeps hitting across turns.
const definedToolsBySenderCache = new WeakMap<object, GroupToolPolicyBySenderConfig>();

function definedToolsBySender(
  toolsBySender: IrcChannelConfig["toolsBySender"],
): GroupToolPolicyBySenderConfig | undefined {
  if (!toolsBySender) {
    return undefined;
  }
  let defined = definedToolsBySenderCache.get(toolsBySender);
  if (!defined) {
    defined = {};
    for (const [key, policy] of Object.entries(toolsBySender)) {
      if (policy) {
        defined[key] = policy;
      }
    }
    definedToolsBySenderCache.set(toolsBySender, defined);
  }
  return defined;
}

function resolveIrcGroupScope(params: {
  groups?: Record<string, IrcChannelConfig>;
  target: string;
}) {
  const { "*": wildcard, ...groups } = params.groups ?? {};
  // toolsBySender must be projected: the plugin policy outranks the core fallback,
  // so omitting it here would silently drop the documented per-sender rules.
  const project = (entry: IrcChannelConfig) => ({
    requireMention: entry.requireMention,
    tools: entry.tools,
    toolsBySender: definedToolsBySender(entry.toolsBySender),
  });
  const tree: ScopeTree = {
    defaults: wildcard ? project(wildcard) : undefined,
    scopes: Object.fromEntries(Object.entries(groups).map(([key, entry]) => [key, project(entry)])),
  };
  // Legacy IRC matching checks exact keys before case-insensitive keys;
  // the canonical helper preserves that order.
  const key = resolveScopeKeyCaseInsensitive(tree, params.target);
  return { tree, path: key ? [key] : [] };
}

export function resolveIrcGroupMatch(params: {
  groups?: Record<string, IrcChannelConfig>;
  target: string;
}) {
  const { path } = resolveIrcGroupScope(params);
  const key = path[0];
  const groupConfig = key ? params.groups?.[key] : undefined;
  const wildcardConfig = params.groups?.["*"];
  return {
    allowed: Boolean(groupConfig ?? wildcardConfig),
    groupConfig,
    wildcardConfig,
    hasConfiguredGroups: Object.keys(params.groups ?? {}).length > 0,
  };
}

export function resolveIrcGroupRequireMention(params: {
  groups?: Record<string, IrcChannelConfig>;
  target: string;
}): boolean {
  const { tree, path } = resolveIrcGroupScope(params);
  return resolveScopeRequireMention({ tree, path });
}

export function resolveIrcGroupToolPolicy(
  params: {
    groups?: Record<string, IrcChannelConfig>;
    target: string;
  } & Pick<
    ChannelGroupContext,
    "senderPolicyMode" | "senderId" | "senderName" | "senderUsername" | "senderE164"
  >,
): GroupToolPolicyConfig | undefined {
  const { tree, path } = resolveIrcGroupScope(params);
  return resolveScopeToolsPolicy({
    tree,
    path,
    // Channel-prefixed sender keys (channel:irc:<id>) matched through the core resolver before.
    messageProvider: "irc",
    senderPolicyMode: params.senderPolicyMode,
    senderId: params.senderId,
    senderName: params.senderName,
    senderUsername: params.senderUsername,
    senderE164: params.senderE164,
  });
}
