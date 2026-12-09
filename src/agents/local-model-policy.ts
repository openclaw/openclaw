import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getHostPowerSource, type HostPowerSource } from "../infra/host-power.js";

/** Loading and unloading of OpenClaw-managed local models for one power source. */
export type LocalModelPolicy = {
  unloadAfterMs: number /* 0 = never */;
};

/**
 * Reads models.localModels for the given power source, or the current one when omitted. The
 * value is read when accessed, so resolving the policy alone never reads the power source.
 */
export function resolveLocalModelPolicy(
  config: OpenClawConfig,
  source?: HostPowerSource,
): LocalModelPolicy {
  const settings = config.models?.localModels;
  let powerSource = source;
  // Equal columns need no power reading; on macOS and Windows a reading runs a command.
  const pick = <T>(setting: { pluggedIn?: T; onBattery?: T } | undefined, fallback: T): T => {
    const pluggedIn = setting?.pluggedIn ?? fallback;
    const onBattery = setting?.onBattery ?? fallback;
    if (pluggedIn === onBattery) {
      return pluggedIn;
    }
    powerSource ??= getHostPowerSource();
    return powerSource === "battery" ? onBattery : pluggedIn;
  };
  return {
    get unloadAfterMs() {
      return pick(settings?.unloadAfterMs, 0);
    },
  };
}
