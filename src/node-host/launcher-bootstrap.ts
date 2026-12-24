import path from "node:path";
import { normalizeHomeDirValue } from "@openclaw/normalization-core/home-dir";
import { applyCliProfileEnv, parseCliProfileArgs } from "../cli/profile.js";
import { resolveStateDir } from "../config/state-dir.js";
import { loadGlobalRuntimeDotEnvFilesCore } from "../infra/dotenv-global-core.js";

export { compareOpenClawReleaseVersions } from "../infra/npm-registry-spec.js";
export { holdPackageReleaseLease } from "../infra/package-release-lease.js";
export { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
export { watchNodeHostParentStdin } from "./launcher-client.js";

function resolveServicePaths(env: NodeJS.ProcessEnv, cwd: string | undefined) {
  let hasBase = false;
  for (const key of ["HOME", "USERPROFILE", "OPENCLAW_HOME", "OPENCLAW_STATE_DIR"]) {
    const value = key === "OPENCLAW_STATE_DIR" ? env[key]?.trim() : normalizeHomeDirValue(env[key]);
    if (!value) {
      continue;
    }
    hasBase = true;
    if (path.isAbsolute(value)) {
      continue;
    }
    if (!cwd) {
      return false;
    }
    if (!key.startsWith("OPENCLAW_") || !/^~(?:$|[\\/])/u.test(value)) {
      env[key] = path.resolve(cwd, value);
    }
  }
  return hasBase;
}

export function resolveNodeHostLauncherStateDir(
  argv: string[],
  inheritedEnv: NodeJS.ProcessEnv,
  service?: { workingDirectory?: string },
): string | null {
  const parsed = parseCliProfileArgs(argv);
  if (!parsed.ok) {
    return null;
  }
  const env = { ...inheritedEnv };
  if (service && !resolveServicePaths(env, service.workingDirectory)) {
    return null;
  }
  if (parsed.profile) {
    applyCliProfileEnv({ profile: parsed.profile, env });
  }
  loadGlobalRuntimeDotEnvFilesCore({
    env,
    stateEnvPath: path.join(resolveStateDir(env), ".env"),
    onWarning: (message) => process.stderr.write(`openclaw: ${message}\n`),
  });
  return service && !resolveServicePaths(env, service.workingDirectory)
    ? null
    : resolveStateDir(env);
}
