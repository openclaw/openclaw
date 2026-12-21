import type { InternalSessionEntry } from "./types.js";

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
