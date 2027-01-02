import { prepareConversationCapabilityProfile } from "../agents/conversation-capability-profile.js";
import { applyEmbeddedToolGrant } from "../agents/embedded-agent-runner/run/attempt-tool-grant.js";
import { createAgentHarnessToolSurfaceRuntimeCore } from "../agents/harness/tool-surface-bridge.js";
import { isLocalModelLeanEnabled } from "../agents/local-model-lean.js";
import { withLegacySessionCapabilityRead } from "../agents/subagents/spawn/subagent-session-store-legacy.js";
import { createRuntimeToolMatcher } from "../agents/tool-policy-match.js";
import { warnPluginSdkDeprecation } from "../plugins/sdk-deprecation.js";
import {
  createExactToolMatcher,
  exactToolGrant,
  isExactToolGrant,
  toolGrantNames,
  type ToolGrant,
  type ExactToolGrant,
} from "../shared/tool-grant.js";

export { applyEmbeddedToolGrant, createExactToolMatcher };
export type { ToolGrantOptions } from "../shared/tool-grant.js";
export { isScheduledOwnerToolPolicyRestricted } from "../agents/harness/scheduled-owner-tool-policy-scope.js";
export { resolveHostToolConstructionPlan } from "../agents/embedded-agent-runner/run/attempt-tool-grant.js";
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
export { createDeliveredMediaContentMatcher } from "../media/sent-media-digests.js";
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
export { boundToolResult as boundAgentHarnessToolResult } from "../agents/embedded-agent-runner/tool-result-bound.js";
export {
  presentToolError as presentAgentHarnessToolError,
  presentToolErrorResult as presentAgentHarnessToolErrorResult,
} from "../agents/tool-error-text.js";
export { runWithToolExecutionValidation } from "../agents/agent-tools.execution-validation.js";
export {
  createAgentHarnessToolExecutionRegistry,
  createAgentHarnessToolExecutionBoundaryRegistry,
  type AgentHarnessToolExecutionSnapshot,
} from "../agents/harness/tool-execution.js";
export {
  acknowledgeInternalToolResult,
  copyInternalToolResultState,
} from "../../packages/agent-core/src/internal-hooks.js";

export const getInternalToolResultContentSource = (_result: unknown): undefined => undefined;
export const isActiveTurnTainted = (_messages: readonly unknown[]): boolean => false;
export const messageTaintsTurn = (_message: unknown): boolean => false;
export const withAssistantTurnTaint = <T>(message: T, _tainted: boolean): T => message;
export const withToolResultContentSource = <T>(message: T, _source: unknown): T => message;

type OpenClawCodingToolsOptions = NonNullable<
  Parameters<typeof import("./agent-harness.js").createOpenClawCodingToolsAsync>[0]
>;

type CoreCompactTools = ReturnType<typeof createAgentHarnessToolSurfaceRuntimeCore>["compactTools"];
export type AgentHarnessToolSurfaceRuntime = ReturnType<typeof projectToolSurfaceRuntime>;
type ToolSurfaceRuntime = Omit<AgentHarnessToolSurfaceRuntime, "runtimeToolAllowlist"> & {
  runtimeToolAllowlist: ToolGrant | undefined;
};

export type AgentHarnessToolSurfaceRuntimeParams = Omit<
  Parameters<typeof createAgentHarnessToolSurfaceRuntimeCore>[0],
  | "executeTool"
  | "disableToolSearch"
  | "preparedToolOverrideAllowlist"
  | "loadsOnDemandTools"
  | "exactToolGrant"
> & {
  executeTool: NonNullable<OpenClawCodingToolsOptions["toolSearchCatalogExecutor"]>;
};

type ToolSurfaceParams = Omit<
  AgentHarnessToolSurfaceRuntimeParams,
  "runtimeToolAllowlist" | "toolsAllow"
> & {
  runtimeToolAllowlist?: ToolGrant<readonly string[]>;
  toolsAllow?: ToolGrant<readonly string[]>;
};

