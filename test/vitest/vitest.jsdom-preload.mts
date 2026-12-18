import { installJsdomEnvironmentAdapter } from "../jsdom-compat.mts";

const entrypoint = process.argv[1]?.replaceAll("\\", "/");
if (/\/vitest\/dist\/workers\/(?:forks|threads|vmForks|vmThreads)\.js$/u.test(entrypoint ?? "")) {
  await import("./vitest.sqlite-preload.mts");
  const require = process.getBuiltinModule("module").createRequire(process.argv[1]!);
  const { builtinEnvironments }: typeof import("vitest/runtime") = require("vitest/runtime");
  installJsdomEnvironmentAdapter(builtinEnvironments.jsdom);
}
