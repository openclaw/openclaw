/**
 * Resolves sandbox tool policies for agents, providers, sub-agents, and group
 * sessions. Keeps runtime tool filtering tied to canonical config, session
 * provenance, and inherited sub-agent capabilities.
 */
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import {
  normalizeUniqueSingleOrTrimmedStringList,
  uniqueStrings,
} from "@openclaw/normalization-core/string-normalization";
import { getLoadedChannelPlugin } from "../channels/plugins/index.js";
import { getLoadedChannelPluginEntryById } from "../channels/plugins/registry-loaded.js";
import { resolveSessionConversation } from "../channels/plugins/session-conversation.js";
import { resolveChannelGroupToolsPolicy } from "../config/group-policy.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { AgentToolsConfig } from "../config/types.tools.js";
import { logWarn } from "../logger.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { DEFAULT_ACCOUNT_ID, normalizeAccountId } from "../routing/account-id.js";
import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import {
  parseRawSessionConversationRef,
  parseThreadSessionSuffix,
} from "../sessions/session-key-utils.js";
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
import {
  resolveProviderToolPolicy,
  resolveProviderToolPolicyEntry,
} from "./provider-tool-policy.js";
import type { ConversationRestrictionFacts } from "./requester-origin.js";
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

/**
 * Default hard denies for hidden sub-agents regardless of depth. Visible spawned
 * sessions are interactive and skip these defaults.
 */
const SUBAGENT_TOOL_DENY_ALWAYS = [
  // System admin - dangerous from subagent
  "gateway",
  "agents_list",
  "openclaw",
  // Status/scheduling - main agent coordinates
  "session_status",
  "progress_card",
  // Direct user/session sends - subagents communicate through announce chain
  "message",
  "sessions_send",
  "conversations_list",
  "conversations_send",
  "conversations_turn",
];

/**
 * Tools that only make sense for orchestrator sub-agents that can spawn children.
 * Visible spawned sessions keep them; spawn admission still enforces depth and child caps.
 */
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
  // Operator-configured sub-agent policy applies to every spawned session; the
  // built-in defaults only constrain hidden delegated workers.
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

// The channel owns any topic or sender scope encoded in the id; scoped sessions
// inherit the policies of every parent conversation it reports.
function resolveScopedGroupIds(channel: string, kind: "group" | "channel", rawId: string) {
  const resolved = resolveSessionConversation({ channel, kind, rawId });
  return normalizeUniqueSingleOrTrimmedStringList([
    rawId,
    resolved?.id,
    // Parents are ordered narrowest first (topic before group); the first matching
    // policy wins, so the base conversation must come last.
    ...(resolved?.parentConversationCandidates ?? []),
    resolved?.baseConversationId,
  ]);
}

function resolveGroupContextFromSessionKey(sessionKey?: string | null): {
  channel?: string;
  groupIds?: string[];
} {
  const raw = (sessionKey ?? "").trim();
  if (!raw) {
    return {};
  }
  const { baseSessionKey, threadId } = parseThreadSessionSuffix(raw);
  const conversationKey = threadId ? baseSessionKey : raw;
  const conversation = parseRawSessionConversationRef(conversationKey);
  if (conversation) {
    return {
      channel: conversation.channel,
      groupIds: resolveScopedGroupIds(conversation.channel, conversation.kind, conversation.rawId),
    };
  }
  const parts = (conversationKey ?? raw).split(":").filter(Boolean);
  let body = parts[0] === "agent" ? parts.slice(2) : parts;
  if (body[0] === "subagent") {
    body = body.slice(1);
  }
  if (body.length < 3) {
    return {};
  }
  const [channel, kind, ...rest] = body;
  if (kind !== "group" && kind !== "channel") {
    return {};
  }
  const groupId = rest.join(":").trim();
  if (!groupId) {
    return {};
  }
  const normalizedChannel = normalizeLowercaseStringOrEmpty(channel);
  return {
    channel: normalizedChannel,
    groupIds: resolveScopedGroupIds(normalizedChannel, kind, groupId),
  };
}

type GroupToolPolicyContext = ReturnType<typeof resolveGroupContextFromSessionKey>;

function resolveTrustedGroupIdFromContexts(params: {
  groupId?: string | null;
  sessionContext: GroupToolPolicyContext;
  spawnedContext: GroupToolPolicyContext;
}): {
  groupId: string | null | undefined;
  dropped: boolean;
} {
  const callerGroupId = (params.groupId ?? "").trim();
  if (!callerGroupId) {
    return { groupId: params.groupId, dropped: false };
  }
  const trustedGroupIds = normalizeUniqueSingleOrTrimmedStringList([
    ...(params.sessionContext.groupIds ?? []),
    ...(params.spawnedContext.groupIds ?? []),
  ]);
  // Fail closed when no server-derived session/spawn context can vouch for the
  // caller group id. Non-group sessions must not opt into group-scoped tool
  // policy by supplying an arbitrary groupId.
  if (trustedGroupIds.includes(callerGroupId)) {
    return { groupId: params.groupId, dropped: false };
  }
  return { groupId: null, dropped: true };
}

/** Validate caller-supplied group ids against server-derived session context. */
export function resolveTrustedGroupId(params: {
  groupId?: string | null;
  sessionKey?: string | null;
  spawnedBy?: string | null;
}): {
  groupId: string | null | undefined;
  dropped: boolean;
} {
  return resolveTrustedGroupIdFromContexts({
    groupId: params.groupId,
    sessionContext: resolveGroupContextFromSessionKey(params.sessionKey),
    spawnedContext: resolveGroupContextFromSessionKey(params.spawnedBy),
  });
}

