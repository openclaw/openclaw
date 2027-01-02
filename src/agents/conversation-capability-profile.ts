import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { getChannelPlugin } from "../channels/plugins/registry.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GroupToolPolicyConfig } from "../config/types.tools.js";
import { manifestToolPolicyNames } from "../plugins/manifest-tool-operations.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import type { RuntimePluginToolGrant } from "../plugins/runtime/tool-grant.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel-constants.js";
import { normalizeMessageChannel } from "../utils/message-channel-core.js";
import type { AdmittedRunOperatorAuthority } from "./admitted-run-context.js";
import { resolveEffectiveToolPolicy } from "./agent-tools.policy.js";
import type { DelegatedToolDenyFloor } from "./delegated-tool-policy.js";
import { normalizeInheritedToolDenylist } from "./inherited-tool-deny.js";
import { captureRequesterOrigin, type RequesterOrigin } from "./requester-origin.js";
import {
  isInternalOwnerRequester,
  isOwnerWebChatTurn,
  resolveRequesterToolPolicies,
} from "./requester-tool-policy.js";
import { pickSandboxToolPolicy } from "./sandbox-tool-policy.js";
import type { SandboxToolPolicy } from "./sandbox/types.js";
import {
  resolveScheduledToolCallerContext,
  type ScheduledToolPolicyContext,
} from "./scheduled-tool-policy.js";
import { resolveSessionPlacementSandboxToolPolicy } from "./session-placement-computer.js";
import type { TrustedSubagentCompletionHandoff } from "./subagents/announce/subagent-announce-handoff.js";
import type {
  PreparedSessionCapabilityEntry,
  SessionCapabilityStore,
} from "./subagents/spawn/subagent-capabilities.js";
import { withPreparedSessionCapabilityRead } from "./subagents/spawn/subagent-session-store.js";
import { createToolPolicyMatcher } from "./tool-policy-match.js";
import {
  collectExplicitAllowlist,
  collectExplicitDenylist,
  expandToolGroups,
  hasRestrictiveAllowPolicy,
  mergeAlsoAllowPolicy,
  readToolAllowlistIntersection,
  resolveToolProfilePolicy,
} from "./tool-policy.js";
import { prepareSandboxSessionTools } from "./tools/sessions-operator-authority.js";
import { resolveWorkspaceRoot } from "./workspace-dir.js";

export function resolveManifestToolProfileNames(
  snapshot: Pick<PluginMetadataSnapshot, "plugins"> | undefined,
  profile: string | undefined,
): string[] {
  if (!profile) {
    return [];
  }
  return uniqueStrings(
    (snapshot?.plugins ?? []).flatMap((plugin) =>
      (plugin.contracts?.tools ?? [])
        .filter((toolName) =>
          plugin.toolMetadata?.[toolName]?.profiles?.some((candidate) => candidate === profile),
        )
        .flatMap((name) => manifestToolPolicyNames(plugin, name)),
    ),
  );
}

export type ConversationCapabilityProfileParams = {
  pluginExecutionAuthority?: AdmittedRunOperatorAuthority;
  requesterOrigin?: RequesterOrigin;
  toolPolicyCeilingOrigin?: RequesterOrigin;
  operatorProfileId?: string;
  operatorAuthority?: AdmittedRunOperatorAuthority | null;
  conversationId?: string | null;
  chatType?: string;
  messageThreadId?: string | number | null;
  memberRoleIds?: readonly string[];
  config?: OpenClawConfig;
  sessionKey?: string;
  runSessionKey?: string;
  sandboxSessionKey?: string;
  preparedSessionEntry?: PreparedSessionCapabilityEntry;
  preparedSessionCapabilityStore?: SessionCapabilityStore;
  sessionId?: string;
  runId?: string;
  agentId?: string;
  agentAccountId?: string | null;
  messageProvider?: string | null;
  messageChannel?: string | null;
  conversationToolPolicy?: GroupToolPolicyConfig;
  groupId?: string | null;
  groupChannel?: string | null;
  groupSpace?: string | null;
  spawnedBy?: string | null;
  senderId?: string | null;
  senderName?: string | null;
  senderUsername?: string | null;
  senderE164?: string | null;
  senderIsOwner?: boolean;
  modelProvider?: string;
  modelId?: string;
  workspaceDir?: string;
  cwd?: string;
  spawnWorkspaceDir?: string;
  sandboxToolPolicy?: SandboxToolPolicy;
  runtimeToolAllowlist?: string[];
  inheritRuntimeToolAllowlist?: boolean;
  runtimePluginToolGrant?: RuntimePluginToolGrant;
  pluginMetadataSnapshot?: Pick<PluginMetadataSnapshot, "plugins">;
  inputProvenance?: InputProvenance;
  trustedInternalHandoff?: TrustedSubagentCompletionHandoff;
  scheduledToolPolicy?: ScheduledToolPolicyContext;
  scheduledOwnerSender?: ScheduledToolPolicyContext["ownerSender"];
};

