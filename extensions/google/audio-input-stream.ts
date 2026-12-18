import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { registerAudioInputStream } from "openclaw/plugin-sdk/provider-model-metadata";
import { GOOGLE_REQUEST_BYTES_EXCLUSIVE } from "./provider-policy.js";

export function registerGoogleAudioInputStream(stream: StreamFn): StreamFn {
  return registerAudioInputStream(
    stream,
    "google-generative-ai",
    GOOGLE_REQUEST_BYTES_EXCLUSIVE - 1,
  );
}
