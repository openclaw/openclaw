import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { normalizePluginConfig } from "./config.js";

export function readsActiveMemorySessions(cfg: OpenClawConfig) {
  const config = normalizePluginConfig(cfg.plugins?.entries?.["active-memory"]?.config, cfg);
  return config.enabled && config.mode !== "off" && config.toolsAllow.includes("memory_search");
}
