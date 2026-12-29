import { existsSync, lstatSync } from "node:fs";
import path from "node:path";
import { resolveNewStateDir } from "../config/state-dir.js";
import { GIT_RELEASE_LAUNCHER, resolveGitReleasePrefix } from "../infra/git-release-paths.js";
import { normalizeProfileName } from "./profile-name.js";
import { applyCliProfileEnv, parseCliProfileArgs } from "./profile.js";

export async function resolveProfileLauncher(marker: string | null) {
  const parsed = parseCliProfileArgs(process.argv);
  if (!parsed.ok) {
    return null;
  }
  const profile = normalizeProfileName(parsed.profile);
  if (!profile) {
    return marker;
  }
  const env = { ...process.env };
  applyCliProfileEnv({ env, profile });
  const prefix = resolveGitReleasePrefix(env);
  const launcher = path.join(prefix, GIT_RELEASE_LAUNCHER);
  if (!existsSync(launcher)) {
    return null;
  }
  const state = path.dirname(prefix);
  const custom = prefix !== resolveGitReleasePrefix({ ...env, OPENCLAW_STATE_DIR: undefined });
  if (custom) {
    const base = resolveNewStateDir();
    if (state === base || state.startsWith(`${base}-`)) {
      return null;
    }
  }
  if (
    marker !== launcher &&
    (custom || lstatSync(state).isSymbolicLink() || lstatSync(prefix).isSymbolicLink())
  ) {
    const { usesProfileLauncher } = await import("../update/attach-launcher.js");
    if (!(await usesProfileLauncher(launcher, env))) {
      return null;
    }
  }
  const { isManagedReleaseLauncher } = await import("../update/launcher.js");
  return (await isManagedReleaseLauncher(launcher, env)) ? launcher : null;
}
