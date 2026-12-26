import {
  normalizeUniqueSingleOrTrimmedStringList,
  uniqueStrings,
} from "@openclaw/normalization-core/string-normalization";
import { getLoadedChannelPlugin } from "../channels/plugins/index.js";
import { getLoadedChannelPluginEntryById } from "../channels/plugins/registry-loaded.js";
import { resolveSessionConversation } from "../channels/plugins/session-conversation.js";
import { resolveChannelGroups } from "../config/channel-groups.js";
import { resolveChannelGroupToolsPolicy } from "../config/group-policy.js";
import type { SessionConversationScope } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { AgentToolsConfig } from "../config/types.tools.js";
import { logWarn } from "../logger.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { DEFAULT_ACCOUNT_ID, normalizeAccountId } from "../routing/account-id.js";
import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import { resolveSessionKeyConversationScope } from "../sessions/session-conversation-scope.js";
import { normalizeSessionPeerId } from "../sessions/session-key-utils.js";
import { formatConcreteConfigPath } from "../shared/dot-path.js";
import {
  markFrozenTemplateToolAllowPolicy,
  resolveTemplateToolPolicyConsent,
} from "../templates/tool-policy-runtime.js";
import { normalizeMessageChannel } from "../utils/message-channel.js";
import { hasAgentRosterProperty } from "./agent-scope-config.js";
import {
  listAgentEntriesWithSource,
  resolveAgentConfig,
  resolveSessionAgentIds,
} from "./agent-scope.js";
import { canDelegateToolAllowlist } from "./delegated-tool-policy.js";
import {
  resolveProviderToolPolicy,
  resolveProviderToolPolicyEntry,
} from "./provider-tool-policy.js";
import { pickSandboxToolPolicy } from "./sandbox-tool-policy.js";
import { resolveSandboxToolPolicyForAgent } from "./sandbox/tool-policy.js";
import type { SandboxToolPolicy } from "./sandbox/types.js";
import {
  isVisibleSpawnedSession,
  resolveSubagentCapabilityStore,
  resolveStoredSubagentInheritedToolAllowlist,
  resolveStoredSubagentInheritedToolDenylist,
  resolveStoredSubagentCapabilities,
  type SessionCapabilityStore,
} from "./subagents/spawn/subagent-capabilities.js";
import { createToolPolicyMatcher } from "./tool-policy-match.js";
import type { ConfiguredToolPolicySources } from "./tool-policy-pipeline.js";
import { mergeAlsoAllowPolicy, resolveToolProfilePolicy } from "./tool-policy.js";
import { AUTOMATIONS_TOOL_NAME } from "./tools/automations-tool-name.js";

export { resolveProviderToolPolicy };

const SUBAGENT_TOOL_DENY_ALWAYS = [
  "gateway",
  "agents_list",
  "openclaw",
  "session_status",
  "progress_card",
  "message",
  "sessions_send",
  "conversations_list",
  "conversations_send",
  "conversations_turn",
];

const SUBAGENT_TOOL_DENY_LEAF = [
  "subagents",
  "sessions_list",
  "sessions_history",
  "sessions_search",
  "sessions_spawn",
];

export function resolveSubagentToolPolicyForSession(
  cfg: OpenClawConfig | undefined,
  sessionKey: string,
  opts?: {
    store?: SessionCapabilityStore;
    personalAutomations?: boolean;
  },
): SandboxToolPolicy {
  const configured = cfg?.tools?.subagents?.tools;
  const store = resolveSubagentCapabilityStore(sessionKey, {
    cfg,
    store: opts?.store,
  });
  const allow = configured?.allow;
  const alsoAllow = configured?.alsoAllow;
  const visibleSpawn = isVisibleSpawnedSession(sessionKey, { cfg, store });
  const leaf =
    !visibleSpawn && resolveStoredSubagentCapabilities(sessionKey, { cfg, store }).role === "leaf";
  const deny = [
    ...(visibleSpawn ? [] : SUBAGENT_TOOL_DENY_ALWAYS),
    ...(!visibleSpawn && !opts?.personalAutomations ? [AUTOMATIONS_TOOL_NAME] : []),
    ...(leaf ? SUBAGENT_TOOL_DENY_LEAF : []),
    ...(configured?.deny ?? []),
  ];
  const mergedAllow = allow && alsoAllow ? uniqueStrings([...allow, ...alsoAllow]) : allow;
  return { allow: mergedAllow, deny };
}

