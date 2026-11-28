import type { PluginManifestContracts } from "./manifest.js";

export function normalizePluginToolContractNames(
  contracts: Pick<PluginManifestContracts, "tools"> | undefined,
): string[] {
  return normalizePluginToolNames(contracts?.tools);
}

/** Snapshot per-turn scopes only for tools declared by the admitting plugin. */
export function admitPluginToolBindings(
  pluginId: string,
  contracts: Pick<PluginManifestContracts, "tools"> | undefined,
  bindings: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const snapshot = structuredClone(bindings);
  const declared = normalizePluginToolContractNames(contracts);
  const foreign = Object.keys(snapshot).find((name) => !declared.includes(name));
  if (foreign !== undefined) {
    throw new Error(`Plugin "${pluginId}" cannot bind tool "${foreign}" it does not declare.`);
  }
  return snapshot;
}

export function normalizePluginToolNames(names: readonly string[] | undefined): string[] {
  return [...new Set(Array.from(names ?? [], (name) => name.trim()).filter(Boolean))];
}

export function findUndeclaredPluginToolNames(params: {
  declaredNames: readonly string[];
  toolNames: readonly string[];
}): string[] {
  const declared = new Set(normalizePluginToolNames(params.declaredNames));
  return normalizePluginToolNames(params.toolNames).filter((name) => !declared.has(name));
}
