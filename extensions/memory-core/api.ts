export type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
export { prewarmMemorySearchWorker } from "./prewarm-api.js";
export type {
  MemoryEmbeddingProbeResult,
  MemoryProviderStatus,
  MemorySyncProgressUpdate,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
export {
  dedupeDreamDiaryEntries,
  removeBackfillDiaryEntries,
  writeBackfillDiaryEntries,
} from "./src/memory-backfill-diary.js";
export { previewGroundedRemMarkdown } from "./src/rem-evidence.js";
export { configureMemoryCoreState } from "./src/memory-state.js";
export { filterMemorySearchHitsBySessionVisibility } from "./src/session-search-visibility.js";
export { captureMemoryRebuildNotice } from "./src/memory-rebuild-notice.js";
export { inspectMemoryIndexPresence } from "./src/memory/manager-status-presence.runtime.js";
export {
  MEMORY_MANAGED_LOCAL_EMBEDDING_SETUP_CHECK_ID,
  pluginStateIsolatedDoctorCheckIds,
  registerMemoryCoreDoctorChecks,
} from "./src/doctor-health.js";
export { MISSING_LOCAL_MEMORY_EMBEDDING_PROVIDER_MESSAGE } from "./src/memory/local-embedding-provider.js";
