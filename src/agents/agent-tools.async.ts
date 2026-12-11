import { harnessToolSurfaceInput } from "../shared/runtime-tool-allowlist.js";
import type { SkillReadResources } from "../skills/runtime/skill-read-index.js";
import { assembleOpenClawCodingTools } from "./agent-tools.assembly.js";
import { captureLocalBrowserLoopbackConfig } from "./agent-tools.execution-policy.js";
import type {
  InternalCodingToolsOptions,
  PluginCodingToolsOptions,
} from "./agent-tools.options.js";
import { prepareCodingToolAssemblyAsync } from "./agent-tools.preparation.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { prepareConversationCapabilityProfile } from "./conversation-capability-profile.js";
import { prepareSessionToolListingClientCaps } from "./openclaw-tools.client-caps.js";
import type { prepareCoreToolPolicy } from "./prepared-tool-surface.js";
import {
  withPreparedToolConstruction,
  type ToolConstructionPreparationOptions,
} from "./tool-construction-preparation.js";
import type { ToolPolicyFilterEvent } from "./tool-policy-pipeline.js";

/** Internal preparation data stays outside the public harness factory options. */
export async function createOpenClawCodingToolsInternalAsync(
  options?: InternalCodingToolsOptions,
  skillReadResources?: SkillReadResources,
  onPolicyFilter?: (event: ToolPolicyFilterEvent) => void,
  preparedSurface?: { tools: AnyAgentTool[]; policy: ReturnType<typeof prepareCoreToolPolicy> },
  preparation: ToolConstructionPreparationOptions = {},
): Promise<AnyAgentTool[]> {
  const assertLoopbackConfigCurrent = captureLocalBrowserLoopbackConfig(options?.config);
  return withPreparedToolConstruction(
    options?.config,
    {
      ...preparation,
      signal:
        options?.abortSignal && preparation.signal
          ? AbortSignal.any([options.abortSignal, preparation.signal])
          : (options?.abortSignal ?? preparation.signal),
    },
    async (shared) => {
      const conversationCapabilityProfile =
        options?.conversationCapabilityProfile ??
        (await prepareConversationCapabilityProfile({
          ...options,
          config: shared.config,
          agentId: options?.policyAgentId ?? options?.agentId,
          sandboxToolPolicy: options?.sandbox?.enabled ? options.sandbox.tools : undefined,
          pluginMetadataSnapshot: options?.preparedModelRuntime?.metadataSnapshot,
        }));
      const listingClientCaps = await prepareSessionToolListingClientCaps({
        ...options,
        config: shared.config,
      });
      const assembly = assembleOpenClawCodingTools(
        { ...options, config: shared.config, conversationCapabilityProfile, listingClientCaps },
        skillReadResources,
        onPolicyFilter,
        preparedSurface,
        assertLoopbackConfigCurrent,
      );
      return prepareCodingToolAssemblyAsync(assembly, shared);
    },
  );
}

/** Build the SDK tool list with a fresh, source-bound exec policy. */
export function createOpenClawCodingToolsAsync(
  options?: PluginCodingToolsOptions,
): Promise<AnyAgentTool[]> {
  return createOpenClawCodingToolsInternalAsync({
    ...harnessToolSurfaceInput(options ?? {}),
    unverifiedExecutionPolicy: true,
    readDelegationConfig: undefined,
  });
}
