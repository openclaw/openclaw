import { GATEWAY_CONFIG_SELECTION_ENV_KEYS } from "../../config/gateway-env-selection.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";

export function computerWorkerProfileEnv(env: NodeJS.ProcessEnv) {
  const profile = Object.fromEntries(
    [
      "HOME",
      "OPENCLAW_HOME",
      "OPENCLAW_STATE_DIR",
      "OPENCLAW_CONFIG_PATH",
      "OPENCLAW_PROFILE",
      "OPENCLAW_INCLUDE_ROOTS",
    ]
      .filter((key) => GATEWAY_CONFIG_SELECTION_ENV_KEYS.has(key) && env[key])
      .map((key) => [key, env[key]]),
  );
  if (env.OPENCLAW_TIMEOUTS) {
    const timeouts: Record<string, number> = {};
    for (const key of [
      "desktop.readiness",
      "desktop.readiness-cleanup",
      "desktop.linux-session",
      "desktop.x11-probe",
      "desktop.windows-console",
    ]) {
      const value = resolveTimeoutMs(key, 0, {}, env);
      if (value) {
        timeouts[key] = value;
      }
    }
    if (Object.keys(timeouts).length) {
      profile.OPENCLAW_TIMEOUTS = JSON.stringify(timeouts);
    }
  }
  return profile;
}

export type NativeComputerLaunch = { argv: string[]; env: NodeJS.ProcessEnv };
export type PreparedComputerLaunch = NativeComputerLaunch & {
  cleanup?: (exit?: { acknowledged: boolean; workerPid?: number }) => Promise<void>;
  assertLogin?: (signal?: AbortSignal) => Promise<void>;
};
