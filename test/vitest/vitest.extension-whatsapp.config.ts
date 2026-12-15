import { createExtensionVitestConfig } from "./vitest.extension-config.ts";
import { whatsAppExtensionTestRoots } from "./vitest.extension-whatsapp-paths.mjs";

export function createExtensionWhatsAppVitestConfig(
  env: Record<string, string | undefined> = process.env,
) {
  return createExtensionVitestConfig("whatsapp", whatsAppExtensionTestRoots, env);
}

export default createExtensionWhatsAppVitestConfig();
