import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { NormalizedPluginsConfig } from "./config-normalization-shared.js";

export function samePluginLoadInput(left: string | undefined, right: string | undefined): boolean {
  return (
    left === right ||
    (left !== undefined &&
      right !== undefined &&
      isDeepStrictEqual(JSON.parse(left), JSON.parse(right)))
  );
}

export function resolvePluginRegistrationConfigKey(params: {
  runtimeEntries: NormalizedPluginsConfig["entries"];
  sourceEntries: NormalizedPluginsConfig["entries"];
}): string {
  const { runtimeEntries, sourceEntries } = params;
  const pluginIds = new Set([...Object.keys(runtimeEntries), ...Object.keys(sourceEntries)]);
  const inputs = [...pluginIds].toSorted().flatMap((pluginId) => {
    const { enabled: _enabled, ...runtime } = runtimeEntries[pluginId] ?? {};
    const sourceConfig = sourceEntries[pluginId]?.config;
    const registration = { ...runtime, sourceConfig };
    return Object.values(registration).some((value) => value !== undefined)
      ? [[pluginId, registration]]
      : [];
  });
  return createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
}
