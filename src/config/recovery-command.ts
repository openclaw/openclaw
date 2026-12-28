import { AsyncLocalStorage } from "node:async_hooks";
import { formatRecoveryCommand } from "../cli/command-format.js";
import { resolveEnvironmentKey } from "../shared/environment-key.js";
import {
  appliedConfigEnvOwnership,
  findCaseInsensitiveEnvKey,
  shouldReplayConfigSelection,
} from "./config-env-ownership.js";

const snapshotTarget = new AsyncLocalStorage<{ profile: string; replay: boolean }>();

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
  return snapshotTarget.run(
    { profile: selectedProfile(env), replay: shouldReplayConfigSelection(env) },
    read,
  );
}

export function formatConfigRecoveryCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  fileProfile?: string,
): string {
  const target = snapshotTarget.getStore();
  const profile = target?.profile ?? selectedProfile(env);
  return formatRecoveryCommand(command, {
    OPENCLAW_PROFILE:
      (target?.replay ?? shouldReplayConfigSelection(env))
        ? undefined
        : profile || (env.OPENCLAW_PROFILE?.trim() || fileProfile ? "default" : undefined),
    OPENCLAW_CONTAINER_HINT: callerValue(env, "OPENCLAW_CONTAINER_HINT"),
  });
}
