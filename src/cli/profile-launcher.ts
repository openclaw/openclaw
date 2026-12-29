import { existsSync, lstatSync } from "node:fs";
import path from "node:path";
import { GIT_RELEASE_LAUNCHER, resolveGitReleasePrefix } from "../infra/git-release-paths.js";
import { normalizeProfileName } from "./profile-name.js";
import { applyCliProfileEnv, parseCliProfileArgs } from "./profile.js";

export async function resolveProfileLauncher() {
  const parsed = parseCliProfileArgs(process.argv);
  if (!parsed.ok) {
    return null;
  }
  const profile = normalizeProfileName(parsed.profile);
  if (!profile) {
    return undefined;
  }
  const env = { ...process.env };
  applyCliProfileEnv({ env, profile });
  const prefix = resolveGitReleasePrefix({ ...env, OPENCLAW_STATE_DIR: undefined });
  const launcher = path.join(prefix, GIT_RELEASE_LAUNCHER);
  if (
    !existsSync(launcher) ||
    lstatSync(prefix).isSymbolicLink() ||
    lstatSync(path.dirname(prefix)).isSymbolicLink()
  ) {
    return null;
  }
  const { isManagedReleaseLauncher } = await import("../update/launcher.js");
  return (await isManagedReleaseLauncher(launcher, env)) ? launcher : null;
}
