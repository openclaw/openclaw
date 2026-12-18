import type { PluginInstallRecord } from "../config/types.plugins.js";

export function isManagedPluginSnapshotSource(record: PluginInstallRecord): boolean {
  return record.source !== "path" && Boolean(record.installPath?.trim());
}
