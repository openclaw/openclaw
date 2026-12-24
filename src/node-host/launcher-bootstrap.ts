import path from "node:path";
import { applyCliProfileEnv, parseCliProfileArgs } from "../cli/profile.js";
import { resolveStateDir } from "../config/state-dir.js";
import { loadGlobalRuntimeDotEnvFilesCore } from "../infra/dotenv-global-core.js";

export { compareOpenClawReleaseVersions } from "../infra/npm-registry-spec.js";
export { holdPackageReleaseLease } from "../infra/package-release-lease.js";
export { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
export { watchNodeHostParentStdin } from "./launcher-client.js";

export function resolveNodeHostLauncherStateDir(
  argv: string[],
  inheritedEnv: NodeJS.ProcessEnv,
  requireAbsoluteBase = false,
): string | null {
  const parsed = parseCliProfileArgs(argv);
  if (!parsed.ok) {
    return null;
  }
  const env = { ...inheritedEnv };
  if (parsed.profile) {
    applyCliProfileEnv({ profile: parsed.profile, env });
  }
  const stateDir = () => {
    const base =
      env.OPENCLAW_STATE_DIR?.trim() ||
      env.OPENCLAW_HOME?.trim() ||
      env.HOME?.trim() ||
      env.USERPROFILE?.trim();
    return requireAbsoluteBase && !path.isAbsolute(base ?? "") ? null : resolveStateDir(env);
  };
  const initial = stateDir();
  if (!initial) {
    return null;
  }
  loadGlobalRuntimeDotEnvFilesCore({
    env,
    stateEnvPath: path.join(initial, ".env"),
    onWarning: (message) => process.stderr.write(`openclaw: ${message}\n`),
  });
  return stateDir();
}