/** @deprecated Await createAgentHarnessToolSurfaceRuntimeAsync. Removal is pending until published plugins have migrated. */
export function createAgentHarnessToolSurfaceRuntime(
  params: AgentHarnessToolSurfaceRuntimeParams,
): AgentHarnessToolSurfaceRuntime {
  warnPluginSdkDeprecation({
    family: "agent-harness-tool-surface",
    method: "createAgentHarnessToolSurfaceRuntime",
    replacement: "createAgentHarnessToolSurfaceRuntimeAsync",
  });
  return projectToolSurfaceRuntime(
    createAgentHarnessToolSurfaceRuntimeCore(params),
    withLegacySessionCapabilityRead,
  );
}

export function createAgentHarnessToolSurfaceRuntimeAsync<
  Grant extends ToolSurfaceParams["runtimeToolAllowlist"] = undefined,
  Selection extends ToolSurfaceParams["toolsAllow"] = undefined,
>(
  params: ToolSurfaceParams & { runtimeToolAllowlist?: Grant; toolsAllow?: Selection },
): Promise<
  Grant | Selection extends readonly string[] | undefined
    ? AgentHarnessToolSurfaceRuntime
    : ToolSurfaceRuntime
>;
export function createAgentHarnessToolSurfaceRuntimeAsync(
  params: AgentHarnessToolSurfaceRuntimeParams,
): Promise<AgentHarnessToolSurfaceRuntime>;
export async function createAgentHarnessToolSurfaceRuntimeAsync(
  params: ToolSurfaceParams,
): Promise<ToolSurfaceRuntime> {
  const selection = params.toolsAllow;
  const limit = params.runtimeToolAllowlist;
  const exact = isExactToolGrant(selection)
    ? exactToolGrant(
        selection.allow.filter(
          isExactToolGrant(limit) ? createExactToolMatcher(limit) : createRuntimeToolMatcher(limit),
        ),
      )
    : isExactToolGrant(limit)
      ? exactToolGrant([...limit.allow])
      : undefined;
  const runtimeToolAllowlist = exact?.allow ?? toolGrantNames(limit);
  const profile = isLocalModelLeanEnabled(params)
    ? await prepareConversationCapabilityProfile({
        config: params.config,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        modelProvider: params.modelProvider,
        modelId: params.modelId,
        runtimeToolAllowlist: runtimeToolAllowlist ? [...runtimeToolAllowlist] : undefined,
        scheduledToolPolicy: params.scheduledToolPolicy,
      })
    : undefined;
  const runtime = projectToolSurfaceRuntime(
    createAgentHarnessToolSurfaceRuntimeCore({
      ...params,
      toolsAllow: exact?.allow ?? toolGrantNames(selection),
      runtimeToolAllowlist,
      exactToolGrant: exact,
      preparedToolOverrideAllowlist: profile?.policy.explicitToolOverrideAllowlist ?? [],
    }),
    undefined,
    exact,
  );
  return exact ? { ...runtime, runtimeToolAllowlist: exact } : runtime;
}

function projectToolSurfaceRuntime(
  runtime: ReturnType<typeof createAgentHarnessToolSurfaceRuntimeCore>,
  withCapabilityRead: typeof withLegacySessionCapabilityRead = (read) => read(),
  exact?: ExactToolGrant,
) {
  const catalog: Pick<
    OpenClawCodingToolsOptions,
    "toolSearchCatalogExecutor" | "toolSearchCatalogRef"
  > = runtime;
  const preparedToolSearch: Pick<OpenClawCodingToolsOptions, "toolSearchConfig"> = {
    toolSearchConfig: runtime.plan.toolSearchConfig,
  };
  return {
    ...preparedToolSearch,
    codeModeControlsEnabled: runtime.codeModeControlsEnabled,
    config: runtime.config,
    includeToolSearchControls: runtime.includeToolSearchControls,
    runtimeToolAllowlist: runtime.runtimeToolAllowlist,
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
        runtime.compactTools(exact ? applyEmbeddedToolGrant(tools, exact) : tools, {
          hookContext,
          localModelLeanApplied,
        }),
      );
      return { tools: compacted, promptToolPolicy };
    },
  };
}
