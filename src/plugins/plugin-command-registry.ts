import type { PluginCommandRegistration, PluginRegistry } from "./registry-types.js";

export function toRegisteredPluginCommand(entry: PluginCommandRegistration) {
  return {
    ...entry.command,
    pluginId: entry.pluginId,
    pluginName: entry.pluginName,
    pluginRoot: entry.rootDir,
    trustedOwnerStatusExposure: entry.trustedOwnerStatusExposure,
  };
}

export function listRegisteredPluginCommands(registry: PluginRegistry) {
  return registry.commands.map(toRegisteredPluginCommand);
}