export function resolveConversationQuestionInputMode(
  params: Pick<ConversationCapabilityProfileParams, "messageChannel" | "messageProvider">,
): "native" | "buttons" | "none" {
  const channel = normalizeMessageChannel(params.messageChannel ?? params.messageProvider);
  if (!channel || channel === INTERNAL_MESSAGE_CHANNEL) {
    return "native";
  }
  return getChannelPlugin(channel)?.agentPrompt?.questionInputMode ?? "none";
}

export function prepareConversationCapabilityProfile(params: ConversationCapabilityProfileParams) {
  return withPreparedSessionCapabilityRead(() => resolveConversationCapabilityProfile(params));
}

export function resolveConversationCapabilityPolicy(params: ConversationCapabilityProfileParams) {
  const messageProvider = params.messageProvider;
  const senderIsOwner = params.senderIsOwner;
  const effective = resolveEffectiveToolPolicy(params);
  const { policy: sandboxToolPolicy, renameOnly: sandboxSessionRenameOnly } =
    prepareSandboxSessionTools({
      policy: resolveSessionPlacementSandboxToolPolicy(params.sandboxToolPolicy, {
        runId: params.runId,
        agentId: effective.agentId,
      }),
      senderIsOwner,
      authority: params.operatorAuthority,
    });
  const isOwnerInternalSession = isInternalOwnerRequester(params);
  const subagentSessionKey = params.sandboxSessionKey ?? params.sessionKey;
  const callerContext = resolveScheduledToolCallerContext({
    scheduledToolPolicy: params.scheduledToolPolicy,
    channel: messageProvider ?? undefined,
  });
  const requesterPolicies = resolveRequesterToolPolicies({
    ...params,
    subagentSessionKey,
    scheduledOwnerSender: params.scheduledOwnerSender ?? params.scheduledToolPolicy?.ownerSender,
    agentId: effective.agentId,
    messageProvider: callerContext.local
      ? (messageProvider ?? params.messageChannel)
      : callerContext.channel,
    accountId: params.scheduledToolPolicy?.ownerAccountId ?? params.agentAccountId,
    senderPolicyMode: params.scheduledToolPolicy || isOwnerInternalSession ? "never" : "always",
    requesterIsOwner: isOwnerWebChatTurn(params),
    groupPolicySessionKey: params.scheduledToolPolicy?.ownerSessionKey,
    requireConfiguredGroupAccount: params.scheduledToolPolicy?.mode === "account",
    conversationPolicy: pickSandboxToolPolicy(params.conversationToolPolicy),
  });
  const {
    groupPolicy,
    senderPolicy,
    subagentPolicy,
    inheritedToolPolicy,
    sessionInheritedToolPolicy,
  } = requesterPolicies;
  const profilePolicy = mergeAlsoAllowPolicy(
    resolveToolProfilePolicy(effective.profile),
    resolveManifestToolProfileNames(params.pluginMetadataSnapshot, effective.profile),
  );
  const providerProfilePolicy = mergeAlsoAllowPolicy(
    resolveToolProfilePolicy(effective.providerProfile),
    resolveManifestToolProfileNames(params.pluginMetadataSnapshot, effective.providerProfile),
  );
  const configuredOverridePolicies = [
    effective.globalPolicy,
    effective.globalProviderPolicy,
    effective.agentPolicy,
    effective.agentProviderPolicy,
    groupPolicy,
    senderPolicy,
    sandboxToolPolicy,
    subagentPolicy,
  ];
  const runtimeToolPolicy = params.runtimeToolAllowlist
    ? { allow: params.runtimeToolAllowlist }
    : undefined;
  const runtimeToolPolicyForInheritance =
    params.inheritRuntimeToolAllowlist === true ? runtimeToolPolicy : undefined;
  const runtimeToolAlsoAllowlist = uniqueStrings(
    (params.runtimePluginToolGrant?.toolNames ?? []).map((entry) => entry.trim()).filter(Boolean),
  );
  const mergeRuntimeToolAlsoAllowlist = (configured?: string[]) => {
    const merged = uniqueStrings([...(configured ?? []), ...runtimeToolAlsoAllowlist]);
    return merged.length > 0 ? merged : undefined;
  };
  const explicitOverridePolicies = [...configuredOverridePolicies, runtimeToolPolicy];
  const explicitToolAllowlistPolicies = [
    profilePolicy,
    providerProfilePolicy,
    ...configuredOverridePolicies,
    sessionInheritedToolPolicy,
    runtimeToolPolicy,
  ];
  const inheritedToolPolicyForSpawn =
    requesterPolicies.inheritedToolPolicyForSpawn ?? inheritedToolPolicy;
  const inheritancePolicies = [
    profilePolicy,
    providerProfilePolicy,
    ...configuredOverridePolicies,
    inheritedToolPolicyForSpawn,
    runtimeToolPolicyForInheritance,
  ];

  return {
    ...effective,
    operatorAuthority: params.pluginExecutionAuthority,
    sessionKey: params.sessionKey,
    subagentSessionKey,
    profilePolicy,
    providerProfilePolicy,
    profileAlsoAllow: mergeRuntimeToolAlsoAllowlist(effective.profileAlsoAllow),
    providerProfileAlsoAllow: mergeRuntimeToolAlsoAllowlist(effective.providerProfileAlsoAllow),
    groupPolicy,
    senderPolicy,
    sandboxPolicy: sandboxToolPolicy,
    sandboxSessionRenameOnly,
    subagentPolicy,
    inheritedToolPolicy,
    sessionInheritedToolPolicy,
    inheritedToolPolicyForSpawn,
    delegatedToolPolicy: requesterPolicies.delegatedToolPolicy,
    inheritedToolPolicySource: requesterPolicies.inheritedToolPolicySource,
    inheritedToolPolicyScope: requesterPolicies.inheritedToolPolicyScope,
    delegated: requesterPolicies.delegated,
    requesterPolicySource: requesterPolicies.requesterPolicySource,
    runtimeToolPolicyForInheritance,
    inheritancePolicies,
    explicitToolAllowlist: collectExplicitAllowlist(explicitToolAllowlistPolicies),
    explicitToolOverrideAllowlist: collectExplicitAllowlist(explicitOverridePolicies),
    explicitToolDenylist: collectExplicitDenylist(explicitToolAllowlistPolicies),
    sessionToolDenylist: collectExplicitDenylist(
      explicitToolAllowlistPolicies.filter(
        (policy) => ![groupPolicy, senderPolicy, runtimeToolPolicy].includes(policy),
      ),
    ),
    runtimePluginToolGrant: params.runtimePluginToolGrant,
  };
}

