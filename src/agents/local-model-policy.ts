import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getHostPowerSource, type HostPowerSource } from "../infra/host-power.js";

/** Loading and unloading of OpenClaw-managed local models for one power source. */
export type LocalModelPolicy = {
  preloadOnChatOpen: boolean;
  unloadAfterMs: number /* 0 = never */;
};

/**
 * Reads models.localModels for the given power source, or the current one when omitted. Each
 * value is read when accessed, so reading one value never reads the power source for the other.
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
    get preloadOnChatOpen() {
      return pick(settings?.preloadOnChatOpen, true);
    },
    get unloadAfterMs() {
      return pick(settings?.unloadAfterMs, 0);
    },
  };
}
