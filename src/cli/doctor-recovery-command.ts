import { AsyncLocalStorage } from "node:async_hooks";
import { resolveStateDir } from "../config/state-dir.js";
import { formatRecoveryCommand } from "./command-format.js";
import { isValidProfileName } from "./profile-name.js";

const recovery = new AsyncLocalStorage<{
  explicitProfile?: string | null;
  profile?: string;
  profileFromFile?: boolean;
}>();

export function withDoctorRecoveryContext<T>(run: () => T, explicitProfile?: string | null): T {
  return recovery.run({ explicitProfile }, run);
}

export function recordDoctorDotEnvOverrides(
  stateDir: string,
  appliedKeys: readonly string[],
): void {
  const current = recovery.getStore();
  if (!current || current.explicitProfile || appliedKeys.length === 0) {
    return;
  }
  const profile = process.env.OPENCLAW_PROFILE?.trim();
  if (!profile || !isValidProfileName(profile)) {
    return;
  }
  const keys =
    process.platform === "win32" ? appliedKeys.map((key) => key.toUpperCase()) : appliedKeys;
  const profileFromFile = keys.includes("OPENCLAW_PROFILE");
  if (
    profileFromFile ||
    stateDir !== resolveStateDir() ||
    keys.includes("OPENCLAW_CONFIG_PATH") ||
    (profile === "dev" && keys.includes("OPENCLAW_GATEWAY_PORT"))
  ) {
    current.profile = profile;
    current.profileFromFile = profileFromFile;
  }
}

export function formatDoctorRecoveryCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const profile = env.OPENCLAW_PROFILE?.trim();
  const current = recovery.getStore();
  const fromDotEnv = profile && profile === current?.profile;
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
  const selection = fromDotEnv && current?.profileFromFile ? " unset" : `=${profile}`;
  return `${command} (only in the same shell and directory with OPENCLAW_PROFILE${selection}${port})`;
}
