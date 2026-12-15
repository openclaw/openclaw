import { pluginInstanceInvocation } from "../plugins/plugin-instance-invocation.js";
import { getPluginInstanceOwner } from "../plugins/plugin-instance-scope.js";
import { getPluginRegistryGatewayOwner } from "../plugins/registry-lifecycle.js";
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
export { captureMemoryReadSource } from "../../packages/memory-host-sdk/src/host/read-source.js";
export { memoryRecallResult } from "../agents/tools/tool-results.js";
export type { AnyAgentTool } from "../agents/tools/common.js";
export { resolveCronStyleNow } from "../agents/current-time.js";
export { resolveConfiguredAgentId, resolveDefaultAgentId } from "../agents/agent-scope.js";
export { listAgentIds, resolveSessionAgentIds } from "./agent-scope-runtime.js";
export {
  resolveMemorySearchConfig,
  resolveMemorySearchIndexConfig,
} from "../agents/memory-search.js";
export { resolveMemoryDreamingPluginConfig } from "../memory-host-sdk/dreaming.js";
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
  listMemoryArtifactProvenance,
  normalizeMemoryArtifactRelativePath,
  readMemoryArtifactProvenance,
  recordCuratedMemoryArtifactRewrite,
} from "../memory/memory-artifact-provenance.js";
export type {
  MemoryArtifactOriginClass,
  MemoryArtifactProvenance,
} from "../memory/memory-artifact-provenance.js";
export {
  clearMemoryPluginState,
  listMemoryCorpusSupplements,
  registerMemoryCapability,
} from "../plugins/memory-state.js";

export { parseAgentSessionKey } from "../routing/session-key.js";

export function captureMemoryServicePublication(): () => boolean {
  const instance = pluginInstanceInvocation.getStore()?.instance;
  const owner = instance && getPluginInstanceOwner(instance);
  return () =>
    owner !== undefined &&
    !owner.revoked &&
    getPluginRegistryGatewayOwner(owner.registry)?.current()?.plugins.includes(owner.record) ===
      true;
}
