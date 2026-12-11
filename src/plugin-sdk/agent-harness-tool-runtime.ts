import { prepareConversationCapabilityProfile } from "../agents/conversation-capability-profile.js";
// Keep Tool Search and Code Mode dependencies out of the lightweight harness lifecycle SDK.
import { createAgentHarnessToolSurfaceRuntimeCore } from "../agents/harness/tool-surface-bridge.js";
import { isLocalModelLeanEnabled } from "../agents/local-model-lean.js";
import { withLegacySessionCapabilityRead } from "../agents/subagents/spawn/subagent-session-store-legacy.js";
import { warnPluginSdkDeprecation } from "../plugins/sdk-deprecation.js";
import {
  harnessRuntimeToolList,
  harnessToolSurfaceInput,
  projectHarnessToolGrant,
  type HarnessToolGrant,
} from "../shared/runtime-tool-allowlist.js";

export { runWithAsyncWorkResources } from "../shared/async-work-resources.js";
export { normalizeAgentToolResultMiddlewareRuntimeIds } from "../plugins/agent-tool-result-middleware.js";
export {
  normalizeAcceptedSessionSpawnResult,
  type AcceptedSessionSpawn,
} from "../agents/accepted-session-spawn.js";
export {
  isAsyncStartedToolResult,
  readAsyncStartedTaskIds,
} from "../agents/embedded-agent-tool-results.js";
export { extractMessagingToolSourceReplyPayload } from "../agents/embedded-agent-messaging-extraction.js";
export { collectMessagingMediaUrlsFromRecord } from "../agents/embedded-agent-tool-media.js";
export {
  collectAgentHarnessMessagingMediaUrls,
  mapAgentHarnessMessagingMediaValues,
} from "../agents/harness/messaging-media.js";
export { readAutomationToolCreation } from "../chat/automation-job-result.js";
export { getCoreTtsToolResultMediaUrls } from "../agents/tools/tts-tool-result-provenance.js";
export {
  consumeToolExecutionNotStarted as consumeTrustedToolNoStartError,
  readToolExecutionRefusal,
} from "../agents/tool-effect-receipt.js";
export {
  recordAgentHarnessMessagingDelivery,
  recordAgentHarnessToolResultTelemetry,
  type AgentHarnessToolResultTelemetry,
  recordAgentHarnessToolResultMedia,
  type AgentHarnessMessagingDeliveryFacts,
  type AgentHarnessToolMediaFacts,
} from "../agents/harness/tool-result-facts.js";
export {
  applyGatewayToolPolicy,
  createGatewayToolPolicyAssertion,
} from "../agents/gateway-tool-policy.js";
export { runAgentHarnessToolInvocation } from "../agents/harness/tool-invocation.js";
/** The one fresh tool-result bound for routes that execute tools outside the invocation owner. */
export { boundToolResult as boundAgentHarnessToolResult } from "../agents/embedded-agent-runner/tool-result-bound.js";
export { runWithToolExecutionValidation } from "../agents/agent-tools.execution-validation.js";
export {
  createAgentHarnessToolExecutionRegistry,
  createAgentHarnessToolExecutionBoundaryRegistry,
  type AgentHarnessToolExecutionSnapshot,
} from "../agents/harness/tool-execution.js";
export {
  acknowledgeInternalToolResult,
  copyInternalToolResultState,
  getInternalToolResultContentSource,
} from "../../packages/agent-core/src/internal-hooks.js";

export {
  isActiveTurnTainted,
  messageTaintsTurn,
  withAssistantTurnTaint,
  withToolResultContentSource,
} from "../../packages/agent-core/src/turn-taint.js";

type OpenClawCodingToolsOptions = NonNullable<
  Parameters<typeof import("./agent-harness.js").createOpenClawCodingToolsAsync>[0]
>;

type CoreCompactTools = ReturnType<typeof createAgentHarnessToolSurfaceRuntimeCore>["compactTools"];
export type AgentHarnessToolSurfaceRuntime = ReturnType<
  typeof createAgentHarnessToolSurfaceRuntime
>;

export type AgentHarnessToolSurfaceRuntimeParams = Omit<
  Parameters<typeof createAgentHarnessToolSurfaceRuntimeCore>[0],
  "executeTool" | "disableToolSearch" | "preparedToolOverrideAllowlist" | "loadsOnDemandTools"
