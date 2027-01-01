import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";

export function codexCatalogHostResponseTimeoutMs(config?: OpenClawConfig): number {
  return resolveTimeoutMs("plugin.codex.catalog.host-response", 8_000, config);
}

export function codexCatalogNodeInvokeTimeoutMs(config?: OpenClawConfig): number {
  return resolveTimeoutMs("plugin.codex.catalog.node-invoke", 65_000, config);
}
