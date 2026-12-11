import type { PluginDoctorStateMigration } from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { resolveConfiguredWorkspaces } from "./doctor-workspaces.js";
import {
  emptyRetiredDreamingDirectories,
  removeEmptyRetiredDreamingDirectories,
} from "./retired-dreaming-output.js";

const retiredNamespaces = ["dreaming-daily-ingestion", "dreaming-daily-provenance"];

export const dreamingStateMigration: PluginDoctorStateMigration = {
  id: "memory-core-retire-dreaming-state",
  label: "Retire unused Dreaming state",
  doctorOnly: true,
  phase: "after-session-repair",
  collectBackupResources: () => [],
  async detectLegacyState({ config, env, context }) {
    const read = context.readPluginStateEntriesInKeyRange;
    if (!read) {
      throw new Error("Dreaming state cleanup requires Doctor state inspection.");
    }
    const preview: string[] = [];
    for (const namespace of retiredNamespaces) {
      if (read(namespace, { prefix: "", limit: 1 }).length) {
        preview.push(`Remove retired ${namespace} rows after a verified SQLite backup.`);
      }
    }
    for (const workspace of await resolveConfiguredWorkspaces(config, env)) {
      for (const directory of await emptyRetiredDreamingDirectories(workspace)) {
        preview.push(`Remove empty retired Dreaming directory: ${directory}`);
      }
    }
    return preview.length ? { preview } : null;
  },
  async migrateLegacyState({ config, env, context }) {
    const read = context.readPluginStateEntriesInKeyRange;
    const repair = context.repairPluginStateEntries;
    if (!read || !repair) {
      throw new Error("Dreaming state cleanup requires backed-up Doctor repair.");
    }
    const changes: string[] = [];
    const warnings: string[] = [];
    for (const namespace of retiredNamespaces) {
      let removed = 0;
      while (true) {
        const rows = read(namespace, { prefix: "", limit: 512 });
        if (!rows.length) {
          break;
        }
        const result = await repair(
          namespace,
          rows.map((entry) => ({ entry, remove: true })),
        );
        changes.push(...result.changes);
        warnings.push(...result.warnings);
        removed += rows.length;
      }
      if (removed) {
        changes.push(`Removed ${removed} retired ${namespace} row(s).`);
      }
    }
    for (const workspace of await resolveConfiguredWorkspaces(config, env)) {
      for (const directory of await removeEmptyRetiredDreamingDirectories(workspace)) {
        changes.push(`Removed empty retired Dreaming directory: ${directory}`);
      }
    }
    return { changes, warnings };
  },
};
