import { createExtensionVitestConfig } from "./vitest.extension-config.ts";
import { voiceCallExtensionTestRoots } from "./vitest.extension-voice-call-paths.mjs";

export function createExtensionVoiceCallVitestConfig(
  env: Record<string, string | undefined> = process.env,
) {
  return createExtensionVitestConfig("voice-call", voiceCallExtensionTestRoots, env);
}

export default createExtensionVoiceCallVitestConfig();
