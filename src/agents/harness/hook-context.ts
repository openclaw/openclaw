import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  agentHookHistoryContextField,
  type AgentHookHistoryTarget,
} from "../../gateway/agent-hook-history-reader.js";
import { carriedAgentHookHistorySourceField } from "../../plugins/agent-hook-history.js";
import { buildAgentHookContextIdentityFields } from "../../plugins/hook-agent-context.js";
import type { PluginHookAgentContext } from "../../plugins/hook-types.js";
import {
  assertMemoryAudienceCurrent,
  assertMemoryAudienceSession,
} from "../../plugins/memory-audience.js";
import type { MemoryAudience } from "../../plugins/memory-provider-types.js";

export type AgentHarnessHookContext = Omit<
  PluginHookAgentContext,
  | "activeProjectKeys"
  | "senderExternalId"
  | "toolAuthority"
  | "hookInvocation"
  | "assertMemoryAudienceCurrent"
  | "history"
> & {
  config?: OpenClawConfig;
  historyTarget?: AgentHookHistoryTarget;
  historySignal?: AbortSignal;
};

export function buildAgentHookMemoryAudienceFields(
  memoryAudience: MemoryAudience | undefined,
  sessionKey: string | undefined,
): Pick<PluginHookAgentContext, "memoryAudience" | "assertMemoryAudienceCurrent"> {
  if (!memoryAudience) {
    return {};
  }
  assertMemoryAudienceSession(memoryAudience, sessionKey);
  return {
    memoryAudience,
    assertMemoryAudienceCurrent: () => assertMemoryAudienceCurrent(memoryAudience),
  };
}

export function buildAgentHookContext(params: AgentHarnessHookContext): PluginHookAgentContext {
  const memoryAudienceFields = buildAgentHookMemoryAudienceFields(
    params.memoryAudience,
    params.sessionKey,
  );
  return {
    ...(params.runId ? { runId: params.runId } : {}),
    ...(params.trace ? { trace: params.trace } : {}),
    ...(params.jobId ? { jobId: params.jobId } : {}),
    ...(params.agentId ? { agentId: params.agentId } : {}),
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    ...memoryAudienceFields,
    ...(params.sandboxed !== undefined ? { sandboxed: params.sandboxed } : {}),
    ...(params.readOnly !== undefined ? { readOnly: params.readOnly } : {}),
    ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
    ...(params.modelProviderId ? { modelProviderId: params.modelProviderId } : {}),
    ...(params.modelId ? { modelId: params.modelId } : {}),
    ...(params.agentHarnessId ? { agentHarnessId: params.agentHarnessId } : {}),
    ...(params.messageProvider ? { messageProvider: params.messageProvider } : {}),
    ...(params.accountId ? { accountId: params.accountId } : {}),
    ...(params.channel ? { channel: params.channel } : {}),
    ...(params.trigger ? { trigger: params.trigger } : {}),
    ...(params.toolNames ? { toolNames: Object.freeze([...params.toolNames]) } : {}),
    ...(params.completedTurn
      ? {
          completedTurn: Object.freeze({
            sessionId: params.completedTurn.sessionId,
            entryId: params.completedTurn.entryId,
          }),
        }
      : {}),
    ...(params.inputProvenance ? { inputProvenance: params.inputProvenance } : {}),
    ...(params.turnTainted !== undefined ? { turnTainted: params.turnTainted } : {}),
    ...(params.channelId ? { channelId: params.channelId } : {}),
    ...(params.contextTokenBudget ? { contextTokenBudget: params.contextTokenBudget } : {}),
    ...(params.contextWindowSource ? { contextWindowSource: params.contextWindowSource } : {}),
    ...(params.contextWindowReferenceTokens
      ? { contextWindowReferenceTokens: params.contextWindowReferenceTokens }
      : {}),
    ...buildAgentHookContextIdentityFields({
      ...params,
      approvalReviewerDeviceId: params.requesterDeviceId,
    }),
    ...(params.historyTarget
      ? agentHookHistoryContextField(params.historyTarget, params.historySignal)
      : carriedAgentHookHistorySourceField(params)),
  };
}
