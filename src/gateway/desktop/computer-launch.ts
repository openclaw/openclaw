import { GATEWAY_CONFIG_SELECTION_ENV_KEYS } from "../../config/gateway-env-selection.js";

export function computerWorkerProfileEnv(env: NodeJS.ProcessEnv) {
  return Object.fromEntries(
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
}

export type NativeComputerLaunch = { argv: string[]; env: NodeJS.ProcessEnv };
export type PreparedComputerLaunch = NativeComputerLaunch & {
  cleanup?: (exit?: { acknowledged: boolean; workerPid?: number }) => Promise<void>;
  assertLogin?: (signal?: AbortSignal) => Promise<void>;
};
