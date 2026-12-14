import type { PluginManifestRecord } from "./manifest-registry.js";

/** Only IDs owned by this plugin can join a tool presentation. Never grant through aliases. */
export function manifestToolPolicyNames(
  plugin: Pick<PluginManifestRecord, "id" | "toolMetadata">,
  name: string,
): string[] {
  return [
    name,
    ...(plugin.toolMetadata?.[name]?.policyOperations ?? []).map((id) => `${plugin.id}_${id}`),
  ];
}
