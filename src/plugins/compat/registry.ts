import { PLUGIN_COMPAT_RECORDS } from "./registry-records.js";
import type { PluginCompatRecord } from "./types.js";

export type PluginCompatCode = (typeof PLUGIN_COMPAT_RECORDS)[number]["code"];
type KnownPluginCompatRecord = PluginCompatRecord<PluginCompatCode>;

export function listPluginCompatRecords(): readonly KnownPluginCompatRecord[] {
  return PLUGIN_COMPAT_RECORDS;
}
export function buildDeprecatedPluginSdkSubpaths() {
  return new Map(
    listPluginCompatRecords().flatMap((record) =>
      record.status === "deprecated" || record.status === "removal-pending"
        ? record.surfaces
            .filter((surface) => /^openclaw\/plugin-sdk\/[a-z0-9-]+$/u.test(surface))
            .map((surface) => [surface, record] as const)
        : [],
    ),
  );
}

export function normalizePluginSdkSpecifier(specifier: string) {
  return specifier
    .replace(/^@openclaw\/plugin-sdk\//u, "openclaw/plugin-sdk/")
    .replace(/\.js$/u, "");
}
