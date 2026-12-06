import { readCodexPluginConfig } from "./src/app-server/config-parsing.js";
import { filterCodexDynamicTools } from "./src/app-server/dynamic-tool-profile.js";

/** Projects supplied dynamic tools through the same policy used by Codex turns. */
export function filterDynamicToolNames(names: readonly string[], pluginConfig: unknown): string[] {
  return filterCodexDynamicTools(
    names.map((name) => ({ name })),
    readCodexPluginConfig(pluginConfig),
  ).map((tool) => tool.name);
}
