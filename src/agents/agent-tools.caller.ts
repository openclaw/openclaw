import type { SessionEventSourcePolicy } from "../auto-reply/reply/session-event-contract.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { resolveGatewayMessageChannel } from "../utils/message-channel.js";
import { bindAgentToolSourceExecutionGuard } from "./agent-tool-source-execution-guard.js";
import { rewrapToolWithBeforeToolCallHook } from "./agent-tools.before-tool-call.wrapper.js";
import type { InternalCodingToolsOptions } from "./agent-tools.options.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { isToolWrappedWithBeforeToolCallHook } from "./before-tool-call-metadata.js";
import type { ResolvedConversationCapabilityProfile } from "./conversation-capability-profile.js";
import { isConversationToolAllowed } from "./conversation-tool-policy-pipeline.js";
import { captureDelegatedToolPolicyAssertion } from "./delegated-tool-policy.js";
import { toolPolicyNames } from "./tool-operation-identity.js";
import { createToolPolicyMatcher } from "./tool-policy-match.js";
import {
  buildPluginToolGroups,
  expandPolicyWithPluginGroups,
  normalizeToolPolicyName,
  toolPolicyRestrictsTools,
} from "./tool-policy.js";
import {
  getGatewayToolCallerIdentity,
  wrapToolWithGatewayCallerIdentity,
} from "./tools/gateway-caller-context.js";

export function createDelegatedToolExecutionAssertion(params: {
  config?: OpenClawConfig;
  capabilityProfile: ResolvedConversationCapabilityProfile;
}) {
  const delegatedPolicy = params.capabilityProfile.policy.delegatedToolPolicy;
  if (!delegatedPolicy) {
    return undefined;
  }
  if (!params.config) {
    throw new Error("Delegated execution requires its source configuration.");
  }
  const assertCurrent = captureDelegatedToolPolicyAssertion(params.config, delegatedPolicy);
  const fallback = params.capabilityProfile.policy.inheritedToolPolicyForSpawn;
  return (tool: Parameters<typeof getPluginToolMeta>[0]) => {
    const groups = buildPluginToolGroups({ tools: [tool], toolMeta: getPluginToolMeta });
    const allowed = createToolPolicyMatcher(expandPolicyWithPluginGroups(fallback, groups));
    return toolPolicyNames(tool).every(allowed) ? undefined : assertCurrent;
  };
}

/** Carries the coding surface's prepared policy and requesting route into plugin delegation. */
export function createCodingToolsGatewayCaller(params: {
  options?: InternalCodingToolsOptions;
  agentId?: string;
  sessionKey?: string;
  accountId?: string;
  capabilityProfile: ResolvedConversationCapabilityProfile;
  tools?: readonly AnyAgentTool[];
  sessionEventSourcePolicy?: SessionEventSourcePolicy;
}) {
  const { options, agentId, sessionKey, capabilityProfile } = params;
  // Dispatch controls and their targets share the same admitted ownership snapshot.
  const toolMetadata = new Map<string, { pluginId: string; ownerUnverified?: true }>();
  for (const tool of params.tools ?? []) {
    const meta = getPluginToolMeta(tool);
    if (meta) {
      for (const id of toolPolicyNames(tool)) {
        toolMetadata.set(normalizeToolPolicyName(id), {
          pluginId: meta.pluginId,
          ...(meta.ownerUnverified ? { ownerUnverified: true as const } : {}),
        });
      }
    }
  }
  const activeCaller = getGatewayToolCallerIdentity();
  const delegationAssertionForTool = createDelegatedToolExecutionAssertion({
    config: options?.config,
    capabilityProfile,
  });
  const settleBatch =
    capabilityProfile.policy.requesterPolicySource === "completion-handoff"
      ? options?.trustedInternalHandoff?.settleBatch
      : undefined;
  const identity =
    options && agentId && sessionKey?.trim()
      ? {
          agentId,
          sessionKey: sessionKey.trim(),
          requesterOrigin:
            activeCaller?.agentId === agentId && activeCaller.sessionKey === sessionKey.trim()
              ? (activeCaller.requesterOrigin ?? capabilityProfile.requesterOrigin)
              : capabilityProfile.requesterOrigin,
          sessionEventToolsAllow: params.sessionEventSourcePolicy?.toolsAllow,
          // The captured surface is host-built (a CLI pin or this turn's finalized catalog), so
          // the event bound guards only adapters that never mark their capture as prepared.
          ...(params.sessionEventSourcePolicy
            ? { sessionEventToolsAllowHostPrepared: true as const }
            : {}),
          // A conversation-scoped list is this session's own policy, which its follow-ups re-derive.
          // Group, per-DM and sender policy come from the inbound request, so they keep the cap.
          ...(!options.sessionEventSourcePolicy &&
          options.toolPolicyScope === "conversation" &&
          !toolPolicyRestrictsTools(capabilityProfile.policy.groupPolicy) &&
          !toolPolicyRestrictsTools(capabilityProfile.policy.senderPolicy)
            ? { sessionEventToolsAllowSessionScoped: true as const }
            : {}),
          sessionEventSettings: params.sessionEventSourcePolicy?.settings ?? {
            // Events compare stored session settings. The participant's explicit
            // execution ceiling travels separately in its admitted authority.
            permissionMode: options.pluginExecutionAuthority?.participationCeiling
              ? options.sessionPermissionPolicy?.sourceMode
              : options.sessionPermissionPolicy?.mode,
          },
          ...(options.sourceReplyDeliveryMode === "message_tool_only"
            ? { sessionEventDelivery: false as const }
            : {}),
          ...(options.requesterModel ? { sessionEventModel: options.requesterModel } : {}),
          sessionEventCwd:
            options.sandbox?.enabled && options.sandbox.workspaceSource === "managed-worktree"
              ? undefined
              : options.cwd,
          receiptAdmissions: settleBatch?.receiptAdmission
            ? [settleBatch.receiptAdmission]
            : undefined,
          assertToolAllowed: (toolName: string) => {
            if (
              !isConversationToolAllowed(
                capabilityProfile,
                toolName,
                toolMetadata.get(normalizeToolPolicyName(toolName)),
              )
            ) {
              throw new Error(`${toolName} is not allowed by this conversation's tool policy`);
            }
          },
          ...(options.abortSignal ? { approvalSignals: [options.abortSignal] } : {}),
          turnSourceChannel: resolveGatewayMessageChannel(
            options.messageChannel ?? options.messageProvider,
          ),
          turnSourceTo:
            options.currentMessagingTarget ?? options.currentChannelId ?? options.messageTo,
          turnSourceAccountId: params.accountId,
          turnSourceThreadId: options.currentThreadTs ?? options.messageThreadId,
        }
      : undefined;
  return (tool: Parameters<typeof wrapToolWithGatewayCallerIdentity>[0]) => {
    const assertDelegationCurrent = delegationAssertionForTool?.(tool);
    if (!identity || !assertDelegationCurrent) {
      return wrapToolWithGatewayCallerIdentity(tool, identity);
    }
    const guarded = bindAgentToolSourceExecutionGuard(tool, assertDelegationCurrent);
    // The generic hook fence covers preparation/approval waits; receipt authority
    // also reaches command launch and filesystem final I/O inside the tool.
    return wrapToolWithGatewayCallerIdentity(
      isToolWrappedWithBeforeToolCallHook(guarded)
        ? rewrapToolWithBeforeToolCallHook(guarded)
        : guarded,
      { ...identity, receiptAuthority: assertDelegationCurrent },
    );
  };
}
