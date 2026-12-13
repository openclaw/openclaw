import { resolveSafeNodeCompileCacheDirectory } from "../../node-compile-cache.mjs";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const COMPILE_CACHE_BASE_KEY = Symbol.for("openclaw.nodeCompileCacheBase");

export function resolveNodeCompileCacheEnv(env = process.env): NodeJS.ProcessEnv {
  if (env.NODE_DISABLE_COMPILE_CACHE !== undefined) {
    return env;
  }
  const directory =
    env.NODE_COMPILE_CACHE ??
    resolveGlobalSingleton<{ baseDirectory?: string }>(COMPILE_CACHE_BASE_KEY, () => ({}))
      .baseDirectory;
  if (directory && !resolveSafeNodeCompileCacheDirectory(directory)) {
    const disabled: NodeJS.ProcessEnv = { ...env, NODE_DISABLE_COMPILE_CACHE: "1" };
    delete disabled.NODE_COMPILE_CACHE;
    return disabled;
  }
  if (env.NODE_COMPILE_CACHE !== undefined) {
    return env;
  }
  return directory ? { ...env, NODE_COMPILE_CACHE: directory } : env;
}
