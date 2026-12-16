import type { SessionEventSourcePolicy } from "../auto-reply/reply/session-event-contract.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { resolveGatewayMessageChannel } from "../utils/message-channel.js";
import { bindAgentToolSourceExecutionGuard } from "./agent-tool-source-execution-guard.js";
import { rewrapToolWithBeforeToolCallHook } from "./agent-tools.before-tool-call.wrapper.js";
import type { InternalCodingToolsOptions } from "./agent-tools.options.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { isToolWrappedWithBeforeToolCallHook } from "./before-tool-call-metadata.js";
import type { ResolvedConversationCapabilityProfile } from "./conversation-capability-profile.js";
import {
  createDelegatedToolExecutionAssertion,
  isConversationToolAllowed,
} from "./conversation-tool-policy-pipeline.js";
import { applyEmbeddedAttemptToolsAllow } from "./embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { toolPolicyNames } from "./tool-operation-identity.js";
import { copyToolAllowlist } from "./tool-policy-shared.js";
import { normalizeToolPolicyName, toolPolicyRestrictsTools } from "./tool-policy.js";
import {
  getGatewayToolCallerIdentity,
  wrapToolWithGatewayCallerIdentity,
} from "./tools/gateway-caller-context.js";

export function createCodingToolsGatewayCaller(params: {
  options?: InternalCodingToolsOptions;
  agentId?: string;
  sessionKey?: string;
  accountId?: string;
  capabilityProfile: ResolvedConversationCapabilityProfile;
  readOnly?: boolean;
  tools?: readonly AnyAgentTool[];
  sessionEventSourcePolicy?: SessionEventSourcePolicy;
}) {
  const { options, agentId, sessionKey, capabilityProfile } = params;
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
  const executionAllowed = (name: string) =>
    options?.toolExecutionAllow === undefined ||
    applyEmbeddedAttemptToolsAllow([{ name }], copyToolAllowlist(options.toolExecutionAllow))
      .length > 0;
  const identity =
    options && agentId && sessionKey?.trim()
      ? {
          agentId,
          sessionKey: sessionKey.trim(),
          readOnly: params.readOnly,
          requesterOrigin:
            activeCaller?.agentId === agentId && activeCaller.sessionKey === sessionKey.trim()
              ? (activeCaller.requesterOrigin ?? capabilityProfile.requesterOrigin)
              : capabilityProfile.requesterOrigin,
          sessionEventToolsAllow: params.sessionEventSourcePolicy?.toolsAllow,
          ...(params.sessionEventSourcePolicy
            ? { sessionEventToolsAllowHostPrepared: true as const }
            : {}),
          ...(!options.sessionEventSourcePolicy &&
          options.toolPolicyScope === "conversation" &&
          !toolPolicyRestrictsTools(capabilityProfile.policy.groupPolicy) &&
          !toolPolicyRestrictsTools(capabilityProfile.policy.senderPolicy)
            ? { sessionEventToolsAllowSessionScoped: true as const }
            : {}),
          ...(options.sessionEventSteerEligible
            ? { sessionEventSteerEligible: options.sessionEventSteerEligible }
            : {}),
          ...(options.sessionEventSteerNarrowed
            ? { sessionEventSteerNarrowed: options.sessionEventSteerNarrowed }
            : {}),
          sessionEventSettings: params.sessionEventSourcePolicy?.settings ?? {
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
          captureNativeToolDelegate: (toolName: string) => {
            const binding = options.nativeToolDelegates?.[toolName];
            return binding &&
              executionAllowed(toolName) &&
              isConversationToolAllowed(capabilityProfile, toolName)
              ? binding
              : undefined;
          },
          assertToolAllowed: (toolName: string) => {
            if (
              !executionAllowed(toolName) ||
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
    return wrapToolWithGatewayCallerIdentity(
      isToolWrappedWithBeforeToolCallHook(guarded)
        ? rewrapToolWithBeforeToolCallHook(guarded)
        : guarded,
      { ...identity, receiptAuthority: assertDelegationCurrent },
    );
  };
}
