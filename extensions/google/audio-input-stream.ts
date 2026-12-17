import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { registerAudioInputStream } from "openclaw/plugin-sdk/provider-model-metadata";

export function registerGoogleAudioInputStream(stream: StreamFn): StreamFn {
  return registerAudioInputStream(stream, "google-generative-ai");
}