export function resolveInheritedToolPolicyForSession(
  cfg: OpenClawConfig | undefined,
  sessionKey: string | undefined | null,
  opts?: {
    store?: SessionCapabilityStore;
  },
): SandboxToolPolicy | undefined {
  const inheritedToolAllow = resolveStoredSubagentInheritedToolAllowlist(sessionKey, {
    cfg,
    store: opts?.store,
  });
  const inheritedToolDeny = resolveStoredSubagentInheritedToolDenylist(sessionKey, {
    cfg,
    store: opts?.store,
  });
  if (inheritedToolAllow.length === 0 && inheritedToolDeny.length === 0) {
    return undefined;
  }
  return {
    ...(inheritedToolAllow.length > 0 ? { allow: inheritedToolAllow } : {}),
    ...(inheritedToolDeny.length > 0 ? { deny: inheritedToolDeny } : {}),
  };
}

export function resolveConfiguredToolPolicies(params: {
  cfg: OpenClawConfig;
  agentTools?: AgentToolsConfig;
  sandboxMode?: "off" | "non-main" | "all";
  agentId?: string | null;
  extraPolicies?: readonly (SandboxToolPolicy | undefined)[];
}): SandboxToolPolicy[] {
  const profile = params.agentTools?.profile ?? params.cfg.tools?.profile;
  const profileAlsoAllow = params.agentTools?.alsoAllow ?? params.cfg.tools?.alsoAllow;
  const profilePolicy = mergeAlsoAllowPolicy(resolveToolProfilePolicy(profile), profileAlsoAllow);
  const policies = [
    profilePolicy,
    pickSandboxToolPolicy(params.cfg.tools),
    pickSandboxToolPolicy(params.agentTools),
    ...(params.extraPolicies ?? []),
  ].filter((policy): policy is SandboxToolPolicy => Boolean(policy));

  if (params.sandboxMode === "all") {
    policies.push(resolveSandboxToolPolicyForAgent(params.cfg, params.agentId ?? undefined));
  }

  return policies;
}

function resolveScopedGroupIds(channel: string, kind: "group" | "channel", rawId: string) {
  const resolved = resolveSessionConversation({ channel, kind, rawId });
  return normalizeUniqueSingleOrTrimmedStringList([
    rawId,
    resolved?.id,
    ...(resolved?.parentConversationCandidates ?? []),
    resolved?.baseConversationId,
  ]);
}

function resolveGroupContext(scope: SessionConversationScope | undefined): {
  channel?: string;
  groupIds?: string[];
} {
  return scope
    ? {
        channel: scope.channel,
        groupIds: resolveScopedGroupIds(scope.channel, scope.kind, scope.id),
      }
    : {};
}

function resolveGroupContextFromSessionKey(sessionKey?: string | null) {
  return resolveGroupContext(resolveSessionKeyConversationScope(sessionKey));
}

export function resolveTrustedGroupId(params: {
  groupId?: string | null;
  sessionKey?: string | null;
  spawnedBy?: string | null;
}): {
  groupId: string | null | undefined;
  dropped: boolean;
} {
  const callerGroupId = (params.groupId ?? "").trim();
  if (!callerGroupId) {
    return { groupId: params.groupId, dropped: false };
  }
  const trustedGroupIds = [
    ...(resolveGroupContextFromSessionKey(params.sessionKey).groupIds ?? []),
    ...(resolveGroupContextFromSessionKey(params.spawnedBy).groupIds ?? []),
  ];
  return trustedGroupIds.includes(callerGroupId)
    ? { groupId: params.groupId, dropped: false }
    : { groupId: null, dropped: true };
}

function profileAllowsGatewayManagementActions(profile?: string, alsoAllow?: string[]): boolean {
  const policy = resolveToolProfilePolicy(profile);
  if (!policy?.allow || policy.allow.includes("*")) {
    return true;
  }
  const allow = normalizeUniqueSingleOrTrimmedStringList(alsoAllow);
  return allow.length > 0 && createToolPolicyMatcher({ allow })("gateway");
}

function detectImplicitProfileGrants(params: {
  globalTools?: OpenClawConfig["tools"];
  agentTools?: AgentToolsConfig;
  includeGlobalSections: boolean;
}): Array<{ section: string; grants: string[] }> {
  return [
    { section: "exec" as const, grants: ["exec", "process"] },
    { section: "fs" as const, grants: ["read", "write", "edit"] },
  ]
    .filter(
      ({ section }) =>
        params.agentTools?.[section] != null ||
        (params.includeGlobalSections && params.globalTools?.[section] != null),
    )
    .map(({ section, grants }) => ({ section: `tools.${section}`, grants }));
}

