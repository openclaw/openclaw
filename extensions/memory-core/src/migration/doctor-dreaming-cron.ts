import type {
  PluginDoctorCronChange,
  PluginDoctorCronInventory,
  PluginDoctorStateMigration,
} from "openclaw/plugin-sdk/runtime-doctor-migrations";

async function planDreamingCronRepair(inventory: PluginDoctorCronInventory) {
  const { classifyDreamingCronJob } = await import("openclaw/plugin-sdk/memory-core-host-status");
  const changes: PluginDoctorCronChange[] = [];
  const warnings: string[] = [];
  for (const job of inventory.jobs) {
    if (!job.definition) {
      warnings.push(
        `Could not inspect cron job ${job.id} in ${job.storeKey}: invalid definition JSON; row retained.`,
      );
      continue;
    }
    const kind = classifyDreamingCronJob(job.definition);
    if (!kind) {
      continue;
    }
    if (kind === "ambiguous") {
      warnings.push(
        `Dreaming cron job ${job.id} in ${job.storeKey} retains a historical dreaming tag with an authored payload; review its ownership manually. Row retained.`,
      );
      continue;
    }
    if (job.invalidReason) {
      warnings.push(
        `Dreaming cron job ${job.id} in ${job.storeKey} needs cron repair (${job.invalidReason}); row retained.`,
      );
      continue;
    }
    changes.push({ job, definition: null });
  }
  return { changes, warnings };
}

function deferredCronInspection(error: unknown): string {
  return `Dreaming cron inspection remains pending; existing cron rows were retained. Retry with "openclaw doctor --fix". ${String(error)}`;
}

export const dreamingCronMigration: PluginDoctorStateMigration = {
  id: "memory-core-dreaming-cron",
  label: "memory-core dreaming cron ownership",
  doctorOnly: true,
  phase: "after-session-repair",
  collectBackupResources: () => [],
  async detectLegacyState({ context }) {
    if (!context.inspectCronJobs) {
      return null;
    }
    let inventory: PluginDoctorCronInventory;
    try {
      inventory = await context.inspectCronJobs();
    } catch (error) {
      return { preview: [deferredCronInspection(error)] };
    }
    const plan = await planDreamingCronRepair(inventory);
    const preview = [
      ...(plan.changes.length
        ? [
            `Retire ${plan.changes.length} managed dreaming cron row(s) after a verified SQLite backup.`,
          ]
        : []),
      ...plan.warnings,
    ];
    return preview.length ? { preview } : null;
  },
  async migrateLegacyState({ context }) {
    if (!context.inspectCronJobs || !context.repairCronJobs) {
      return {
        changes: [],
        warnings: [
          "Dreaming cron repair requires a host with offline Doctor cron maintenance support.",
        ],
        warningDisposition: "recoverable",
      };
    }
    let inventory: PluginDoctorCronInventory;
    try {
      inventory = await context.inspectCronJobs();
    } catch (error) {
      return {
        changes: [],
        warnings: [deferredCronInspection(error)],
        warningDisposition: "recoverable",
      };
    }
    const plan = await planDreamingCronRepair(inventory);
    if (!plan.changes.length) {
      return { changes: [], warnings: plan.warnings, warningDisposition: "recoverable" };
    }
    const result = await context.repairCronJobs(inventory, plan.changes);
    return {
      changes: result.changed
        ? [
            `Retired ${result.changed} managed dreaming cron row(s). SQLite backup: ${result.backupPath}.`,
          ]
        : [],
      warnings: [...plan.warnings, ...(result.warnings ?? [])],
      warningDisposition: "recoverable",
    };
  },
};
