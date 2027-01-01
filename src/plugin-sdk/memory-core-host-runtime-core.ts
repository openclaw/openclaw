import { resolveAgentConfig } from "../agents/agent-scope.js";
import { isToolAllowedByPolicies } from "../agents/tool-policy-match.js";
import { buildPluginToolGroups, expandPolicyWithPluginGroups } from "../agents/tool-policy.js";
import type { OpenClawConfig } from "../config/config.js";
import { loadBundledPluginPublicSurfaceModuleSyncCore } from "./facade-loader.js";

export async function readsActiveMemorySessions(cfg: OpenClawConfig, agentId: string) {
  const recall = loadBundledPluginPublicSurfaceModuleSyncCore<{
    readsActiveMemorySessions: (config: OpenClawConfig) => boolean;
  }>({ dirName: "active-memory", artifactBasename: "api.js" });
  if (!recall.readsActiveMemorySessions(cfg)) {
    return false;
  }

  const { resolveConfiguredToolPolicies } = await import("../agents/agent-tools.policy.js");
  const { resolveSandboxRuntimeSettings } = await import("../agents/sandbox/config.js");
  const agent = resolveAgentConfig(cfg, agentId);
  const policies = resolveConfiguredToolPolicies({
    cfg,
    agentId,
    agentTools: agent?.tools,
    sandboxMode: resolveSandboxRuntimeSettings(cfg.agents?.defaults?.sandbox, agent?.sandbox).mode,
  });
  const groups = buildPluginToolGroups({
    tools: [{ name: "memory_search" }],
    toolMeta: () => ({ pluginId: "memory-core" }),
  });
  return isToolAllowedByPolicies(
    "memory_search",
    policies.map((policy) => expandPolicyWithPluginGroups(policy, groups)),
  );
}

export async function readsVoiceCallSessions(
  cfg: OpenClawConfig,
  agentId: string,
  inCall: boolean,
): Promise<boolean> {
  try {
    return await loadBundledPluginPublicSurfaceModuleSyncCore<{
      readsVoiceCallSessions: typeof readsVoiceCallSessions;
    }>({ dirName: "voice-call", artifactBasename: "fast-context-api.js" }).readsVoiceCallSessions(
      cfg,
      agentId,
      inCall,
    );
  } catch {
    return false;
  }
}

export { SILENT_REPLY_TOKEN } from "../../packages/memory-host-sdk/src/runtime-core.js";
export { resolveRememberAcrossConversations } from "../../packages/memory-host-sdk/src/host/config-utils.js";
export { resolveEffectiveCompactionReserveTokens } from "../agents/agent-compaction-constants.js";
export { DEFAULT_AGENT_COMPACTION_RESERVE_TOKENS_FLOOR } from "../agents/agent-settings.js";
export {
  asToolParamsRecord,
  jsonResult,
  readFiniteNumberParam,
  readPositiveIntegerParam,
  readToolStringParam as readStringParam,
} from "../agents/tools/common.js";
export type { AnyAgentTool } from "../agents/tools/common.js";
export { resolveCronStyleNow } from "../agents/current-time.js";
export { resolveConfiguredAgentId, resolveDefaultAgentId } from "../agents/agent-scope.js";
export { resolveAgentOperationAgentId } from "../agents/agent-scope-config.js";
export { listAgentIds, resolveSessionAgentIds } from "./agent-scope-runtime.js";
export {
  resolveMemorySearchConfig,
  resolveMemorySearchIndexConfig,
  resolveMemorySearchSourceConfig,
} from "../agents/memory-search.js";
export { parseNonNegativeByteSize } from "../config/byte-size.js";
export { resolveRuntimeConfigCacheKey } from "../config/config.js";
export { getRuntimeConfig } from "./runtime-config-legacy.js";
export type { OpenClawConfig } from "../config/config.js";
export { resolveStateDir } from "../config/paths.js";
export { resolveCanonicalMainSessionKey } from "../config/sessions/main-session-key.js";
export { resolveSessionTranscriptsDirForAgent } from "../config/sessions/paths.js";
export type { MemoryCitationsMode } from "../config/types.memory.js";

export type {
  MemoryCorpusSearchResult,
  MemoryFlushFilePlanDraft,
  MemoryFlushPlan,
  MemoryFlushToolsPlan,
  MemoryPluginRuntime,
  MemoryPromptSectionBuilder,
  MemoryProviderFlushPlanResolver,
} from "../plugins/memory-state.js";
export {
  captureMemoryReadSource,
  listMemoryArtifactProvenance,
  normalizeMemoryArtifactRelativePath,
  readMemoryArtifactProvenance,
  recordCuratedMemoryArtifactRewrite,
} from "../memory/memory-artifact-provenance-deprecated.js";
export type {
  MemoryArtifactOriginClass,
  MemoryArtifactProvenance,
} from "../memory/memory-artifact-provenance-deprecated.js";
export { memoryRecallResult } from "../agents/tools/tool-results.js";
export { listHistoricalMemoryArtifactWrites } from "../memory/memory-artifact-history.js";
export {
  clearMemoryPluginState,
  listMemoryCorpusSupplements,
  registerMemoryCapability,
} from "../plugins/memory-state.js";

export { parseAgentSessionKey } from "../routing/session-key.js";
