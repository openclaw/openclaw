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
    const remove = context.deletePluginStateEntriesIfUnchanged;
    if (!read || !repair || !remove) {
      throw new Error("Dreaming state cleanup requires backed-up Doctor repair.");
    }
    const changes: string[] = [];
    const warnings: string[] = [];
    const batches: Array<{ namespace: string; entries: ReturnType<typeof read> }> = [];
    for (const namespace of retiredNamespaces) {
      let after: string | undefined;
      while (true) {
        const entries = read(namespace, { prefix: "", after, limit: 512 });
        if (!entries.length) {
          break;
        }
        batches.push({ namespace, entries });
        after = entries.at(-1)!.key;
      }
    }
    const [first, ...remaining] = batches;
    const counts = new Map<string, number>();
    if (first) {
      const result = await repair(
        first.namespace,
        first.entries.map((entry) => ({ entry, remove: true })),
        {
          backupEntries: remaining,
        },
      );
      changes.push(...result.changes);
      warnings.push(...result.warnings);
      counts.set(first.namespace, first.entries.length);
      for (const batch of remaining) {
        const deletion = remove(batch.namespace, batch.entries);
        counts.set(batch.namespace, (counts.get(batch.namespace) ?? 0) + deletion.deleted);
        if (deletion.changed) {
          warnings.push(
            `Preserved ${deletion.changed} changed ${batch.namespace} row(s); rerun Doctor.`,
          );
        }
      }
    }
    for (const [namespace, removed] of counts) {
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
