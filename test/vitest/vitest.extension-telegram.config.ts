import { createExtensionVitestConfig } from "./vitest.extension-config.ts";
import { telegramExtensionTestRoots } from "./vitest.extension-telegram-paths.mjs";

export function createExtensionTelegramVitestConfig(
  env: Record<string, string | undefined> = process.env,
) {
  return createExtensionVitestConfig("telegram", telegramExtensionTestRoots, env, {
    isolate: true,
  });
}

export default createExtensionTelegramVitestConfig();
