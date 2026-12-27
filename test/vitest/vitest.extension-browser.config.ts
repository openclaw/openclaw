import { browserExtensionTestRoots } from "./vitest.extension-browser-paths.mjs";
import { createExtensionVitestConfig } from "./vitest.extension-config.ts";

export function createExtensionBrowserVitestConfig(
  env: Record<string, string | undefined> = process.env,
) {
  return createExtensionVitestConfig("browser", browserExtensionTestRoots, env, { pool: "forks" });
}

export default createExtensionBrowserVitestConfig();
