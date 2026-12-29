import { existsSync, lstatSync } from "node:fs";
import path from "node:path";
import { normalizePathForComparison } from "../config/paths.js";
import { resolveExecutablePath } from "../infra/executable-path.js";
import { GIT_RELEASE_LAUNCHER, resolveGitReleasePrefix } from "../infra/git-release-paths.js";
import { resolveCliArgvInvocation } from "./argv-invocation.js";
import { rewriteUpdateFlagArgv } from "./argv.js";
import { normalizeProfileName } from "./profile-name.js";
import { applyCliProfileEnv, parseCliProfileArgs } from "./profile.js";

export async function resolveProfileLauncher(root: string, marker: string | null) {
  const parsed = parseCliProfileArgs(process.argv);
  if (!parsed.ok) {
    return marker;
  }
  const profile = normalizeProfileName(parsed.profile);
  if (!profile) {
    return marker;
  }
  const argv = rewriteUpdateFlagArgv(parsed.argv);
  const [command, action] = resolveCliArgvInvocation(argv).commandPath;
  if (
    command === "update" ||
    ((command === "gateway" || command === "daemon") &&
      ["run", "status", "install", "start", "restart"].includes(action ?? "run"))
  ) {
    return marker;
  }
  const env = { ...process.env };
  applyCliProfileEnv({ env, profile });
  const prefix = resolveGitReleasePrefix(env);
  const launcher = path.join(prefix, GIT_RELEASE_LAUNCHER);
  if (marker === launcher || !existsSync(launcher)) {
    return marker;
  }
  const cli = resolveExecutablePath("openclaw");
  if (
    !cli ||
    (process.platform === "win32"
      ? normalizePathForComparison(path.dirname(cli)) !== path.dirname(path.dirname(root))
      : normalizePathForComparison(cli) !== path.join(root, "openclaw.mjs"))
  ) {
    return marker;
  }
  if (
    prefix !== resolveGitReleasePrefix({ ...env, OPENCLAW_STATE_DIR: undefined }) ||
    lstatSync(path.dirname(prefix)).isSymbolicLink() ||
    lstatSync(prefix).isSymbolicLink()
  ) {
    const { usesProfileLauncher } = await import("../update/attach-launcher.js");
    if (!(await usesProfileLauncher(launcher, env))) {
      return marker;
    }
  }
  const { isManagedReleaseLauncher } = await import("../update/launcher.js");
  return (await isManagedReleaseLauncher(launcher, env)) ? launcher : marker;
}
