import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { loadOpenClawPlugins } from "../../plugins/loader.js";
import type { PluginRegistry } from "../../plugins/registry-types.js";
import { resetPluginRuntimeStateForTest } from "../../plugins/runtime.js";
import { shareVitestModuleGraphWithBundledPlugin } from "../../plugins/test-helpers/vitest-plugin-host-graph.js";

function withWorkshopPlugin(config: OpenClawConfig = {}): OpenClawConfig {
  const allow = config.plugins?.allow;
  return {
    ...config,
    plugins: {
      ...config.plugins,
      enabled: true,
      ...(allow ? { allow: [...new Set([...allow, "skill-workshop"])] } : {}),
    },
  };
}

export async function shareCoreWithWorkshopPluginForTest(): Promise<() => void> {
  return await shareVitestModuleGraphWithBundledPlugin("skill-workshop");
}

export async function activateWorkshopPluginForTest(
  config: OpenClawConfig = {},
  workspaceDir?: string,
): Promise<{
  registry: PluginRegistry;
  reset: () => void;
}> {
  const restoreBundledDir = await shareCoreWithWorkshopPluginForTest();
  const registry = loadOpenClawPlugins({
    config: withWorkshopPlugin(config),
    workspaceDir,
    onlyPluginIds: ["skill-workshop"],
    cache: false,
    activate: true,
  });
  const record = registry.plugins.find((plugin) => plugin.id === "skill-workshop");
  if (record?.status !== "loaded") {
    throw new Error(
      `skill-workshop did not load: ${record?.status ?? "missing"} ${record?.error ?? ""}`,
    );
  }
  return {
    registry,
    reset: () => {
      resetPluginRuntimeStateForTest();
      restoreBundledDir();
    },
  };
}
