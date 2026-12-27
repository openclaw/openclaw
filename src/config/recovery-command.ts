import { AsyncLocalStorage } from "node:async_hooks";
import { formatRecoveryCommand } from "../cli/command-format.js";
import { resolveEnvironmentKey } from "../shared/environment-key.js";
import { appliedConfigEnvOwnership, findCaseInsensitiveEnvKey } from "./config-env-ownership.js";

const dotEnvPathKey = new WeakMap<object, string>();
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
  const pathKeys = ["OPENCLAW_CONFIG_PATH", "OPENCLAW_STATE_DIR", "OPENCLAW_HOME"];
  const applied =
    process.platform === "win32" ? appliedKeys.map((key) => key.toUpperCase()) : appliedKeys;
  if (!pathKeys.some((key) => applied.includes(key))) {
    return;
  }
  const pathKey = pathKeys.find((key) => env[key]?.trim());
  const target = resolveEnvironmentKey(env);
  if (pathKey && applied.includes(pathKey)) {
    dotEnvPathKey.set(target, pathKey);
  } else {
    dotEnvPathKey.delete(target);
  }
}

export function formatConfigRecoveryCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  fileProfile?: string,
): string {
  const pathKey = dotEnvPathKey.get(resolveEnvironmentKey(env));
  const reloadDotEnv = pathKey && env[pathKey]?.trim();
  const profile = snapshotProfile.getStore() ?? selectedProfile(env);
  return formatRecoveryCommand(command, {
    OPENCLAW_PROFILE: reloadDotEnv
      ? undefined
      : profile || (env.OPENCLAW_PROFILE?.trim() || fileProfile ? "default" : undefined),
    OPENCLAW_CONTAINER_HINT: callerValue(env, "OPENCLAW_CONTAINER_HINT"),
  });
}
