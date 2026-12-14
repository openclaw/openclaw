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
  const profileStateDir = resolveProfileStateDir(
    env.OPENCLAW_PROFILE?.trim() || "default",
    env,
    homedir,
  );
  const profile = normalizeProfileName(env.OPENCLAW_PROFILE);
  const legacyStateDir = path.join(resolveRequiredOsHomeDir(env, homedir), ".openclaw");
  const standaloneAgent = path.join(legacyStateDir, "agent");
  const ownsStandaloneAgent =
    (!profile && path.resolve(resolveStateDir(env, homedir)) === path.resolve(legacyStateDir)) ||
    (params.configuredAgentDir !== undefined &&
      path.resolve(params.configuredAgentDir) === path.resolve(standaloneAgent));
  return {
    ...(profile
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