function profileAllowsGatewayManagementActions(profile?: string, alsoAllow?: string[]): boolean {
  const policy = resolveToolProfilePolicy(profile);
  if (!policy?.allow || policy.allow.includes("*")) {
    return true;
  }
  // Limited profiles expose maintenance only, unless they explicitly grant the gateway tool.
  const allow = normalizeUniqueSingleOrTrimmedStringList(alsoAllow);
  return allow.length > 0 && createToolPolicyMatcher({ allow })("gateway");
}

/** Detect removed implicit grants for migration warnings only. */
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
  // Shipped pre-roster SDK inputs allowed this raw defaults shape. Runtime-loaded
  // configs materialize main, but direct SDK callers still need its deny policy.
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
  // A new agent list shadows the inherited list. Omit the append recipe when
  // it would silently discard inherited grants, or conflict with tools.allow.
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
      // Provider-specific repairs need to preserve both inherited provider
      // settings and the base profile; leave those to the detailed sources.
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
    sources,
    profiles,
    globalPolicy: pickSandboxToolPolicy(globalTools),
    globalProviderPolicy: pickSandboxToolPolicy(providerPolicy),
    agentPolicy,
    agentProviderPolicy: pickSandboxToolPolicy(agentProviderPolicy),
    profile,
    providerProfile: agentProviderPolicy?.profile ?? providerPolicy?.profile,
    // alsoAllow is applied at the profile stage to avoid early filtering.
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

  // Recommend removed implicit grants only when adding them to the profile
  // can work: every other static policy layer must permit the tool.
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

/** Tool-building callers must stop before exposing a surface with unavailable authority. */
export function resolveGroupToolPolicy(params: {
  config?: OpenClawConfig;
  sessionKey?: string;
  spawnedBy?: string | null;
  messageProvider?: string;
  groupId?: string | null;
  groupChannel?: string | null;
  groupSpace?: string | null;
  accountId?: string | null;
  /** Scheduled authority must not fall back from a removed named account. */
  requireConfiguredAccount?: boolean;
  senderPolicyMode?: "always" | "never";
  senderId?: string | null;
  senderName?: string | null;
  senderUsername?: string | null;
  senderE164?: string | null;
}): SandboxToolPolicy | undefined {
  if (!params.config) {
    return undefined;
  }
  const sessionContext = resolveGroupContextFromSessionKey(params.sessionKey);
  const spawnedContext = resolveGroupContextFromSessionKey(params.spawnedBy);
  const trustedGroup = resolveTrustedGroupIdFromContexts({
    groupId: params.groupId,
    sessionContext,
    spawnedContext,
  });
  // Keep server-derived ids first so a caller cannot use a trusted parent
  // candidate to skip a more-specific session group policy.
  const channelRaw = sessionContext.channel ?? spawnedContext.channel ?? params.messageProvider;
  const channel = normalizeMessageChannel(channelRaw);
  const trustedGroupId = trustedGroup.groupId?.trim();
  const groupIds = normalizeUniqueSingleOrTrimmedStringList([
    ...(sessionContext.groupIds ?? []),
    ...(spawnedContext.groupIds ?? []),
    ...(trustedGroupId && channel ? resolveScopedGroupIds(channel, "group", trustedGroupId) : []),
    trustedGroupId,
  ]);
  return resolveGroupToolPolicyCandidates(params, {
    channel,
    groupIds,
    groupChannel: trustedGroup.dropped ? null : params.groupChannel,
    groupSpace: trustedGroup.dropped ? null : params.groupSpace,
  });
}

/** The caller intersects this result; these selectors never confer requester authority. */
export function resolveConversationRestrictionToolPolicy(
  config: OpenClawConfig | undefined,
  facts: ConversationRestrictionFacts,
): SandboxToolPolicy | undefined {
  if (!config) {
    return undefined;
  }
  return resolveGroupToolPolicyCandidates(
    { config, accountId: facts.accountId, senderPolicyMode: "always" },
    {
      channel: normalizeMessageChannel(facts.messageProvider),
      groupIds: [facts.groupId],
      groupChannel: facts.groupChannel,
      groupSpace: facts.groupSpace,
      groupIsThread: facts.groupIsThread,
      parentGroupId: facts.parentGroupId,
      parentGroupChannel: facts.parentGroupChannel,
    },
  );
}

function resolveGroupToolPolicyCandidates(
  params: Parameters<typeof resolveGroupToolPolicy>[0] & { config?: OpenClawConfig },
  selected: {
    channel?: string;
    groupIds: string[];
    groupChannel?: string | null;
    groupSpace?: string | null;
    groupIsThread?: boolean;
    parentGroupId?: string;
    parentGroupChannel?: string;
  },
): SandboxToolPolicy | undefined {
  if (!params.config) {
    return undefined;
  }
  const { channel, groupIds } = selected;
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
    // Plugin lookup failure leaves the canonical config policy fallback in charge.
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
  for (const groupId of groupIds) {
    const toolsConfig = plugin?.groups?.resolveToolPolicy?.({
      cfg: params.config,
      groupId,
      groupChannel: selected.groupChannel,
      groupSpace: selected.groupSpace,
      groupIsThread: selected.groupIsThread,
      parentGroupId: selected.parentGroupId,
      parentGroupChannel: selected.parentGroupChannel,
      accountId,
      senderPolicyMode: params.senderPolicyMode,
      senderId: params.senderId,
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
    groupId: groupIds[0],
    groupIdCandidates: groupIds.slice(1),
    accountId,
    senderPolicyMode: params.senderPolicyMode,
    senderId: params.senderId,
    senderName: params.senderName,
    senderUsername: params.senderUsername,
    senderE164: params.senderE164,
  });
  return pickSandboxToolPolicy(configTools);
}
