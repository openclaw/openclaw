import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { CodexPluginConfig } from "./config-contracts.js";
import { resolveCodexAppServerRequestTimeoutMs } from "./config-options.js";
import { readCodexPluginConfig } from "./config-parsing.js";

export function resolveCodexControlRequestTimeoutMs(
  pluginConfig?: CodexPluginConfig,
  config?: OpenClawConfig,
): number {
  const raw = config?.plugins?.entries?.codex?.config;
  return resolveCodexAppServerRequestTimeoutMs(
    pluginConfig ?? (raw ? readCodexPluginConfig(raw) : undefined),
    config,
  );
}
