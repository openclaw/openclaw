import { parsePermissiveBooleanToken } from "./arg-utils.mts";

/** @internal Shared repository-script contract. */
export function isCiLikeEnv(env: Record<string, string | undefined> = process.env) {
  return (
    parsePermissiveBooleanToken(env.CI) === true ||
    parsePermissiveBooleanToken(env.GITHUB_ACTIONS) === true
  );
}

/** @internal Shared repository-script contract. */
export function createVitestChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const childEnv = { ...env };
  if (process.platform === "linux") {
    childEnv.MIMALLOC_ALLOW_THP ??= "0";
  }
  return childEnv;
}
