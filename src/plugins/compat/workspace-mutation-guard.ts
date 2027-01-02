import type { PluginCompatRecord } from "./types.js";

export const WORKSPACE_MUTATION_GUARD_COMPAT_RECORD = {
  code: "workspace-mutation-guard-callback",
  status: "removal-pending",
  owner: "sdk",
  deprecated: "2026-10-02",
  warningStarts: "2026-10-02",
  removeAfter: "2026-12-31",
  replacement:
    "Await database preparation before ensureAgentWorkspace and use SQL-free guard.assertHost for live authority. Internal recovery predicates run on the worker transaction connection. Removal is pending until a published-plugin artifact sweep confirms migration.",
  docsPath: "/plugins/sdk-migration/how-to-migrate#workspace-mutation-guards",
  surfaces: ["api.runtime.agent.ensureAgentWorkspace.beforePersistentApply"],
  diagnostics: [
    "@deprecated JSDoc and one DEP_WORKSPACE_MUTATION_GUARD warning per process",
    "Warning explains before-dispatch timing and deprecated but allowed synchronous OpenClaw DB access",
  ],
} as const satisfies PluginCompatRecord;
