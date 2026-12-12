import type {
  PluginDoctorCronChange,
  PluginDoctorCronInventory,
  PluginDoctorStateMigration,
} from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { classifyDreamingCronJob } from "openclaw/plugin-sdk/runtime-doctor-migrations";

function planDreamingCronRepair(inventory: PluginDoctorCronInventory) {
  const changes: PluginDoctorCronChange[] = [];
  const warnings: string[] = [];
  for (const job of inventory.jobs) {
    if (!job.definition) {
      continue;
    }
    const kind = classifyDreamingCronJob(job.definition);
    if (kind === "ambiguous") {
      warnings.push(
        `Job ${job.id} retains a Dreaming marker but has an authored payload; it was left unchanged.`,
      );
    } else if (kind) {
      changes.push({ job, definition: null });
    }
  }
  return { changes, warnings };
}

function deferredCronInspection(error: unknown): string {
  return `Dreaming cron inspection remains pending; existing cron rows were retained. Retry with "openclaw doctor --fix". ${String(error)}`;
}

export const dreamingCronMigration: PluginDoctorStateMigration = {
  id: "memory-core-retire-dreaming-cron",
  label: "Retire bundled Dreaming jobs",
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
    const plan = planDreamingCronRepair(inventory);
    const preview = [
      ...(plan.changes.length
        ? [
            `Retire ${plan.changes.length} Dreaming-owned cron row(s) after a verified SQLite backup.`,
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
    const plan = planDreamingCronRepair(inventory);
    if (!plan.changes.length) {
      return { changes: [], warnings: plan.warnings, warningDisposition: "recoverable" };
    }
    const result = await context.repairCronJobs(inventory, plan.changes);
    return {
      changes: result.changed
        ? [
            `Retired ${result.changed} Dreaming-owned cron row(s). SQLite backup: ${result.backupPath}.`,
          ]
        : [],
      warnings: [...plan.warnings, ...(result.warnings ?? [])],
      warningDisposition: "recoverable",
    };
  },
};
