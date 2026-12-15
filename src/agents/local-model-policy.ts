import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getHostPowerSource } from "../infra/host-power.js";

export const DEFAULT_LOCAL_MODEL_UNLOAD_AFTER_MS = { pluggedIn: 0, onBattery: 10 * 60_000 };

function readUnloadAfterMs(config: OpenClawConfig) {
  const configured = config.models?.localModels?.unloadAfterMs;
  return {
    pluggedIn: configured?.pluggedIn ?? DEFAULT_LOCAL_MODEL_UNLOAD_AFTER_MS.pluggedIn,
    onBattery: configured?.onBattery ?? DEFAULT_LOCAL_MODEL_UNLOAD_AFTER_MS.onBattery,
  };
}

export function unloadAfterDependsOnPower(config: OpenClawConfig): boolean {
  const { pluggedIn, onBattery } = readUnloadAfterMs(config);
  return pluggedIn !== onBattery;
}

/** Unload time for managed local models on the current power source; 0 never unloads. */
export function resolveLocalModelUnloadAfterMs(config: OpenClawConfig): number {
  const { pluggedIn, onBattery } = readUnloadAfterMs(config);
  if (pluggedIn === onBattery) {
    return pluggedIn;
  }
  return getHostPowerSource() === "battery" ? onBattery : pluggedIn;
}
