import { isAgentToolExecutionAvailable } from "../../agents/agent-tool-availability.js";
import { applyToolAvailabilityDescriptions } from "../../agents/agent-tools.deferred-followup.js";
import { resolveEffectiveToolPolicy } from "../../agents/agent-tools.policy.js";
import type { AnyAgentTool } from "../../agents/agent-tools.types.js";
import { resolveConversationQuestionInputMode } from "../../agents/conversation-capability-profile.js";
import { sessionSandboxToolOptions } from "../../agents/openclaw-tools.plugin-context.js";
import type { RequesterOrigin } from "../../agents/requester-origin.js";
import { resolveRequesterToolPolicies } from "../../agents/requester-tool-policy.js";
import { resolveSandboxRuntimeStatus } from "../../agents/sandbox/runtime-status.js";
import { withPreparedSessionCapabilityRead } from "../../agents/subagents/spawn/subagent-session-store.js";
import { resolveStoredSessionPermissionPolicy } from "../../agents/tool-fs-policy.js";
import { buildDeclaredToolAllowlistContext } from "../../agents/tool-policy-declared-context.js";
import {
  applyToolPolicyPipeline,
  buildDefaultToolPolicyPipelineSteps,
} from "../../agents/tool-policy-pipeline.js";
import {
  collectExplicitDenylist,
  collectExplicitAllowlist,
  hasRestrictiveAllowPolicy,
  mergeAlsoAllowPolicy,
  replaceWithEffectiveToolAllowlist,
  resolveToolProfilePolicy,
  type ToolPolicyLike,
} from "../../agents/tool-policy.js";
import {
  replaceWithEffectiveCronCreatorToolAllowlist,
  type CronCreatorToolAllowlistEntry,
} from "../../agents/tools/cron-tool.js";
import type { SessionEntry } from "../../config/sessions.js";
import { resolveSessionLimitSource } from "../../config/sessions/session-entry-provenance.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { logVerbose } from "../../globals.js";
import { getPluginToolMeta } from "../../plugins/tool-metadata.js";
import { GATEWAY_OWNER_ONLY_CORE_TOOLS } from "../../security/dangerous-tools.js";
import { resolveGatewayMessageChannel } from "../../utils/message-channel.js";
import type { SkillCommandSpec } from "../types.js";

type SkillDispatchMessageContext = {
  surface?: string;
  provider?: string;
  accountId?: string;
  senderId?: string;
  senderName?: string;
  senderUsername?: string;
  senderE164?: string;
  originatingTo?: string;
  to?: string;
  nativeChannelId?: string;
  messageThreadId?: string | number;
  memberRoleIds?: string[];
};

