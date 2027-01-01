import type { PluginCompatRecord } from "./types.js";

export const MEMORY_SESSION_COMPAT_RECORDS = [
  {
    code: "memory-manager-sync-status",
    status: "removal-pending",
    owner: "sdk",
    deprecated: "2026-10-13",
    warningStarts: "2026-10-16",
    removeAfter: "2026-12-31",
    replacement:
      "Implement and await MemorySearchManager.statusAsync. Consumers of legacy manager types can await readMemorySearchManagerStatus, which retains the synchronous fallback through 2026-12-31. Removal of the status member and fallback is pending until a published-plugin artifact sweep confirms migration.",
    docsPath: "/plugins/sdk-migration/sqlite-async",
    surfaces: ["MemorySearchManager.status", "MemoryIndexManager.status"],
    diagnostics: [
      "TypeScript @deprecated annotations and a runtime warning once per plugin and method from the built-in MemoryIndexManager",
    ],
  },
  {
    code: "memory-session-sync-inventory",
    status: "removal-pending",
    owner: "sdk",
    deprecated: "2026-10-01",
    warningStarts: "2026-10-01",
    removeAfter: "2026-12-31",
    replacement:
      "Await loadArchivedSessionsAsync and resolveMemorySessionTargetsAsync from memory-core-host-engine-sessions. Synchronous readers retain their existing signatures and results through 2026-12-31. Removal is pending until a published-plugin artifact sweep confirms migration.",
    docsPath: "/plugins/sdk-migration/compatibility-policy#memory-session-inventory-readers",
    surfaces: [
      "openclaw/plugin-sdk/memory-core-host-engine-sessions.loadArchivedSessions",
      "openclaw/plugin-sdk/memory-core-host-engine-sessions.resolveMemorySessionTargets",
    ],
    diagnostics: [
      "TypeScript @deprecated annotations, migration documentation, and a runtime warning once per plugin and family",
    ],
  },
  {
    code: "memory-session-sync-metadata",
    status: "removal-pending",
    owner: "sdk",
    deprecated: "2026-10-11",
    warningStarts: "2026-10-11",
    removeAfter: "2026-12-31",
    replacement:
      "Await loadMemorySessionMetadataAsync and loadMemorySessionMetadataBatchAsync from memory-core-host-engine-sessions. Bundled ingestion uses the history worker; the synchronous metadata reader retains its signature through 2026-12-31. Removal is pending until a published-plugin artifact sweep confirms migration.",
    docsPath: "/plugins/sdk-migration/compatibility-policy#memory-session-inventory-readers",
    surfaces: ["openclaw/plugin-sdk/memory-core-host-engine-sessions.loadMemorySessionMetadata"],
    diagnostics: [
      "TypeScript @deprecated annotations, migration documentation, and one shared DEP_PLUGIN_SDK warning per plugin and memory-session family on main-thread legacy use",
    ],
  },
] as const satisfies readonly PluginCompatRecord[];
