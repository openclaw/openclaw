import os from "node:os";
import path from "node:path";
import { normalizeProfileName, resolveProfileStateDir } from "../cli/profile-utils.js";
import { resolveStateDir } from "../config/state-dir.js";
import { resolveRequiredOsHomeDir } from "./home-dir.js";

export function resolveLegacyProfileMigrationExceptions(params: {
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
  configuredAgentDir?: string;
}): { profileWorkspace?: string; standaloneAgent?: string } {
  const env = params.env ?? process.env;
  const homedir = params.homedir ?? os.homedir;
  const rawProfile = env.OPENCLAW_PROFILE?.trim();
  const profile = normalizeProfileName(rawProfile);
  const hasInvalidProfileEnv = Boolean(
    rawProfile && rawProfile.toLowerCase() !== "default" && !profile,
  );
  const hasExplicitStateDir = Boolean(env.OPENCLAW_STATE_DIR?.trim());
  const profileStateDir =
    hasInvalidProfileEnv && hasExplicitStateDir
      ? undefined
      : resolveProfileStateDir(rawProfile || "default", env, homedir);
  const legacyStateDir = path.join(resolveRequiredOsHomeDir(env, homedir), ".openclaw");
  const standaloneAgent = path.join(legacyStateDir, "agent");
  const ownsStandaloneAgent =
    (!profile &&
      !hasInvalidProfileEnv &&
      path.resolve(resolveStateDir(env, homedir)) === path.resolve(legacyStateDir)) ||
    (params.configuredAgentDir !== undefined &&
      path.resolve(params.configuredAgentDir) === path.resolve(standaloneAgent));
  return {
    ...(profile && profileStateDir
      ? {
          profileWorkspace: path.join(
            path.dirname(profileStateDir),
            ".openclaw",
            `workspace-${profile}`,
          ),
        }
      : {}),
    ...(ownsStandaloneAgent ? { standaloneAgent } : {}),
  };
}
