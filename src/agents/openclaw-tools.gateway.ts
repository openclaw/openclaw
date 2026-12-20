import { resolveExecDefaultsAsync } from "./exec-defaults.js";
import type { OpenClawToolsOptions } from "./openclaw-tools.types.js";
import type { AnyAgentTool } from "./tools/common.js";
import { createGatewayTool } from "./tools/gateway-tool.js";
import { createPersonalInstructionsTool } from "./tools/personal-instructions-tool.js";
import { createPluginsTool } from "./tools/plugins-tool.js";
import { createPresenceTool } from "./tools/presence-tool.js";

/** Names the operator limit on this run's command execution, if one is known. */
function createExecutionRestrictionReader(
  sessionAgentId: string,
  options?: OpenClawToolsOptions,
): (() => Promise<string | undefined>) | undefined {
  if (options?.sandboxed) {
    return undefined;
  }
  return async () => {
    const permissionMode =
      options?.sessionPermissionPolicy?.mode ?? options?.execSession?.permissionMode;
    if (permissionMode !== undefined && permissionMode !== "full") {
      return `permission mode ${JSON.stringify(permissionMode)}`;
    }
    // Runs whose exec authority is unknown (external runtimes, exec hooks) keep working.
    if (options?.delegationExecAuthority?.() !== "gateway-host") {
      return undefined;
    }
    const policy = await resolveExecDefaultsAsync({
      cfg: options.config,
      agentId: sessionAgentId,
      sessionKey: options.agentSessionKey ?? options.runSessionKey,
      sessionEntry: options.execSession,
      execOverrides: options.execOverrides,
    });
    return policy.effectiveHost === "gateway" &&
      (policy.security !== "full" || policy.ask !== "off")
      ? `exec mode ${JSON.stringify(policy.mode)}`
      : undefined;
  };
}

export function createHostedGatewayTools(
  embedded: boolean,
  sessionAgentId: string,
  options?: OpenClawToolsOptions,
  personalInstructionsEnabled = false,
): AnyAgentTool[] {
  if (embedded) {
    return [];
  }
  return [
    createPresenceTool({ runId: options?.runId }),
    createGatewayTool({
      allowManagementActions: options?.gatewayManagementActionsAllowed === true,
      senderIsOwner: options?.senderIsOwner,
      operatorAuthority: options?.pluginExecutionAuthority,
      requesterSenderId: options?.requesterSenderId,
    }),
    createPluginsTool({
      sessionId: options?.sessionId,
      runId: options?.runId,
      onYield: options?.onYield,
      readExecutionRestriction: createExecutionRestrictionReader(sessionAgentId, options),
    }),
    ...(personalInstructionsEnabled ? [createPersonalInstructionsTool(sessionAgentId)] : []),
  ];
}
