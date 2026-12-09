import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { createLinuxNodeCommands } from "./src/commands.js";
import { createLinuxNodePluginConfigSchema, resolveLinuxNodePluginConfig } from "./src/config.js";

export default definePluginEntry({
  id: "linux-node",
  name: "Linux Node",
  description: "Desktop notifications, camera capture, and location for Linux node hosts.",
  configSchema: createLinuxNodePluginConfigSchema,
  register(api) {
    const config = resolveLinuxNodePluginConfig(api.pluginConfig);
    for (const command of createLinuxNodeCommands(config)) {
      api.registerNodeHostCommand(command);
    }

    api.registerNodeInvokePolicy({
      commands: manifest.nodeCommands.defaults.linux,
      defaultPlatforms: ["linux"],
      handle: async (ctx) => await ctx.invokeNode(),
    });
    api.registerNodeInvokePolicy({
      commands: manifest.nodeCommands.dangerous,
      dangerous: true,
      handle: async (ctx) => await ctx.invokeNode(),
    });
  },
});
