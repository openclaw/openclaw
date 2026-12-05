import type { OpenClawToolsOptions } from "./openclaw-tools.types.js";
import type { AnyAgentTool } from "./tools/common.js";
import { createGatewayTool } from "./tools/gateway-tool.js";
import { createOpenClawDelegateToolsForRun } from "./tools/openclaw-delegate-tool.js";
import { createPersonalInstructionsTool } from "./tools/personal-instructions-tool.js";
import { createPluginsTool } from "./tools/plugins-tool.js";
import { createPresenceTool } from "./tools/presence-tool.js";

/** Gateway-owned operations are not standalone embedded-host capabilities. */
export function createHostedGatewayTools(
  embedded: boolean,
  sessionAgentId: string,
  options?: OpenClawToolsOptions,
  preparedDelegateTools?: AnyAgentTool[],
  personalInstructionsEnabled = false,
  shouldIncludeCoreTool: (toolName: string) => boolean = () => true,
): AnyAgentTool[] {
  if (embedded) {
    return [];
  }
  return [
    ...(shouldIncludeCoreTool("presence") ? [createPresenceTool({ runId: options?.runId })] : []),
    ...(shouldIncludeCoreTool("gateway")
      ? [
          createGatewayTool({
            allowManagementActions: options?.gatewayManagementActionsAllowed === true,
            senderIsOwner: options?.senderIsOwner,
            operatorAuthority: options?.pluginExecutionAuthority,
            requesterSenderId: options?.requesterSenderId,
          }),
        ]
      : []),
    ...(shouldIncludeCoreTool("plugins")
      ? [
          createPluginsTool({
            sessionId: options?.sessionId,
            runId: options?.runId,
            onYield: options?.onYield,
            senderIsOwner: options?.senderIsOwner,
          }),
        ]
      : []),
    ...(shouldIncludeCoreTool("openclaw")
      ? (preparedDelegateTools ?? createOpenClawDelegateToolsForRun({ ...options, sessionAgentId }))
      : []),
    ...(personalInstructionsEnabled && shouldIncludeCoreTool("personal_instructions")
      ? [createPersonalInstructionsTool(sessionAgentId)]
      : []),
  ];
}
