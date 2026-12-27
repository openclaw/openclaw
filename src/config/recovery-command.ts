import { formatRecoveryCommand } from "../cli/command-format.js";
import { resolveEnvironmentKey } from "../shared/environment-key.js";
import { appliedConfigEnvOwnership, findCaseInsensitiveEnvKey } from "./config-env-ownership.js";

const dotEnvPaths = new WeakMap<object, NodeJS.ProcessEnv>();

export function recordConfigDotEnvPaths(env: NodeJS.ProcessEnv, appliedKeys: string[]): void {
  const target = resolveEnvironmentKey(env);
  for (const key of appliedKeys) {
    const name = process.platform === "win32" ? key.toUpperCase() : key;
    if (name === "OPENCLAW_CONFIG_PATH" || name === "OPENCLAW_STATE_DIR") {
      dotEnvPaths.set(target, { ...dotEnvPaths.get(target), [name]: env[key] });
    }
  }
}

export function formatConfigRecoveryCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  fileProfile?: string,
): string {
  const target = resolveEnvironmentKey(env);
  const owned = appliedConfigEnvOwnership.get(target);
  const selected = (key: string) => {
    const actual =
      owned && process.platform === "win32" ? findCaseInsensitiveEnvKey(owned, key) : key;
    return actual && owned?.[actual] === env[key] ? undefined : env[key];
  };
  const paths = dotEnvPaths.get(target);
  const reloadDotEnv =
    paths && Object.keys(paths).some((key) => paths[key] && paths[key] === env[key]);
  const profile = selected("OPENCLAW_PROFILE")?.trim();
  return formatRecoveryCommand(command, {
    OPENCLAW_PROFILE: reloadDotEnv
      ? undefined
      : profile || (env.OPENCLAW_PROFILE?.trim() || fileProfile ? "default" : undefined),
    OPENCLAW_CONTAINER_HINT: selected("OPENCLAW_CONTAINER_HINT"),
  });
}
