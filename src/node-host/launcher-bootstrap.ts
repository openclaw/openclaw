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
): string | null {
  const parsed = parseCliProfileArgs(argv);
  if (!parsed.ok) {
    return null;
  }
  const env = { ...inheritedEnv };
  if (parsed.profile) {
    applyCliProfileEnv({ profile: parsed.profile, env, deferPaths: true });
  }
  loadGlobalRuntimeDotEnvFilesCore({
    env,
    stateEnvPath: path.join(resolveStateDir(env), ".env"),
    onWarning: (message) => process.stderr.write(`openclaw: ${message}\n`),
  });
  return resolveStateDir(env);
}
