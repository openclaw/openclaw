import { parsePermissiveBooleanToken } from "./arg-utils.mts";

export function resolveNodeCompilerArgs(env: NodeJS.ProcessEnv = process.env): string[] {
  return [
    ...(parsePermissiveBooleanToken(env.OPENCLAW_VITEST_ENABLE_MAGLEV) === true
      ? []
      : ["--no-maglev"]),
    "--no-concurrent-sparkplug",
  ];
}

export function resolveVitestNodeArgs(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...resolveNodeCompilerArgs(env), "--js-base-64", "--expose-gc"];
}
