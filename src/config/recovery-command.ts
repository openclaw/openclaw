import { AsyncLocalStorage } from "node:async_hooks";
import { formatRecoveryCommand } from "../cli/command-format.js";
import { resolveEnvironmentKey } from "../shared/environment-key.js";
import { appliedConfigEnvOwnership, findCaseInsensitiveEnvKey } from "./config-env-ownership.js";

const dotEnvPaths = new WeakMap<object, Set<string>>();
const snapshotProfile = new AsyncLocalStorage<string>();

function callerValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const owned = appliedConfigEnvOwnership.get(resolveEnvironmentKey(env));
  const actual =
    owned && process.platform === "win32" ? findCaseInsensitiveEnvKey(owned, key) : key;
  return actual && owned?.[actual] === env[key] ? undefined : env[key];
}

function selectedProfile(env: NodeJS.ProcessEnv): string {
  const profile = env.OPENCLAW_CONFIG_PATH?.trim()
    ? callerValue(env, "OPENCLAW_PROFILE")
    : env.OPENCLAW_PROFILE;
  return profile?.trim() ?? "";
}

export function withConfigReadProfile<T>(env: NodeJS.ProcessEnv, read: () => T): T {
  return snapshotProfile.run(selectedProfile(env), read);
}

export function recordConfigDotEnvPaths(env: NodeJS.ProcessEnv, appliedKeys: string[]): void {
  const target = resolveEnvironmentKey(env);
  for (const key of appliedKeys) {
    const name = process.platform === "win32" ? key.toUpperCase() : key;
    if (
      name === "OPENCLAW_CONFIG_PATH" ||
      name === "OPENCLAW_STATE_DIR" ||
      name === "OPENCLAW_HOME"
    ) {
      const paths = dotEnvPaths.get(target) ?? new Set<string>();
      paths.add(name);
      dotEnvPaths.set(target, paths);
    }
  }
}

export function formatConfigRecoveryCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  fileProfile?: string,
): string {
  const paths = dotEnvPaths.get(resolveEnvironmentKey(env));
  const reloadDotEnv = paths && [...paths].some((key) => env[key]?.trim());
  const profile = snapshotProfile.getStore() ?? selectedProfile(env);
  return formatRecoveryCommand(command, {
    OPENCLAW_PROFILE: reloadDotEnv
      ? undefined
      : profile || (env.OPENCLAW_PROFILE?.trim() || fileProfile ? "default" : undefined),
    OPENCLAW_CONTAINER_HINT: callerValue(env, "OPENCLAW_CONTAINER_HINT"),
  });
}
