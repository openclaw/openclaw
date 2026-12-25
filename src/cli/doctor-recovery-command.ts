import { AsyncLocalStorage } from "node:async_hooks";
import { resolveStateDir } from "../config/state-dir.js";
import { formatRecoveryCommand } from "./command-format.js";
import { isValidProfileName } from "./profile-name.js";

type DoctorSelection = {
  profile?: string;
  stateDir: string;
  configPath?: string;
  gatewayPort?: string;
};

const recovery = new AsyncLocalStorage<DoctorSelection | undefined>();

export function withDoctorRecoveryContext<T>(run: () => T, explicitProfile?: string | null): T {
  // An explicit flag already pinned its target. Otherwise compare the original shell
  // with the inspected target after both CLI and config-directory dotenv loading.
  const initial = explicitProfile
    ? undefined
    : {
        profile: process.env.OPENCLAW_PROFILE?.trim(),
        stateDir: resolveStateDir(),
        configPath: process.env.OPENCLAW_CONFIG_PATH,
        gatewayPort: process.env.OPENCLAW_GATEWAY_PORT,
      };
  return recovery.run(initial, run);
}

export function formatDoctorRecoveryCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const profile = env.OPENCLAW_PROFILE?.trim();
  const initial = recovery.getStore();
  const fromDotEnv =
    initial &&
    profile &&
    isValidProfileName(profile) &&
    (!initial.profile ||
      initial.stateDir !== resolveStateDir(env) ||
      initial.configPath !== env.OPENCLAW_CONFIG_PATH ||
      (profile === "dev" && initial.gatewayPort !== env.OPENCLAW_GATEWAY_PORT));
  const inheritedDev = profile === "dev" && !env.OPENCLAW_GATEWAY_PORT?.trim();
  if (!fromDotEnv && !inheritedDev) {
    return formatRecoveryCommand(command, env);
  }
  const targeted = formatRecoveryCommand(command, {
    OPENCLAW_CONTAINER_HINT: env.OPENCLAW_CONTAINER_HINT,
  });
  if (targeted !== command) {
    return targeted;
  }
  const port = inheritedDev ? " and OPENCLAW_GATEWAY_PORT unchanged" : "";
  const selection = fromDotEnv && !initial.profile ? " unset" : `=${profile}`;
  return `${command} (only in the same shell and directory with OPENCLAW_PROFILE${selection}${port})`;
}
