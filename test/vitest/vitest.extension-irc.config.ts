import { createExtensionVitestConfig } from "./vitest.extension-config.ts";
import { ircExtensionTestRoots } from "./vitest.extension-irc-paths.mjs";

export function createExtensionIrcVitestConfig(
  env: Record<string, string | undefined> = process.env,
) {
  return createExtensionVitestConfig("irc", ircExtensionTestRoots, env);
}

export default createExtensionIrcVitestConfig();
