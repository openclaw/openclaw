import { resolveGlobalSingleton } from "./global-singleton.js";

const processEnvironment = resolveGlobalSingleton(
  Symbol.for("openclaw.processEnvironmentKey"),
  () => ({ key: {}, aliases: new WeakSet<object>([process.env]) }),
);

export function resolveEnvironmentKey(env?: NodeJS.ProcessEnv): object {
  if (env === undefined || env === process.env) {
    return processEnvironment.key;
  }
  return processEnvironment.aliases.has(env) ? processEnvironment.key : env;
}

export function captureEnvironmentKey(env: NodeJS.ProcessEnv = process.env): object {
  const key = resolveEnvironmentKey(env);
  if (key === processEnvironment.key) {
    processEnvironment.aliases.add(env);
  }
  return key;
}
