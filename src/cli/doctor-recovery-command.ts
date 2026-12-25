import { AsyncLocalStorage } from "node:async_hooks";
import { resolveStateDir } from "../config/state-dir.js";
import { resolveConfigDir } from "../infra/config-dir.js";
import { resolveEnvironmentValue } from "../infra/process-env.js";
import { formatRecoveryCommand } from "./command-format.js";
import { isValidProfileName } from "./profile-name.js";

type DoctorSelection = {
  explicitProfile?: string | null;
  inheritedOverrides: string[];
  profile?: string;
  stateDir: string;
  configDir: string;
  configPath?: string;
  gatewayPort?: string;
};

const recovery = new AsyncLocalStorage<DoctorSelection>();

export function withDoctorRecoveryContext<T>(
  run: () => T,
  explicitProfile: string | null | undefined,
  shellEnv: NodeJS.ProcessEnv,
): T {
  // CLI profile flags may have replaced inherited selectors or filled in defaults.
  // Only name overrides the invocation actually kept. Never print their values.
  const inheritedOverrides = [
    "OPENCLAW_HOME",
    "OPENCLAW_STATE_DIR",
    "OPENCLAW_CONFIG_PATH",
    "OPENCLAW_GATEWAY_PORT",
  ].filter((key) => {
    const inherited = resolveEnvironmentValue(shellEnv, key);
    return inherited?.trim() && inherited === process.env[key];
  });
  return recovery.run(
    {
      explicitProfile,
      inheritedOverrides,
      profile: process.env.OPENCLAW_PROFILE?.trim(),
      stateDir: resolveStateDir(),
      configDir: resolveConfigDir(),
      configPath: process.env.OPENCLAW_CONFIG_PATH,
      gatewayPort: process.env.OPENCLAW_GATEWAY_PORT,
    },
    run,
  );
}

export function formatDoctorRecoveryCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const profile = env.OPENCLAW_PROFILE?.trim();
  const initial = recovery.getStore();
  // A sibling .env can set OPENCLAW_STATE_DIR to the existing default,
  // hiding its own lookup directory. Compare the paths from before loading it.
  const preserveProfileEnv =
    initial &&
    !initial.explicitProfile &&
    profile &&
    isValidProfileName(profile) &&
    (!initial.profile ||
      initial.stateDir !== resolveStateDir(env) ||
      initial.stateDir !== initial.configDir ||
      initial.configPath !== env.OPENCLAW_CONFIG_PATH ||
      (profile === "dev" && initial.gatewayPort !== env.OPENCLAW_GATEWAY_PORT));
  const inheritedDev = profile === "dev" && !env.OPENCLAW_GATEWAY_PORT?.trim();
  const targeted = formatRecoveryCommand(command, {
    OPENCLAW_CONTAINER_HINT: env.OPENCLAW_CONTAINER_HINT,
  });
  if (targeted !== command) {
    return targeted;
  }
  if (!preserveProfileEnv && !inheritedDev) {
    const scoped = formatRecoveryCommand(command, env);
    const overrides = initial?.inheritedOverrides;
    return overrides?.length
      ? `${scoped} (only in the same shell and directory with ${overrides.join(" and ")} unchanged)`
      : scoped;
  }
  const port = inheritedDev ? " and OPENCLAW_GATEWAY_PORT unchanged" : "";
  const selection = preserveProfileEnv && !initial.profile ? " unset" : `=${profile}`;
  return `${command} (only in the same shell and directory with OPENCLAW_PROFILE${selection}${port})`;
}
