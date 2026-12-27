import { formatRecoveryCommand } from "../cli/command-format.js";
import { resolveEnvironmentKey } from "../shared/environment-key.js";
import { appliedConfigEnvOwnership, findCaseInsensitiveEnvKey } from "./config-env-ownership.js";

export function formatConfigRecoveryCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  fileProfile?: string,
): string {
  const owned = appliedConfigEnvOwnership.get(resolveEnvironmentKey(env));
  const selected = (key: string) => {
    const actual =
      owned && process.platform === "win32" ? findCaseInsensitiveEnvKey(owned, key) : key;
    return actual && owned?.[actual] === env[key] ? undefined : env[key];
  };
  const profile = selected("OPENCLAW_PROFILE")?.trim();
  return formatRecoveryCommand(command, {
    OPENCLAW_PROFILE:
      profile || (env.OPENCLAW_PROFILE?.trim() || fileProfile ? "default" : undefined),
    OPENCLAW_CONTAINER_HINT: selected("OPENCLAW_CONTAINER_HINT"),
  });
}
