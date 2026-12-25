import type { SessionEntrySnapshotRow } from "./session-entry-storage.types.js";
import type { InternalSessionEntry } from "./types.js";

export const sessionEntrySnapshotColumnsDefinition = [
  ["sessionDiffBaseline", "session_diff_baseline_json"],
  ["skillsSnapshot", "skills_snapshot_json"],
  ["systemPromptReport", "system_prompt_report_json"],
] as const;

export type SessionEntrySnapshotField = (typeof sessionEntrySnapshotColumnsDefinition)[number][0];
export type SessionEntryProjection = "full" | "list" | readonly SessionEntrySnapshotField[];

export function projectSessionRowEntry(entry: InternalSessionEntry): InternalSessionEntry {
  if (
    !("pluginDebugEntries" in entry) &&
    !("pluginExtensionSlotKeys" in entry) &&
    !("toolUsageRankingSeed" in entry) &&
    !("sessionDiffBaseline" in entry) &&
    !("skillsSnapshot" in entry) &&
    !("systemPromptReport" in entry)
  ) {
    return entry;
  }
  const {
    pluginDebugEntries: _debug,
    pluginExtensionSlotKeys: _slots,
    toolUsageRankingSeed: _ranking,
    sessionDiffBaseline: _baseline,
    skillsSnapshot: _skills,
    systemPromptReport: _report,
    ...rowEntry
  } = entry;
  return rowEntry;
}

export function attachSessionEntrySnapshots<T extends object>(
  entry: T,
  row: SessionEntrySnapshotRow,
  projection: SessionEntryProjection = "full",
): T {
  for (const [field, alias] of sessionEntrySnapshotColumnsDefinition) {
    if (projection !== "full" && (projection === "list" || !projection.includes(field))) {
      Reflect.deleteProperty(entry, field);
      continue;
    }
    const valueJson = row[alias];
    if (valueJson != null) {
      const value: unknown = JSON.parse(valueJson);
      Object.assign(entry, { [field]: value });
    }
  }
  return entry;
}