export async function resolveSkillDispatchTools(params: {
  message: SkillDispatchMessageContext;
  cfg: OpenClawConfig;
  agentId: string;
  agentDir?: string;
  sessionEntry?: SessionEntry;
  sessionKey: string;
  workspaceDir: string;
  provider: string;
  model: string;
  senderIsOwner: boolean;
  senderId?: string;
  currentChannelId?: string;
  skillCommand?: Pick<SkillCommandSpec, "name" | "skillFile" | "skillName" | "skillSource"> & {
    toolName?: string;
  };
  requesterOrigin?: RequesterOrigin;
}): Promise<AnyAgentTool[]> {
  const { createOpenClawToolsAsync } = await import("../../agents/openclaw-tools.js");
  const channel =
    resolveGatewayMessageChannel(params.message.surface) ??
    resolveGatewayMessageChannel(params.message.provider);
  const {
    agentId: resolvedAgentId,
    globalPolicy,
    globalProviderPolicy,
    agentPolicy,
    agentProviderPolicy,
    profile,
    providerProfile,
    profileAlsoAllow,
    providerProfileAlsoAllow,
    gatewayManagementActionsAllowed,
  } = resolveEffectiveToolPolicy({
    config: params.cfg,
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    modelProvider: params.provider,
    modelId: params.model,
  });
  const profilePolicy = resolveToolProfilePolicy(profile);
  const providerProfilePolicy = resolveToolProfilePolicy(providerProfile);
  const profilePolicyWithAlsoAllow = mergeAlsoAllowPolicy(profilePolicy, profileAlsoAllow);
  const providerProfilePolicyWithAlsoAllow = mergeAlsoAllowPolicy(
    providerProfilePolicy,
    providerProfileAlsoAllow,
  );
  const requesterPolicies = await withPreparedSessionCapabilityRead(() =>
    resolveRequesterToolPolicies({
      config: params.cfg,
      sessionKey: params.sessionKey,
      subagentSessionKey: params.sessionKey,
      agentId: resolvedAgentId,
      spawnedBy: resolveSessionLimitSource(params.sessionEntry).sessionKey,
      requesterOrigin: params.requesterOrigin,
    }),
  );
  const { groupPolicy, senderPolicy, subagentPolicy, inheritedToolPolicy } = requesterPolicies;
  const sandboxRuntime = resolveSandboxRuntimeStatus({
    cfg: params.cfg,
    agentId: resolvedAgentId,
    sessionKey: params.sessionKey,
    preparedSessionEntry: params.sessionEntry ?? null,
  });
  const sandboxPolicy = sandboxRuntime.sandboxed ? sandboxRuntime.toolPolicy : undefined;
  const ownerOnlyCoreToolPolicy = !params.senderIsOwner
    ? { deny: [...GATEWAY_OWNER_ONLY_CORE_TOOLS] }
    : undefined;
  const explicitPolicyList: Array<ToolPolicyLike | undefined> = [
    profilePolicy,
    providerProfilePolicy,
    globalPolicy,
    globalProviderPolicy,
    agentPolicy,
    agentProviderPolicy,
    groupPolicy,
    senderPolicy,
    sandboxPolicy,
    subagentPolicy,
    inheritedToolPolicy,
    ownerOnlyCoreToolPolicy,
  ];
  const explicitDenylist = collectExplicitDenylist(explicitPolicyList);
  const inheritedToolAllowlist: string[] = [];
  const cronCreatorToolAllowlist: CronCreatorToolAllowlistEntry[] = [];
  const beforeToolCallHookContext = params.skillCommand
    ? {
        cwd: params.workspaceDir,
        workspaceDir: params.workspaceDir,
        ...(params.sessionEntry?.skillsSnapshot
          ? { skillsSnapshot: params.sessionEntry.skillsSnapshot }
          : {}),
        skillCommand: {
          commandName: params.skillCommand.name,
          ...(params.skillCommand.skillFile ? { skillFile: params.skillCommand.skillFile } : {}),
          skillName: params.skillCommand.skillName,
          skillSource: params.skillCommand.skillSource ?? "unknown",
          ...(params.skillCommand.toolName ? { toolName: params.skillCommand.toolName } : {}),
        },
      }
    : undefined;
  let messageToolAvailable = true;
  const clientCapsWithheldToolNames = new Set<string>();
  const tools = await createOpenClawToolsAsync({
    clientCapsWithheldToolNames,
    retainUnavailableMessageTool: true,
    onMessageToolAvailability: (available) => {
      messageToolAvailable = available;
    },
    gatewayManagementActionsAllowed,
    agentSessionKey: params.sessionKey,
    agentChannel: channel,
    questionInputMode: resolveConversationQuestionInputMode({
      messageChannel: params.message.surface ?? params.message.provider,
    }),
    agentAccountId: params.message.accountId,
    agentTo: params.message.originatingTo ?? params.message.to,
    agentThreadId: params.message.messageThreadId,
    nativeChannelId: params.message.nativeChannelId,
    agentGroupId: params.requesterOrigin?.groupId ?? undefined,
    agentGroupChannel: params.requesterOrigin?.groupChannel ?? undefined,
    agentGroupSpace: params.requesterOrigin?.groupSpace ?? undefined,
    agentMemberRoleIds: params.message.memberRoleIds,
    agentDir: params.agentDir,
    workspaceDir: params.workspaceDir,
    sessionPermissionPolicy: resolveStoredSessionPermissionPolicy(
      params.sessionEntry,
      params.workspaceDir,
    ),
    config: params.cfg,
    sessionConfigSource: "runtime",
    allowGatewaySubagentBinding: true,
    ...sessionSandboxToolOptions(sandboxRuntime, "session"),
    requesterAgentIdOverride: params.agentId,
    requesterSenderId: params.senderId,
    senderIsOwner: params.senderIsOwner,
    sessionId: params.sessionEntry?.sessionId,
    currentChannelId: params.currentChannelId,
    ...(beforeToolCallHookContext ? { beforeToolCallHookContext } : {}),
    modelProvider: params.provider,
    modelId: params.model,
    pluginToolAllowlist: collectExplicitAllowlist(explicitPolicyList),
    pluginToolDenylist: explicitDenylist,
    cronCreatorToolAllowlist,
    inheritedToolAllowlist,
    inheritedToolDenylist: explicitDenylist,
    inheritedToolPolicySource: requesterPolicies.inheritedToolPolicySource,
  });
  const policyFiltered = applyToolPolicyPipeline({
    tools,
    toolMeta: getPluginToolMeta,
    warn: logVerbose,
    steps: [
      ...buildDefaultToolPolicyPipelineSteps({
        profilePolicy: profilePolicyWithAlsoAllow,
        profile,
        profileUnavailableCoreWarningAllowlist: profilePolicy?.allow,
        providerProfilePolicy: providerProfilePolicyWithAlsoAllow,
        providerProfile,
        providerProfileUnavailableCoreWarningAllowlist: providerProfilePolicy?.allow,
        globalPolicy,
        globalProviderPolicy,
        agentPolicy,
        agentProviderPolicy,
        groupPolicy,
        senderPolicy,
        agentId: resolvedAgentId,
      }),
      { policy: sandboxPolicy, label: "sandbox tools.allow" },
      { policy: subagentPolicy, label: "subagent tools.allow" },
      { policy: inheritedToolPolicy, label: "inherited tools" },
      { policy: ownerOnlyCoreToolPolicy, label: "gateway sender owner-only tools" },
    ],
    declaredToolAllowlist: {
      ...buildDeclaredToolAllowlistContext({
        config: params.cfg,
        workspaceDir: params.workspaceDir,
        toolDenylist: explicitDenylist,
      }),
      clientCapsWithheldToolNames,
    },
  });
  const callableTools = policyFiltered.filter(isAgentToolExecutionAvailable);
  if (explicitPolicyList.some(hasRestrictiveAllowPolicy)) {
    replaceWithEffectiveToolAllowlist(inheritedToolAllowlist, callableTools);
  }
  replaceWithEffectiveCronCreatorToolAllowlist(
    cronCreatorToolAllowlist,
    callableTools,
    getPluginToolMeta,
  );
  return applyToolAvailabilityDescriptions(
    messageToolAvailable
      ? policyFiltered
      : policyFiltered.filter((tool) => tool.name !== "message"),
  );
}