export function resolveConversationCapabilityProfile(params: ConversationCapabilityProfileParams) {
  const policy = resolveConversationCapabilityPolicy(params);
  const groupId = params.requesterOrigin?.groupId;
  return {
    requesterOrigin: captureRequesterOrigin({ ...params, groupId }),
    agentId: policy.agentId,
    serviceIdentity: {
      accountId: params.agentAccountId,
    },
    model: {
      provider: params.modelProvider,
      id: params.modelId,
    },
    conversation: {
      sessionKey: params.runSessionKey ?? params.sessionKey,
      policySessionKey: params.sessionKey,
      runSessionKey: params.runSessionKey,
      sessionId: params.sessionId,
      messageProvider: params.messageProvider,
      messageChannel: params.messageChannel,
      questionInputMode: resolveConversationQuestionInputMode(params),
      groupId,
      groupChannel: params.groupChannel,
      groupSpace: params.groupSpace,
      spawnedBy: params.spawnedBy,
    },
    sender: {
      isOwner: params.senderIsOwner,
    },
    workspace: {
      workspaceRoot: resolveWorkspaceRoot(params.workspaceDir),
      runtimeRoot: resolveWorkspaceRoot(params.cwd ?? params.workspaceDir),
      spawnWorkspaceRoot: params.spawnWorkspaceDir
        ? resolveWorkspaceRoot(params.spawnWorkspaceDir)
        : undefined,
    },
    policy,
  };
}

