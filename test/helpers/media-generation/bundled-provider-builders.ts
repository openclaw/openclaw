import type { OpenClawPluginApi } from "../../../src/plugins/types.js";
import { loadBundledPluginFacade } from "../../../src/test-utils/bundled-plugin-public-surface.js";

type BundledPluginEntryModule = {
  default: {
    register(api: OpenClawPluginApi): void;
  };
};

export async function loadBundledProviderPlugin(
  pluginId: string,
): Promise<BundledPluginEntryModule["default"]> {
  const module = await loadBundledPluginFacade<BundledPluginEntryModule>({
    pluginId,
    artifactBasename: "index.js",
  });
  return module.default;
}
