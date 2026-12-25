import {
  createPluginInstallRecordMap,
  parsePluginInstallRecordMap,
  setPluginInstallRecordMapEntry,
} from "../config/plugin-install-record-map.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { getInstalledPluginIndexFacts } from "./installed-plugin-index-facts.js";
import type {
  InstalledPluginIndex,
  InstalledPluginInstallRecordInfo,
} from "./installed-plugin-index-types.js";

export function normalizeInstallRecordMap(
  records: Record<string, PluginInstallRecord> | undefined,
): Record<string, InstalledPluginInstallRecordInfo> {
  const normalized = parsePluginInstallRecordMap(records ?? {});
  if (!normalized) {
    throw new Error("Invalid plugin install record map");
  }
  return normalized;
}

function restoreInstallRecordMap(
  records: Readonly<Record<string, InstalledPluginInstallRecordInfo>> | undefined,
): Record<string, PluginInstallRecord> {
  const restored = parsePluginInstallRecordMap(records ?? {});
  if (!restored) {
    throw new Error("Invalid persisted plugin install record map");
  }
  return restored;
}

export function extractPluginInstallRecordsFromInstalledPluginIndex(
  index: InstalledPluginIndex | null | undefined,
): Record<string, PluginInstallRecord> {
  const facts = index ? getInstalledPluginIndexFacts(index) : undefined;
  if (!facts) {
    return restoreInstallRecordMap(index?.installRecords);
  }
  const parsed = (facts.installRecords ??= restoreInstallRecordMap(index?.installRecords));
  const records = createPluginInstallRecordMap<PluginInstallRecord>();
  for (const [pluginId, record] of Object.entries(parsed)) {
    setPluginInstallRecordMapEntry(records, pluginId, {
      ...record,
      ...(record.clawhubReleasePresentation
        ? { clawhubReleasePresentation: structuredClone(record.clawhubReleasePresentation) }
        : {}),
      ...(record.clawhubTrustReasons
        ? { clawhubTrustReasons: [...record.clawhubTrustReasons] }
        : {}),
      ...(record.contextEngineIdsByPlugin
        ? { contextEngineIdsByPlugin: structuredClone(record.contextEngineIdsByPlugin) }
        : {}),
      ...(record.acceptedSurface
        ? { acceptedSurface: structuredClone(record.acceptedSurface) }
        : {}),
    });
  }
  return records;
}
