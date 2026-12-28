import { isDeepStrictEqual } from "node:util";
import type { InstalledPluginIndex } from "./installed-plugin-index-types.js";
import type { PluginSourceAdmissionReceipt } from "./plugin-source-admission.types.js";

export function preservePriorGenerationOutputs(
  previous: PluginSourceAdmissionReceipt | undefined,
  receipt: PluginSourceAdmissionReceipt,
  collected?: PluginSourceAdmissionReceipt["priorGenerationOutputs"],
): PluginSourceAdmissionReceipt {
  if (!previous) {
    return receipt;
  }
  const outputs = { ...previous.priorGenerationOutputs, ...receipt.priorGenerationOutputs };
  for (const fact of Object.values(previous.nativeNamespaces)) {
    if (fact.redirectedGeneration) {
      outputs[fact.capturedRoot] = fact.redirectedGeneration;
    }
  }
  for (const [id, witness] of Object.entries(collected ?? {})) {
    if (isDeepStrictEqual(outputs[id], witness)) {
      delete outputs[id];
    }
  }
  for (const fact of Object.values(receipt.nativeNamespaces)) {
    if (fact.redirectedGeneration) {
      delete outputs[fact.capturedRoot];
    }
  }
  if (Object.keys(outputs).length) {
    return { ...receipt, priorGenerationOutputs: outputs };
  }
  if (receipt.priorGenerationOutputs) {
    const { priorGenerationOutputs: _, ...current } = receipt;
    return current;
  }
  return receipt;
}

export function preservePluginSourceAdmissions(
  previous: InstalledPluginIndex | null,
  current: InstalledPluginIndex,
): void {
  const records = new Map(previous?.plugins.map((plugin) => [plugin.pluginId, plugin]));
  for (const plugin of current.plugins) {
    const prior = records.get(plugin.pluginId);
    if (
      prior?.sourceAdmissions &&
      prior.rootDir === plugin.rootDir &&
      prior.installRecordHash === plugin.installRecordHash
    ) {
      plugin.sourceAdmissions = { ...plugin.sourceAdmissions, ...prior.sourceAdmissions };
    }
  }
}
