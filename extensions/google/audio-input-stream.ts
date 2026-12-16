import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { registerAudioInputStream } from "openclaw/plugin-sdk/provider-transport-runtime";

export function registerGoogleAudioInputStream(stream: StreamFn): StreamFn {
  return registerAudioInputStream(stream, "google-generative-ai");
}
