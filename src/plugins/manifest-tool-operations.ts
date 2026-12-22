import type { PluginManifestRecord } from "./manifest-registry.js";

export function manifestToolPolicyNames(
  plugin: Pick<PluginManifestRecord, "id" | "toolMetadata">,
  name: string,
): string[] {
  return [
    name,
    ...(plugin.toolMetadata?.[name]?.policyOperations ?? []).map((id) => `${plugin.id}_${id}`),
  ];
}
