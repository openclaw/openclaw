import { existsSync, lstatSync } from "node:fs";
import path from "node:path";
import { resolveNewStateDir } from "../config/state-dir.js";
import { GIT_RELEASE_LAUNCHER, resolveGitReleasePrefix } from "../infra/git-release-paths.js";
import { resolveCliArgvInvocation } from "./argv-invocation.js";
import { rewriteUpdateFlagArgv } from "./argv.js";
import { isValidProfileName, normalizeProfileName } from "./profile-name.js";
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
    const sibling =
      state.startsWith(`${base}-`) && isValidProfileName(state.slice(base.length + 1));
    if (state === base || sibling) {
      return null;
    }
  }
  if (marker !== launcher) {
    const argv = rewriteUpdateFlagArgv(parsed.argv);
    const [command, action] = resolveCliArgvInvocation(argv).commandPath;
    if (
      command === "update" ||
      ((command === "gateway" || command === "daemon") &&
        ["run", "status", "install", "start", "restart"].includes(action ?? "run"))
    ) {
      return null;
    }
    if (custom || lstatSync(state).isSymbolicLink() || lstatSync(prefix).isSymbolicLink()) {
      const { usesProfileLauncher } = await import("../update/attach-launcher.js");
      if (!(await usesProfileLauncher(launcher, env))) {
        return null;
      }
    }
  }
  const { isManagedReleaseLauncher } = await import("../update/launcher.js");
  return (await isManagedReleaseLauncher(launcher, env)) ? launcher : null;
}
