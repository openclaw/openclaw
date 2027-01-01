import { expect, it } from "vitest";
import { loadPluginManifestRegistryCore } from "../manifest-registry.js";
import { resolveProviderContractEntriesForPluginId } from "./registry.js";

it("bundled catalog augment hooks add no rows without input", async () => {
  const pluginIds = loadPluginManifestRegistryCore({})
    .plugins.filter(
      (plugin) => plugin.origin === "bundled" && plugin.modelCatalog?.runtimeAugment === true,
    )
    .map((plugin) => plugin.id)
    .toSorted();
  const hooked = pluginIds
    .flatMap(resolveProviderContractEntriesForPluginId)
    .filter((entry) => entry.provider.augmentModelCatalog);
  expect([...new Set(hooked.map((entry) => entry.pluginId))].toSorted()).toEqual(pluginIds);
  const added: string[] = [];
  for (const { pluginId, provider } of hooked) {
    const rows = await provider.augmentModelCatalog!({ config: {}, env: {}, entries: [] });
    if (rows?.length) {
      added.push(`${pluginId}/${provider.id}: ${JSON.stringify(rows)}`);
    }
  }
  expect(added).toEqual([]);
});
