import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-runtime";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import firecrawlPlugin from "../index.js";

export function captureFirecrawlTools(config: OpenClawConfig = {}) {
  const registeredTools = new Map<string, Parameters<OpenClawPluginApi["registerTool"]>[0]>();
  firecrawlPlugin.register(
    createTestPluginApi({
      config,
      registerTool(tool, opts) {
        if (opts?.name) {
          registeredTools.set(opts.name, tool);
        }
      },
    }),
  );
  return (name: string, context: OpenClawPluginToolContext = { config }) => {
    const factory = registeredTools.get(name);
    if (typeof factory !== "function") {
      throw new Error(`Expected registered Firecrawl tool factory: ${name}`);
    }
    const tool = factory(context);
    if (Array.isArray(tool) || !tool) {
      throw new Error(`Expected single Firecrawl tool definition: ${name}`);
    }
    return tool;
  };
}
