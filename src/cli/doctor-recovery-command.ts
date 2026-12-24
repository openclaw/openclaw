import { AsyncLocalStorage } from "node:async_hooks";
import { formatRecoveryCommand } from "./command-format.js";
import { isValidProfileName } from "./profile-name.js";

const recovery = new AsyncLocalStorage<{ profile?: string; profileFromFile?: boolean }>();

export function withDoctorRecoveryContext<T>(run: () => T): T {
  return recovery.run({}, run);
}

export function recordDoctorDotEnvOverrides(appliedKeys: readonly string[]): void {
  const current = recovery.getStore();
  const profile = process.env.OPENCLAW_PROFILE?.trim();
  if (!current || !profile || !isValidProfileName(profile)) {
    return;
  }
  if (
    appliedKeys.includes("OPENCLAW_STATE_DIR") ||
    appliedKeys.includes("OPENCLAW_CONFIG_PATH") ||
    (profile === "dev" && appliedKeys.includes("OPENCLAW_GATEWAY_PORT"))
  ) {
    current.profile = profile;
    current.profileFromFile = appliedKeys.includes("OPENCLAW_PROFILE");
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
  const port = inheritedDev ? " and OPENCLAW_GATEWAY_PORT unset" : "";
  const shell = fromDotEnv ? "the same shell and directory" : "a shell";
  const selection = fromDotEnv && current?.profileFromFile ? " unset" : `=${profile}`;
  return `${command} (only in ${shell} with OPENCLAW_PROFILE${selection}${port})`;
}
