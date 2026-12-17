import { isDeepStrictEqual } from "node:util";
import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  getPluginInstallRecordMapEntry,
  parsePluginInstallRecordMap,
} from "../config/plugin-install-record-map.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { DEFERRED_PLUGIN_MIGRATION_RUN_PREFIX } from "./deferred-plugin-migrations.contract.js";
import {
  PluginCohortMigrationRowSchema,
  type PluginCohortMigrationPublication,
  type PluginCohortRecovery,
} from "./update-plugin-cohort-schema.js";

type RecordChange = Extract<
  PluginCohortRecovery["publications"][number],
  { kind: "records" }
>["records"][number];

type PluginCohortChangeEntry = { pluginId: string; before?: unknown; after?: unknown };

function foldPluginCohortChanges<T extends PluginCohortChangeEntry>(
  entries: Iterable<T>,
  discontinuityMessage: (pluginId: string) => string,
): ReadonlyMap<string, T> {
  const folded = new Map<string, T>();
  for (const entry of entries) {
    const previous = folded.get(entry.pluginId);
    if (previous && !isDeepStrictEqual(previous.after, entry.before)) {
      throw new Error(discontinuityMessage(entry.pluginId));
    }
    folded.set(entry.pluginId, { ...entry, before: previous ? previous.before : entry.before });
  }
  return folded;
}

function assertPluginCohortDatabaseRestore<T extends PluginCohortChangeEntry>(
  ids: Iterable<string>,
  readBefore: (id: string) => unknown,
  readRetained: (id: string) => unknown,
  changes: ReadonlyMap<string, T>,
  subject: string,
  preservedLabel: string,
): void {
  for (const id of ids) {
    const before = readBefore(id);
    const retained = readRetained(id);
    const change = changes.get(id);
    if (change && !isDeepStrictEqual(before, change.before)) {
      throw new Error(`${subject} ${id} has no matching database backup preimage.`);
    }
    if (
      !isDeepStrictEqual(retained, before) &&
      !(change && isDeepStrictEqual(retained, change.after))
    ) {
      throw new Error(
        `${subject} ${id} changed outside the update; database rollback preserved ${preservedLabel}.`,
      );
    }
  }
}

export function foldPluginCohortRecordPublications(
  publications: PluginCohortRecovery["publications"],
): ReadonlyMap<string, RecordChange> {
  return foldPluginCohortChanges(
    publications.flatMap((p) => (p.kind === "records" ? p.records : [])),
    (id) => `Plugin ${id} changed between update publications; cohort recovery preserved it.`,
  );
}

function readInstallRecords(raw: string | undefined): Record<string, PluginInstallRecord> {
  if (raw === undefined) {
    return {};
  }
  const value: unknown = safeParseJson(raw);
  const records =
    isRecord(value) && isRecord(value.index)
      ? parsePluginInstallRecordMap(value.index.installRecords)
      : null;
  if (!records) {
    throw new Error("Database rollback cannot compare invalid canonical plugin install records.");
  }
  return records;
}

export function assertPluginCohortDatabaseRestoreRecords(
  publications: PluginCohortRecovery["publications"],
  baselineRaw: string | undefined,
  currentRaw: string | undefined,
): void {
  const baseline = readInstallRecords(baselineRaw);
  const current = readInstallRecords(currentRaw);
  const changes = foldPluginCohortRecordPublications(publications);
  assertPluginCohortDatabaseRestore(
    new Set([...Object.keys(baseline), ...Object.keys(current), ...changes.keys()]),
    (id) => getPluginInstallRecordMapEntry(baseline, id),
    (id) => getPluginInstallRecordMapEntry(current, id),
    changes,
    "Plugin",
    "it",
  );
}

export function foldPluginCohortMigrationPublications(
  publications: readonly PluginCohortMigrationPublication[],
): ReadonlyMap<string, PluginCohortMigrationPublication["rows"][number]> {
  return foldPluginCohortChanges(
    publications.flatMap((p) => p.rows),
    (id) =>
      `Plugin migration obligation changed between update publications: ${id}. Recovery preserved the decisions.`,
  );
}

export type PluginCohortDatabaseMigrationRow = {
  id: string;
  started_at: number;
  finished_at: number | null;
  status: string;
  report_json: string;
};

function readMigrationRows(rows: readonly PluginCohortDatabaseMigrationRow[]) {
  return new Map(
    rows.map((row) => [
      row.id.slice(DEFERRED_PLUGIN_MIGRATION_RUN_PREFIX.length),
      PluginCohortMigrationRowSchema.parse({
        startedAt: row.started_at,
        finishedAt: row.finished_at,
        status: row.status,
        reportJson: row.report_json,
      }),
    ]),
  );
}

export function assertPluginCohortDatabaseRestoreMigrations(
  publications: PluginCohortRecovery["publications"],
  baselineRows: readonly PluginCohortDatabaseMigrationRow[],
  currentRows: readonly PluginCohortDatabaseMigrationRow[],
): void {
  const baseline = readMigrationRows(baselineRows);
  const current = readMigrationRows(currentRows);
  const changes = foldPluginCohortMigrationPublications(
    publications.filter((p) => p.kind === "plugin-migrations"),
  );
  assertPluginCohortDatabaseRestore(
    new Set([...baseline.keys(), ...current.keys(), ...changes.keys()]),
    (id) => baseline.get(id),
    (id) => current.get(id),
    changes,
    "Plugin migration",
    "the later decision",
  );
}
