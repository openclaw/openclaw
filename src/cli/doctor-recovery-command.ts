import { AsyncLocalStorage } from "node:async_hooks";
import { stateDirectoryEnvironmentKeys } from "../config/state-dir.js";
import { resolveEnvironmentValue } from "../infra/process-env.js";
import { formatRecoveryCommand } from "./command-format.js";
import { isValidProfileName } from "./profile-name.js";

type DoctorSelection = {
  explicitProfile?: string | null;
  inheritedOverrides: string[];
  profile?: string;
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
    ...stateDirectoryEnvironmentKeys,
    "OPENCLAW_CONFIG_PATH",
    "OPENCLAW_GATEWAY_PORT",
    "OPENCLAW_WORKSPACE_DIR",
  ].filter((key) => {
    if (key === "OPENCLAW_PROFILE") {
      return false;
    }
    const inherited = resolveEnvironmentValue(shellEnv, key);
    return inherited !== undefined && inherited === process.env[key];
  });
  return recovery.run(
    {
      explicitProfile,
      inheritedOverrides,
      profile: process.env.OPENCLAW_PROFILE?.trim(),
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
  // Adding --profile sets paths before config expansion. Even a path equal
  // to the default changes the meaning of an unset variable in a template.
  const preserveProfileEnv =
    initial && !initial.explicitProfile && profile && isValidProfileName(profile);
  const inheritedDev = profile === "dev" && !env.OPENCLAW_GATEWAY_PORT?.trim();
  const targeted = formatRecoveryCommand(command, {
    OPENCLAW_CONTAINER_HINT: env.OPENCLAW_CONTAINER_HINT,
  });
  if (targeted !== command) {
    return targeted;
  }
  const keepProfile = preserveProfileEnv || inheritedDev;
  const scoped = keepProfile ? command : formatRecoveryCommand(command, env);
  const requirements: string[] = [];
  if (keepProfile) {
    const selection = initial && !initial.profile ? " unset" : `=${profile}`;
    requirements.push(`OPENCLAW_PROFILE${selection}`);
  }
  const overrides = new Set(initial?.inheritedOverrides);
  if (inheritedDev) {
    overrides.add("OPENCLAW_GATEWAY_PORT");
  }
  if (overrides.size) {
    requirements.push(`${[...overrides].join(" and ")} unchanged`);
  }
  return requirements.length
    ? `${scoped} (only in the same shell and directory with ${requirements.join(" and ")})`
    : scoped;
}
