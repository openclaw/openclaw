import { resolveHomeRelativePath } from "../infra/home-dir.js";
import { resolveEnvironmentKey } from "../shared/environment-key.js";

export const appliedConfigEnvOwnership = new WeakMap<object, Record<string, string>>();

export function findCaseInsensitiveEnvKey(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (Object.hasOwn(env, key)) {
    return key;
  }
  const upperKey = key.toUpperCase();
  return Object.keys(env).find((candidate) => candidate.toUpperCase() === upperKey);
}

const dotEnvPaths = new WeakMap<object, NodeJS.ProcessEnv>();

export function recordConfigDotEnvPaths(
  env: NodeJS.ProcessEnv,
  appliedKeys: Iterable<string>,
): void {
  const target = resolveEnvironmentKey(env);
  for (const key of appliedKeys) {
    const name = process.platform === "win32" ? key.toUpperCase() : key;
    if (
      name !== "OPENCLAW_CONFIG_PATH" &&
      name !== "OPENCLAW_STATE_DIR" &&
      name !== "OPENCLAW_HOME"
    ) {
      continue;
    }
    dotEnvPaths.set(target, { ...dotEnvPaths.get(target), [name]: env[key] });
  }
}

export function hasDotEnvConfigPath(env: NodeJS.ProcessEnv): boolean {
  const paths = dotEnvPaths.get(resolveEnvironmentKey(env));
  if (!paths) {
    return false;
  }
  const supplied = (key: string) => {
    const original = paths[key];
    const current = env[key];
    return Boolean(
      original &&
      current &&
      (original === current || resolveHomeRelativePath(original, { env }) === current),
    );
  };
  return (
    supplied("OPENCLAW_CONFIG_PATH") ||
    supplied(env.OPENCLAW_STATE_DIR?.trim() ? "OPENCLAW_STATE_DIR" : "OPENCLAW_HOME")
  );
}
