import {
  normalizeTrimmedStringList,
  uniqueStrings,
} from "@openclaw/normalization-core/string-normalization";
import type { OpenClawConfig } from "../config/config.js";
import { loadBundledPluginPublicSurfaceModuleSyncCore } from "./facade-loader.js";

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

const MAX_ACTIVE_MEMORY_TOOLS_ALLOW = 32;
const ACTIVE_MEMORY_RESERVED_TOOLS_ALLOW = new Set([
  "*",
  "agents_list",
  "apply_patch",
  "browser",
  "canvas",
  "cron",
  "edit",
  "exec",
  "gateway",
  "heartbeat_respond",
  "heartbeat_response",
  "image",
  "image_generate",
  "message",
  "music_generate",
  "nodes",
  "pdf",
  "process",
  "read",
  "session_status",
  "sessions_history",
  "sessions_list",
  "sessions_send",
  "sessions_spawn",
  "sessions_yield",
  "subagents",
  "tts",
  "progress_card",
  "video_generate",
  "web_fetch",
  "web_search",
  "write",
]);

export function normalizeActiveMemoryToolsAllow(value: unknown): string[] | undefined {
  const tools = uniqueStrings(normalizeTrimmedStringList(value).map((name) => name.toLowerCase()))
    .filter((name) => !name.startsWith("group:") && !ACTIVE_MEMORY_RESERVED_TOOLS_ALLOW.has(name))
    .slice(0, MAX_ACTIVE_MEMORY_TOOLS_ALLOW);
  return tools.length > 0 ? tools : undefined;
}