export function resolveEffectiveToolPolicy(params: {
  config?: OpenClawConfig;
  sessionKey?: string;
  agentId?: string;
  modelProvider?: string;
  modelId?: string;
}) {
  const explicitAgentId = params.agentId?.trim() ? normalizeAgentId(params.agentId) : undefined;
  const agentEntries = params.config ? listAgentEntriesWithSource(params.config) : [];
  const canResolveConfiguredAgent =
    params.config && (!hasAgentRosterProperty(params.config) || agentEntries.length > 0);
  const agentId = canResolveConfiguredAgent
    ? resolveSessionAgentIds({
        config: params.config,
        agentId: explicitAgentId,
        sessionKey: params.sessionKey,
      }).sessionAgentId
    : (explicitAgentId ?? parseAgentSessionKey(params.sessionKey)?.agentId);
  const agentConfig =
    params.config && agentId ? resolveAgentConfig(params.config, agentId) : undefined;
  const implicitDefaultTools = params.config
    ? (params.config.agents?.defaults as { tools?: AgentToolsConfig } | undefined)?.tools
    : undefined;
  const agentTools =
    agentConfig?.tools ??
    (params.config && !hasAgentRosterProperty(params.config) ? implicitDefaultTools : undefined);
  const globalTools = params.config?.tools;

  const profile = agentTools?.profile ?? globalTools?.profile;
  const profileSource = agentTools?.profile ? "agent" : globalTools?.profile ? "global" : undefined;
  const providerEntry = resolveProviderToolPolicyEntry({
    byProvider: globalTools?.byProvider,
    modelProvider: params.modelProvider,
    modelId: params.modelId,
  });
  const agentProviderEntry = resolveProviderToolPolicyEntry({
    byProvider: agentTools?.byProvider,
    modelProvider: params.modelProvider,
    modelId: params.modelId,
  });
  const providerPolicy = providerEntry?.policy;
  const agentProviderPolicy = agentProviderEntry?.policy;
  const agentSource = agentEntries.find(
    ({ entry }) => normalizeAgentId(entry.id) === agentId,
  )?.source;
  const agentToolsPath = agentSource
    ? formatConcreteConfigPath([
        "agents",
        agentSource.kind,
        agentSource.kind === "entries" ? agentSource.key : agentSource.index,
        "tools",
      ])
    : params.config &&
        !hasAgentRosterProperty(params.config) &&
        !agentConfig?.tools &&
        implicitDefaultTools
      ? "agents.defaults.tools"
      : `agents.entries.${agentId}.tools`;
  const providerPath = providerEntry
    ? `tools.byProvider[${JSON.stringify(providerEntry.key)}]`
    : undefined;
  const agentProviderPath = agentProviderEntry
    ? `${agentToolsPath}.byProvider[${JSON.stringify(agentProviderEntry.key)}]`
    : undefined;
  const providerProfilePath = agentProviderPolicy?.profile ? agentProviderPath : providerPath;
  const profileAlsoAllowPath =
    !agentTools?.allow && (agentTools?.alsoAllow || !globalTools?.alsoAllow?.length)
      ? `${agentToolsPath}.alsoAllow`
      : undefined;
  const sources: ConfiguredToolPolicySources = {
    profile: {
      kind: "profile",
      path: profileSource === "agent" ? `${agentToolsPath}.profile` : "tools.profile",
      profile,
      alsoAllowPath: profileAlsoAllowPath,
    },
    providerProfile: {
      kind: "profile",
      path: providerProfilePath ? `${providerProfilePath}.profile` : undefined,
      profile: agentProviderPolicy?.profile ?? providerPolicy?.profile,
    },
    global: { kind: "config", path: "tools" },
    globalProvider: { kind: "config", path: providerPath },
    agent: { kind: "config", path: agentToolsPath },
    agentProvider: { kind: "config", path: agentProviderPath },
  };
  const profiles = (
    [
      [globalTools, "tools", !agentTools?.profile],
      [agentTools, agentToolsPath, true],
      [providerPolicy, providerPath, !agentProviderPolicy?.profile],
      [agentProviderPolicy, agentProviderPath, true],
    ] as const
  ).flatMap(([tools, path, active]) =>
    tools?.profile && path ? [{ profile: tools.profile, source: `${path}.profile`, active }] : [],
  );
  const explicitProfileAlsoAllow = agentTools?.alsoAllow ?? globalTools?.alsoAllow;
  const agentPolicy = pickSandboxToolPolicy(agentTools);
  const templateToolPolicyConsent = resolveTemplateToolPolicyConsent({
    agentTools,
    agentId,
    profile,
    ownsProfile: profileSource === "agent",
    hasAgentAllowlist: (agentPolicy?.allow?.length ?? 0) > 0,
  });
  if (templateToolPolicyConsent.frozen) {
    markFrozenTemplateToolAllowPolicy(agentPolicy);
  }

  const effectivePolicy = {
    agentId,
    delegateToolAllowlist: canDelegateToolAllowlist(agentConfig?.subagents),
    sources,
    profiles,
    globalPolicy: pickSandboxToolPolicy(globalTools),
    globalProviderPolicy: pickSandboxToolPolicy(providerPolicy),
    agentPolicy,
    agentProviderPolicy: pickSandboxToolPolicy(agentProviderPolicy),
    profile,
    providerProfile: agentProviderPolicy?.profile ?? providerPolicy?.profile,
    profileAlsoAllow: explicitProfileAlsoAllow
      ? uniqueStrings(explicitProfileAlsoAllow)
      : undefined,
    providerProfileAlsoAllow: agentProviderPolicy?.alsoAllow ?? providerPolicy?.alsoAllow,
  };

  const gatewayManagementActionsAllowed =
    profileAllowsGatewayManagementActions(profile, effectivePolicy.profileAlsoAllow) &&
    profileAllowsGatewayManagementActions(
      effectivePolicy.providerProfile,
      effectivePolicy.providerProfileAlsoAllow,
    );

  if (profile) {
    const implicitGrants = detectImplicitProfileGrants({
      globalTools,
      agentTools,
      includeGlobalSections: profileSource === "global",
    });
    if (implicitGrants.length > 0) {
      const profilePolicy = mergeAlsoAllowPolicy(
        resolveToolProfilePolicy(profile),
        explicitProfileAlsoAllow,
      );
      const matchesProfile = createToolPolicyMatcher(profilePolicy);
      const restrictionMatchers = [
        effectivePolicy.globalPolicy,
        effectivePolicy.globalProviderPolicy,
        effectivePolicy.agentPolicy,
        effectivePolicy.agentProviderPolicy,
        mergeAlsoAllowPolicy(
          resolveToolProfilePolicy(effectivePolicy.providerProfile),
          effectivePolicy.providerProfileAlsoAllow,
        ),
      ].map((policy) => createToolPolicyMatcher(policy));
      const uncoveredEntries = implicitGrants
        .map((entry) => ({
          section: entry.section,
          grants: entry.grants.filter(
            (toolName) =>
              !matchesProfile(toolName) &&
              restrictionMatchers.every((matches) => matches(toolName)),
          ),
        }))
        .filter((entry) => entry.grants.length > 0);
      const uncovered = uncoveredEntries.flatMap((entry) => entry.grants);
      if (uncovered.length > 0) {
        logWarn(
          `tools policy: profile "${profile}"${agentId ? ` (agent "${agentId}")` : ""} has ` +
            `configured tool sections (${uncoveredEntries.map((entry) => entry.section).join(" / ")}) that no longer implicitly widen ` +
            `the profile. Add alsoAllow: [${uncovered.map((toolName) => `"${toolName}"`).join(", ")}] ` +
            `explicitly if these tools should be available. See #47487.`,
        );
      }
    }
  }

  return { ...effectivePolicy, gatewayManagementActionsAllowed };
}

