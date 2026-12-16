import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";

export function registerGoogleAudioInputStream(stream: StreamFn): StreamFn {
  const streams = resolveGlobalSingleton(
    Symbol.for("openclaw.ai.audioInputStreams"),
    () => new WeakMap<StreamFn, "google-generative-ai">(),
  );
  streams.set(stream, "google-generative-ai");
  return stream;
}
