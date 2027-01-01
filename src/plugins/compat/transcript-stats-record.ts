import type { PluginCompatRecord } from "./types.js";

export const TRANSCRIPT_STATS_COMPAT_RECORD = {
  code: "session-transcript-sync-statistics",
  status: "removal-pending",
  owner: "sdk",
  removeAfter: "2026-12-31",
  deprecated: "2026-10-11",
  warningStarts: "2026-10-11",
  replacement:
    "Await readTranscriptStatsAsync from session-store-runtime, or readTranscriptStatsBatchReadOnlyAsync and statSessionEntry from memory-core-host-engine-sessions. Batch reads preserve input order, duplicate IDs, and null results for unavailable stores through the existing history worker. Worker-local kernels and supplied statistics may retain direct synchronous reads; legacy main-thread SDK calls remain compatible through 2026-12-31. Removal is pending until a published-plugin artifact sweep confirms migration.",
  docsPath: "/plugins/sdk-migration/how-to-migrate#await-transcript-statistics",
  surfaces: [
    "openclaw/plugin-sdk/session-store-runtime.readTranscriptStatsSync",
    "openclaw/plugin-sdk/memory-core-host-engine-sessions.readTranscriptStatsBatchReadOnlySync",
    "openclaw/plugin-sdk/memory-core-host-engine-sessions.statSessionEntrySync",
  ],
  diagnostics: [
    "TypeScript @deprecated annotations and one shared DEP_PLUGIN_SDK warning per plugin and session-store family on main-thread legacy use; worker-local reads do not warn",
  ],
} as const satisfies PluginCompatRecord;