export type ResolvedConversationCapabilityProfile = ReturnType<
  typeof resolveConversationCapabilityProfile
>;

export function prepareDelegatedToolDenyFloor(
  profile: ResolvedConversationCapabilityProfile,
  additionalDeny: readonly string[] = [],
): DelegatedToolDenyFloor | undefined {
  const policy = profile.policy;
  const continuation = policy.delegatedToolPolicy;
  const delegateAllow = continuation
    ? continuation.allow !== undefined
    : policy.delegateToolAllowlist && hasRestrictiveAllowPolicy(policy.agentPolicy);
  if (
    !policy.agentId ||
    policy.inheritedToolPolicySource === "sender" ||
    policy.runtimeToolPolicyForInheritance?.allow.length === 0 ||
    (!continuation && !delegateAllow && !policy.agentPolicy?.deny?.length)
  ) {
    return undefined;
  }
  const completionPolicy =
    !continuation &&
    policy.requesterPolicySource === "completion-handoff" &&
    policy.inheritedToolPolicyForSpawn;
  if (
    !continuation &&
    !(delegateAllow && completionPolicy) &&
    policy.inheritancePolicies.some(
      (limit) =>
        (!delegateAllow || limit !== policy.agentPolicy) && hasRestrictiveAllowPolicy(limit),
    )
  ) {
    return undefined;
  }
  const retainedPolicies = [
    policy.globalPolicy,
    policy.globalProviderPolicy,
    continuation ? policy.agentPolicy : undefined,
    policy.agentProviderPolicy,
    policy.groupPolicy,
    policy.senderPolicy,
    policy.sandboxPolicy,
    policy.subagentPolicy,
    continuation ? policy.inheritedToolPolicy : policy.inheritedToolPolicyForSpawn,
    policy.runtimeToolPolicyForInheritance,
  ];
  return {
    policyAgentId: policy.agentId,
    ...(delegateAllow
      ? {
          ...(continuation ? { requesterAllow: [] } : {}),
          allow: [
            mergeAlsoAllowPolicy(policy.profilePolicy, policy.profileAlsoAllow),
            mergeAlsoAllowPolicy(policy.providerProfilePolicy, policy.providerProfileAlsoAllow),
            ...retainedPolicies,
          ].flatMap((restriction) => {
            const allow = restriction?.allow;
            if (!allow) {
              return [];
            }
            const intersection = readToolAllowlistIntersection(allow);
            return intersection
              ? intersection.map((list) => list.slice())
              : allow.length || restriction === policy.runtimeToolPolicyForInheritance
                ? [[...allow]]
                : [];
          }),
        }
      : {}),
    ...(completionPolicy && {
      completionBlocksGrant:
        delegateAllow ||
        !expandToolGroups(policy.agentPolicy?.deny).some(createToolPolicyMatcher(completionPolicy)),
    }),
    deny: normalizeInheritedToolDenylist([
      ...collectExplicitDenylist(retainedPolicies),
      ...additionalDeny,
    ]),
    ...(continuation
      ? {
          continuation: {
            requesterSessionKey: continuation.requesterSessionKey,
            targetAgentId: continuation.targetAgentId,
          },
        }
      : {}),
  };
}
