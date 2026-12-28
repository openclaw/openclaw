import { resolveEffectiveHomeDir, resolveHomeRelativePath } from "../infra/home-dir.js";
import { resolveEnvironmentKey } from "../shared/environment-key.js";

export const appliedConfigEnvOwnership = new WeakMap<object, Record<string, string>>();

export function findCaseInsensitiveEnvKey(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (Object.hasOwn(env, key)) {
    return key;
  }
  const upperKey = key.toUpperCase();
  return Object.keys(env).find((candidate) => candidate.toUpperCase() === upperKey);
}

const dotEnvSelection = new WeakMap<object, NodeJS.ProcessEnv>();
const homeKeys = ["OPENCLAW_HOME", "HOME", "USERPROFILE", "PREFIX", "ANDROID_DATA"];
const pathKeys = ["OPENCLAW_CONFIG_PATH", "OPENCLAW_STATE_DIR", ...homeKeys];

export function copyConfigDotEnvSelection(
  source: NodeJS.ProcessEnv,
  target: NodeJS.ProcessEnv,
): void {
  const selection = dotEnvSelection.get(resolveEnvironmentKey(source));
  if (selection) {
    dotEnvSelection.set(resolveEnvironmentKey(target), { ...selection });
  }
}

export function recordConfigDotEnvSelection(
  env: NodeJS.ProcessEnv,
  appliedKeys: Iterable<string>,
): void {
  const target = resolveEnvironmentKey(env);
  for (const key of appliedKeys) {
    const name = process.platform === "win32" ? key.toUpperCase() : key;
    if (name === "OPENCLAW_PROFILE") {
      for (const path of [...pathKeys, name]) {
        if (env[path]) {
          dotEnvSelection.set(target, { ...dotEnvSelection.get(target), [path]: env[path] });
        }
      }
    } else if (
      pathKeys.includes(name) ||
      name === "OPENCLAW_GATEWAY_PORT" ||
      name === "OPENCLAW_CONTAINER_HINT"
    ) {
      dotEnvSelection.set(target, { ...dotEnvSelection.get(target), [name]: env[key] });
    }
  }
}

export function callerValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const target = resolveEnvironmentKey(env);
  const owned = appliedConfigEnvOwnership.get(target);
  const actual =
    owned && process.platform === "win32" ? findCaseInsensitiveEnvKey(owned, key) : key;
  const value = env[key];
  return (actual && owned?.[actual] === value) ||
    (key === "OPENCLAW_CONTAINER_HINT" && dotEnvSelection.get(target)?.[key] === value)
    ? undefined
    : value;
}

export function shouldReplayConfigSelection(env: NodeJS.ProcessEnv): boolean {
  const target = resolveEnvironmentKey(env);
  const dotenv = dotEnvSelection.get(target);
  if (
    dotenv?.OPENCLAW_PROFILE &&
    dotenv.OPENCLAW_PROFILE === env.OPENCLAW_PROFILE &&
    !env.OPENCLAW_CONFIG_PATH?.trim() &&
    !env.OPENCLAW_STATE_DIR?.trim()
  ) {
    return true;
  }
  const sources = [dotenv, appliedConfigEnvOwnership.get(target)];
  const supplied = (key: string) => {
    const current = env[key];
    if (!current) {
      return false;
    }
    return sources.some((source) => {
      if (!source) {
        return false;
      }
      const actual = process.platform === "win32" ? findCaseInsensitiveEnvKey(source, key) : key;
      const original = actual && source[actual];
      return (
        original &&
        (original === current ||
          (pathKeys.includes(key) && resolveHomeRelativePath(original, { env }) === current))
      );
    });
  };
  if (
    supplied("OPENCLAW_CONFIG_PATH") ||
    supplied("OPENCLAW_STATE_DIR") ||
    ((env.OPENCLAW_PROFILE?.trim() === "dev" || supplied("OPENCLAW_PROFILE")) &&
      supplied("OPENCLAW_GATEWAY_PORT"))
  ) {
    return true;
  }
  if (env.OPENCLAW_STATE_DIR?.trim()) {
    return false;
  }
  const appliedHomeKeys = homeKeys.filter(supplied);
  if (appliedHomeKeys.length === 0) {
    return false;
  }
  const inherited = { ...env };
  for (const key of appliedHomeKeys) {
    delete inherited[key];
  }
  return resolveEffectiveHomeDir(env, () => "") !== resolveEffectiveHomeDir(inherited, () => "");
}
