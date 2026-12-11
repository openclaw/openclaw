import { messageToolOwnsVisibleReply } from "../../auto-reply/source-reply-delivery-mode.js";
import { exactToolAllowlistNames } from "../../shared/runtime-tool-allowlist.js";
import type { AdmittedRunOperatorAuthority } from "../admitted-run-context.js";
import { resolveConversationCapabilityProfile } from "../conversation-capability-profile.js";
import { resolveLocalModelLeanPreserveToolNames } from "../local-model-lean.js";
import { resolveAgentToolSurfacePlan } from "../tool-surface-model-plan.js";
import {
  createAgentHarnessToolSurfaceRuntimeFromPlan,
  prepareAgentHarnessToolSurface,
  type AgentHarnessToolSurfaceRuntimeParams,
} from "./tool-surface-runtime.js";

export function createAgentHarnessToolSurfaceRuntimeCore(
  input: AgentHarnessToolSurfaceRuntimeParams,
  pluginExecutionAuthority?: AdmittedRunOperatorAuthority,
) {
  const prepared = input.presentation && prepareAgentHarnessToolSurface(input, input.presentation);
  const params = prepared ? prepared.params : input;
  const plan =
    prepared && input.trigger !== "memory"
      ? prepared.plan
      : resolveAgentToolSurfacePlan({
          ...params,
          forceDirectMessageTool:
            input.presentation?.forceDirectMessageTool ?? messageToolOwnsVisibleReply(params),
          toolsEnabled: params.modelToolsEnabled,
          isRawModelRun: params.isRawModelRun === true,
        });
  return createAgentHarnessToolSurfaceRuntimeFromPlan(
    params,
    plan,
    pluginExecutionAuthority,
    (runtimeToolAllowlist) =>
      resolveLocalModelLeanPreserveToolNames({
        toolNames: params.preparedToolOverrideAllowlist
          ? [
              ...params.preparedToolOverrideAllowlist,
              ...exactToolAllowlistNames(runtimeToolAllowlist ?? []),
            ]
          : resolveConversationCapabilityProfile({
              config: params.config,
              agentId: params.agentId,
              sessionKey: params.sessionKey,
              modelProvider: params.modelProvider,
              modelId: params.modelId,
              runtimeToolAllowlist,
              scheduledToolPolicy: params.scheduledToolPolicy,
            }).policy.explicitToolOverrideAllowlist,
        forceMessageTool: params.forceMessageTool,
        sourceReplyDeliveryMode: params.sourceReplyDeliveryMode,
      }),
  );
}
