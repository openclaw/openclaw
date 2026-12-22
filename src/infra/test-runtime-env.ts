export function isVitestRuntimeEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const vitest = env.VITEST;
  return (
    vitest === "true" ||
    vitest === "1" ||
    env.VITEST_POOL_ID !== undefined ||
    env.VITEST_WORKER_ID !== undefined ||
    env.NODE_ENV === "test"
  );
}

export function isFastTestRuntimeEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.OPENCLAW_TEST_FAST === "1" &&
    (isVitestRuntimeEnv(env) || (env !== process.env && isVitestRuntimeEnv(process.env)))
  );
}
