import { isRecord } from "@openclaw/normalization-core/record-coerce";

// Persisted identifiers from the released Memory Core scheduler. Names alone are
// not ownership: ordinary automations can use the same names.
const DECLARATION = "memory-core:memory-dreaming-promotion";
const SWEEP = "__openclaw_memory_core_short_term_promotion_dream__";
const LEGACY_IDENTIFIERS = [
  ["Memory Dreaming Promotion", "[managed-by=memory-core.short-term-promotion]", SWEEP],
  [
    "Memory Light Dreaming",
    "[managed-by=memory-core.dreaming.light]",
    "__openclaw_memory_core_light_sleep__",
  ],
  [
    "Memory REM Dreaming",
    "[managed-by=memory-core.dreaming.rem]",
    "__openclaw_memory_core_rem_sleep__",
  ],
] as const;

export function isRetiredDreamingJob(definition: Record<string, unknown> | null): boolean {
  if (definition?.declarationKey === DECLARATION) {
    return true;
  }
  if (!definition || definition.declarationKey != null || !isRecord(definition.payload)) {
    return false;
  }
  const { description, name, payload } = definition;
  const token =
    payload.kind === "systemEvent"
      ? payload.text
      : payload.kind === "agentTurn"
        ? payload.message
        : undefined;
  return LEGACY_IDENTIFIERS.some(
    ([legacyName, tag, event]) =>
      (typeof description === "string" &&
        description.includes(tag) &&
        (token === event || token === SWEEP)) ||
      (name === legacyName &&
        token === event &&
        (event === SWEEP || payload.kind === "systemEvent")),
  );
}

export async function planDreamingCronRetirement(env: NodeJS.ProcessEnv) {
  const { inspectCronJobsForDoctor, repairCronJobsForDoctor } = await import("./store-repair.js");
  const inventory = await inspectCronJobsForDoctor({ env });
  const jobs = inventory.jobs.filter((job) => isRetiredDreamingJob(job.definition));
  const mismatch = jobs.find((job) => job.invalidReason === "declaration-key-mismatch");
  if (mismatch) {
    throw new Error(
      `Dreaming cron job ${mismatch.id} has conflicting ownership metadata. Back up the state database and resolve the conflicting declaration keys before restarting.`,
    );
  }
  if (!jobs.length) {
    return null;
  }
  const { resolveOpenClawStateSqlitePath } =
    await import("../../../state/openclaw-state-db.paths.js");
  const databasePath = resolveOpenClawStateSqlitePath(env);
  return {
    databasePath,
    async apply() {
      const { getOpenClawDatabaseMaintenanceScope } =
        await import("../../../state/openclaw-state-db-async-lifecycle.js");
      const maintenance = getOpenClawDatabaseMaintenanceScope();
      if (!maintenance?.ownsSchemaMaintenance) {
        throw new Error("Dreaming cron retirement requires exclusive state maintenance.");
      }
      const assertCurrent = () => maintenance.assertDatabaseAccess(databasePath);
      const result = await repairCronJobsForDoctor(
        { env },
        { assertCurrent, assertOwnedInTransaction: assertCurrent },
        inventory,
        jobs.map((job) => ({ job, definition: null })),
      );
      return {
        changes: [
          "Retired " +
            result.changed +
            " Dreaming-owned cron job(s). Verified pre-repair database backup: " +
            result.backupPath +
            ".",
        ],
        warnings: result.warnings ?? [],
      };
    },
  };
}