function scheduledAccountStatus(
  plugin: ReturnType<typeof getLoadedChannelPlugin> | null,
  config: OpenClawConfig,
  accountId: string,
) {
  if (plugin === null) {
    return "lookup failed";
  }
  try {
    const matchesAccount = (id: string) => normalizeAccountId(id) === accountId;
    if (plugin?.config.listAccountIds(config).some(matchesAccount) === true) {
      return "account listed";
    }
    return plugin ? "account not listed" : "plugin not loaded";
  } catch {
    return "account list unreadable";
  }
}

export function resolveGroupToolPolicy(params: {
  config?: OpenClawConfig;
  sessionKey?: string;
  spawnedBy?: string | null;
  messageProvider?: string;
  groupId?: string | null;
  /** Conversation ID as the channel sent it; session keys lowercase most group IDs. */
  conversationId?: string | null;
  groupParentId?: string | null;
  groupChannel?: string | null;
  groupSpace?: string | null;
  accountId?: string | null;
  requireConfiguredAccount?: boolean;
  senderPolicyMode?: "always" | "never";
  senderId?: string | null;
  senderAliases?: readonly string[];
  senderName?: string | null;
  senderUsername?: string | null;
  senderE164?: string | null;
  /** Room recorded on the session named by `sessionKey`; used only when neither that key nor the turn names a group. */
  conversationScope?: SessionConversationScope;
}): SandboxToolPolicy | undefined {
  if (!params.config) {
    return undefined;
  }
  const admittedGroupId = params.groupId?.trim();
  const sessionContext = resolveGroupContext(
    resolveSessionKeyConversationScope(params.sessionKey) ??
      (admittedGroupId ? undefined : params.conversationScope),
  );
  const spawnedContext = resolveGroupContextFromSessionKey(params.spawnedBy);
  const channelRaw = sessionContext.channel ?? spawnedContext.channel ?? params.messageProvider;
  const channel = normalizeMessageChannel(channelRaw);
  const groupIds = normalizeUniqueSingleOrTrimmedStringList([
    ...(sessionContext.groupIds ?? []),
    ...(spawnedContext.groupIds ?? []),
    ...(admittedGroupId && channel ? resolveScopedGroupIds(channel, "group", admittedGroupId) : []),
    admittedGroupId,
  ]);
  const accountId = normalizeAccountId(params.accountId);
  if (!channel) {
    if (params.requireConfiguredAccount && accountId !== DEFAULT_ACCOUNT_ID) {
      throw new Error(
        `Scheduled account "${accountId}" is unavailable: the job has no recorded creator channel, so its scheduled authority cannot be resolved. Re-save the job's tool cap from the creator's authenticated turn to record it, or recreate the automation from the intended account.`,
      );
    }
    return undefined;
  }
  let plugin;
  try {
    plugin = getLoadedChannelPlugin(channel);
  } catch {
    plugin = null;
  }
  if (params.requireConfiguredAccount && accountId !== DEFAULT_ACCOUNT_ID) {
    const processStatus = scheduledAccountStatus(plugin, params.config, accountId);
    if (processStatus !== "account listed") {
      let scopedStatus = "no scope";
      try {
        const scope = getPluginRuntimeGatewayRequestScope()?.pluginRegistry;
        if (scope) {
          const scopedPlugin = getLoadedChannelPluginEntryById(channel, scope)?.plugin;
          scopedStatus =
            scopedPlugin === plugin
              ? processStatus
              : scheduledAccountStatus(scopedPlugin, params.config, accountId);
        }
      } catch {
        scopedStatus = "lookup failed";
      }
      throw new Error(
        `Scheduled account "${accountId}" is unavailable on channel "${channel}". Process registry: ${processStatus}; scoped registry: ${scopedStatus}. Check that the channel plugin is loaded and the account is configured on that channel.`,
      );
    }
  }
  if (groupIds.length === 0) {
    return undefined;
  }
  const conversationId = params.conversationId?.trim() ?? "";
  const foldedId = normalizeSessionPeerId({ channel, peerKind: "group", peerId: conversationId });
  const groups = resolveChannelGroups(params.config, channel, accountId) ?? {};
  const channelGroups = params.config.channels?.[channel]?.groups ?? {};
  const spellings = new Set(
    [...Object.keys(groups), ...Object.keys(channelGroups)].filter(
      (id) => id.toLowerCase() === conversationId.toLowerCase(),
    ),
  );
  const useOriginalId = spellings.size === 1 && spellings.has(conversationId);
  const lookupIds = groupIds.map((id) => (useOriginalId && id === foldedId ? conversationId : id));
  for (const groupId of lookupIds) {
    const toolsConfig = plugin?.groups?.resolveToolPolicy?.({
      cfg: params.config,
      groupId,
      groupParentId: params.groupParentId,
      groupChannel: params.groupChannel,
      groupSpace: params.groupSpace,
      accountId,
      senderPolicyMode: params.senderPolicyMode,
      senderId: params.senderId,
      senderAliases: params.senderAliases,
      senderName: params.senderName,
      senderUsername: params.senderUsername,
      senderE164: params.senderE164,
    });
    const policy = pickSandboxToolPolicy(toolsConfig);
    if (policy) {
      return policy;
    }
  }
  const configTools = resolveChannelGroupToolsPolicy({
    cfg: params.config,
    channel,
    messageProvider: channel,
    groupId: lookupIds[0],
    groupIdCandidates: lookupIds.slice(1),
    accountId,
    senderPolicyMode: params.senderPolicyMode,
    senderId: params.senderId,
    senderAliases: params.senderAliases,
    senderName: params.senderName,
    senderUsername: params.senderUsername,
    senderE164: params.senderE164,
  });
  return pickSandboxToolPolicy(configTools);
}