> &
  HarnessToolGrant & {
    executeTool: NonNullable<OpenClawCodingToolsOptions["toolSearchCatalogExecutor"]>;
  };

/** @deprecated Await createAgentHarnessToolSurfaceRuntimeAsync. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
export function createAgentHarnessToolSurfaceRuntime(params: AgentHarnessToolSurfaceRuntimeParams) {
  warnPluginSdkDeprecation({
    family: "agent-harness-tool-surface",
    method: "createAgentHarnessToolSurfaceRuntime",
    replacement: "createAgentHarnessToolSurfaceRuntimeAsync",
  });
  return projectToolSurfaceRuntime(
    createAgentHarnessToolSurfaceRuntimeCore(harnessSurfaceInput(params)),
    withLegacySessionCapabilityRead,
  );
}

function harnessSurfaceInput(params: AgentHarnessToolSurfaceRuntimeParams) {
  return {
    ...harnessToolSurfaceInput(params),
    toolsAllow: harnessRuntimeToolList(params.toolsAllow, params.exactToolGrant),
  };
}

export async function createAgentHarnessToolSurfaceRuntimeAsync(
  input: AgentHarnessToolSurfaceRuntimeParams,
): Promise<AgentHarnessToolSurfaceRuntime> {
  const params = harnessSurfaceInput(input);
  const profile = isLocalModelLeanEnabled(params)
    ? await prepareConversationCapabilityProfile({
        config: params.config,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        modelProvider: params.modelProvider,
        modelId: params.modelId,
        runtimeToolAllowlist: params.runtimeToolAllowlist,
        scheduledToolPolicy: params.scheduledToolPolicy,
      })
    : undefined;
  return projectToolSurfaceRuntime(
    createAgentHarnessToolSurfaceRuntimeCore({
      ...params,
      preparedToolOverrideAllowlist: profile?.policy.explicitToolOverrideAllowlist ?? [],
    }),
  );
}

function projectToolSurfaceRuntime(
  runtime: ReturnType<typeof createAgentHarnessToolSurfaceRuntimeCore>,
  withCapabilityRead: typeof withLegacySessionCapabilityRead = (read) => read(),
) {
  const catalog: Pick<
    OpenClawCodingToolsOptions,
    "toolSearchCatalogExecutor" | "toolSearchCatalogRef"
  > = runtime;
  const preparedToolSearch: Pick<OpenClawCodingToolsOptions, "toolSearchConfig"> = {
    toolSearchConfig: runtime.plan.toolSearchConfig,
  };
  const cap = projectHarnessToolGrant(runtime.runtimeToolAllowlist);
  return {
    ...preparedToolSearch,
    codeModeControlsEnabled: runtime.codeModeControlsEnabled,
    config: runtime.config,
    includeToolSearchControls: runtime.includeToolSearchControls,
    runtimeToolAllowlist: cap.toolsAllow,
    ...(cap.exactToolGrant && { exactToolGrant: cap.exactToolGrant }),
    toolSearchCatalogExecutor: catalog.toolSearchCatalogExecutor,
    toolSearchCatalogRef: catalog.toolSearchCatalogRef,
    toolSearchControlsEnabled: runtime.toolSearchControlsEnabled,
    cleanup: runtime.cleanup,
    compactTools: (
      tools: Parameters<CoreCompactTools>[0],
      {
        hookContext,
        localModelLeanApplied,
      }: Pick<
        NonNullable<Parameters<CoreCompactTools>[1]>,
        "hookContext" | "localModelLeanApplied"
      > = {},
    ) => {
      const { tools: compacted, promptToolPolicy } = withCapabilityRead(() =>
        runtime.compactTools(tools, {
          hookContext,
          localModelLeanApplied,
        }),
      );
      return {
        tools: compacted,
        promptToolPolicy: {
          ...promptToolPolicy,
          apply: (input?: Parameters<typeof promptToolPolicy.apply>[0]) =>
            promptToolPolicy.apply({
              ...input,
              toolsAllow: harnessRuntimeToolList(input?.toolsAllow),
            }),
        },
      };
    },
  };
}
