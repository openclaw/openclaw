import type { TtsSpeakResult } from "@openclaw/gateway-protocol";
import { chunkText } from "../../../packages/markdown-core/src/chunk-text.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { speechPlaybackBlob } from "./speech-playback.runtime.ts";
import type { SpeechSegment } from "./speech-playback.ts";

/**
 * Synthesis loop behind GatewaySpeechPlayback.speak, loaded on first use to keep it out of boot.
 * The playback class still owns the audio element, cancellation and generation checks.
 */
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
          continue; // The producer withdrew this segment.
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
        chunks.push({ text: part, signal: next.value.signal });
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
        // The producer withdrew this clip while it waited behind the one playing.
        pending = synthesizeNext();
        void pending.catch(() => undefined);
        continue;
      }
      const playing = params.play(speechPlaybackBlob(response.result));
      if (reader) {
        pending = synthesizeNext();
        // A prefetched result can reject before the current clip finishes.
        void pending.catch(() => undefined);
      }
      await playing;
      if (!reader && current()) {
        pending = synthesizeNext();
      }
    }
  } finally {
    // Unblock an outstanding read without cancelling the producer's stream.
    reader?.releaseLock();
  }
}
