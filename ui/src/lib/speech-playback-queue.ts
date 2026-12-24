import type { TtsSpeakResult } from "@openclaw/gateway-protocol";
import { chunkText } from "../../../packages/markdown-core/src/chunk-text.js";
import { isCodeHeavySpeechText, normalizeSpeechText } from "../../../src/tts/speech-text.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { speechPlaybackBlob } from "./speech-playback.runtime.ts";
import type { SpeechSegment } from "./speech-playback.ts";

export async function synthesizeAndPlay(params: {
  client: GatewayBrowserClient;
  method: "tts.speak" | "talk.speak";
  text: string | ReadableStream<SpeechSegment>;
  maxTextLength: number;
  signal: AbortSignal;
  cancelled: Promise<undefined>;
  ready: Promise<void> | undefined;
  current: () => boolean;
  play: (clip: Blob) => Promise<void>;
}): Promise<void> {
  const { client, method, text, maxTextLength, cancelled, current } = params;
  const reader = typeof text === "string" ? undefined : text.getReader();
  const chunks: Array<{ text: string; signal?: AbortSignal }> =
    typeof text === "string"
      ? chunkText(text, maxTextLength).map((chunk) => ({ text: chunk }))
      : [];
  const synthesizeNext = async () => {
    while (current()) {
      const chunk = chunks.shift();
      if (chunk !== undefined) {
        if (chunk.signal?.aborted) {
          continue;
        }
        const signal = chunk.signal
          ? AbortSignal.any([params.signal, chunk.signal])
          : params.signal;
        try {
          const result = await (reader
            ? client.request<TtsSpeakResult>(method, { text: chunk.text }, { signal })
            : client.request<TtsSpeakResult>(method, { text: chunk.text }));
          return { result, signal: chunk.signal };
        } catch (error) {
          if (chunk.signal?.aborted && !params.signal.aborted) {
            continue;
          }
          throw error;
        }
      }
      const next = reader && (await Promise.race([reader.read(), cancelled]));
      if (!next || next.done) {
        return undefined;
      }
      for (const part of chunkText(next.value.text, maxTextLength)) {
        const spokenAsCue = method === "talk.speak" && isCodeHeavySpeechText(part);
        if (spokenAsCue || normalizeSpeechText(part)) {
          chunks.push({ text: part, signal: next.value.signal });
        }
      }
    }
    return undefined;
  };
  try {
    let pending = synthesizeNext();
    while (current()) {
      const response = await Promise.race([pending, cancelled]);
      if (!response) {
        return;
      }
      await Promise.race([params.ready, cancelled]);
      if (!current()) {
        return;
      }
      if (response.signal?.aborted) {
        pending = synthesizeNext();
        void pending.catch(() => undefined);
        continue;
      }
      const playing = params.play(speechPlaybackBlob(response.result));
      if (reader) {
        pending = synthesizeNext();
        void pending.catch(() => undefined);
      }
      await playing;
      if (!reader && current()) {
        pending = synthesizeNext();
      }
    }
  } finally {
    reader?.releaseLock();
  }
}
