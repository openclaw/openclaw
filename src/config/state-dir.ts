import { AsyncLocalStorage } from "node:async_hooks";
import os from "node:os";
import path from "node:path";
import { normalizeProfileName, resolveProfileStateDir } from "../cli/profile-utils.js";
import { resolveHomeRelativePath, resolveRequiredHomeDir } from "../infra/home-dir.js";
import { LruCache } from "../infra/lru-cache.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const absoluteStateDirs = new LruCache<string>(64);
const scopedStateDir = resolveGlobalSingleton(
  Symbol.for("openclaw.scopedStateDirectory"),
  () => new AsyncLocalStorage<string>(),
);

export function withStateDirectory<T>(stateDir: string, run: () => T): T {
  return scopedStateDir.run(stateDir, run);
}

export function getScopedStateDirectory(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env === process.env ? scopedStateDir.getStore() : undefined;
}

export const stateDirectoryEnvironmentKeys = [
  "OPENCLAW_STATE_DIR",
  "OPENCLAW_PROFILE",
  "OPENCLAW_HOME",
  "HOME",
  "USERPROFILE",
  "PREFIX",
  "ANDROID_DATA",
] as const;

export function resolveLegacyStateDirs(homedir: () => string = resolveRequiredHomeDir): string[] {
  return [path.join(homedir(), ".clawdbot")];
}

export function resolveNewStateDir(homedir: () => string = resolveRequiredHomeDir): string {
  return path.join(homedir(), ".openclaw");
}

export function resolveStateDir(
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = os.homedir,
): string {
  const scoped = getScopedStateDirectory(env);
  if (scoped !== undefined) {
    return scoped;
  }
  const override = env.OPENCLAW_STATE_DIR?.trim();
  if (override && process.platform !== "win32" && path.isAbsolute(override)) {
    const cached = absoluteStateDirs.peek(override);
    if (cached !== undefined) {
      return cached;
    }
    const resolved = path.resolve(override);
    absoluteStateDirs.set(override, resolved);
    return resolved;
  }
  if (override) {
    return resolveHomeRelativePath(override, { env, homedir });
  }
  return resolveStateDirFromHome(env, () => resolveRequiredHomeDir(env, homedir));
}

export function resolveStateDirFromHome(
  env: NodeJS.ProcessEnv,
  effectiveHomedir: () => string,
): string {
  const profile = normalizeProfileName(env.OPENCLAW_PROFILE);
  return profile
    ? resolveProfileStateDir(profile, env, effectiveHomedir)
    : resolveNewStateDir(effectiveHomedir);
}
