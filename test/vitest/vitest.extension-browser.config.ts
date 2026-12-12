// Vitest extension browser config wires the extension browser test shard.
import { browserExtensionTestRoots } from "./vitest.extension-browser-paths.mjs";
import { createExtensionVitestConfig } from "./vitest.extension-config.ts";

export function createExtensionBrowserVitestConfig(
  env: Record<string, string | undefined> = process.env,
) {
  // A child spawned by a sibling thread can inherit a closing browser listener until exec.
  return createExtensionVitestConfig("browser", browserExtensionTestRoots, env, { pool: "forks" });
}

export default createExtensionBrowserVitestConfig();
