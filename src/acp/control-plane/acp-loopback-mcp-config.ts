import type { OpenClawConfig } from "../../config/types.openclaw.js";

/** Returns true when `plugins.entries.acpx.config.mcpHttpBridge` is explicitly opted in. */
export function isAcpLoopbackMcpBridgeEnabled(cfg?: OpenClawConfig): boolean {
  const acpxEntry = cfg?.plugins?.entries?.acpx;
  if (!acpxEntry || acpxEntry.enabled === false) {
    return false;
  }
  const config = acpxEntry.config;
  return Boolean(
    config &&
    typeof config === "object" &&
    (config as Record<string, unknown>).mcpHttpBridge === true,
  );
}
