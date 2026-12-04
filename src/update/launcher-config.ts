import { applyCliProfileEnv, parseCliProfileArgs } from "../cli/profile.js";
import { resolveConfigPath } from "../config/paths.js";

export function resolveLauncherConfig(): string | undefined {
  const profile = parseCliProfileArgs(process.argv);
  if (!profile.ok) {
    return undefined;
  }
  const env = { ...process.env };
  if (profile.profile) {
    applyCliProfileEnv({ profile: profile.profile, env });
  }
  return resolveConfigPath(env);
}
