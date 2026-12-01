import type { TtsSpeakResult } from "@openclaw/gateway-protocol";
import { chunkText } from "../../../packages/markdown-core/src/chunk-text.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { base64ToBytes } from "./bytes-base64.ts";
import { listen } from "./reactive/listener.ts";
import type { SpeechSegment } from "./speech-playback.ts";

/**
 * Synthesis loop behind GatewaySpeechPlayback.speak, loaded on first use to keep it out of boot.
 * The playback owner primes the audio element and aborts this run when another takes over.
 */
export async function synthesizeAndPlay(params: {
  client: GatewayBrowserClient;
  method: "tts.speak" | "talk.speak";
  text: string | ReadableStream<SpeechSegment>;
  maxTextLength: number;
  signal: AbortSignal;
  ready: Promise<void> | undefined;
  isCurrent: () => boolean;
  audio: HTMLAudioElement;
}): Promise<void> {
  const { client, method, text, maxTextLength, signal } = params;
  if (signal.aborted) {
    return;
  }
  const current = () => !signal.aborted && params.isCurrent();
  const cancelled = new Promise<undefined>((resolve) => {
    listen(signal, "abort", () => resolve(undefined), { once: true });
  });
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
        const requestSignal = chunk.signal ? AbortSignal.any([signal, chunk.signal]) : signal;
        try {
          const result = await (reader
            ? client.request<TtsSpeakResult>(
                method,
                { text: chunk.text },
                { signal: requestSignal },
              )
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
      const playing = playClip(params.audio, response.result, signal);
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

async function playClip(audio: HTMLAudioElement, result: TtsSpeakResult, signal: AbortSignal) {
  const url = URL.createObjectURL(
    new Blob([base64ToBytes(result.audioBase64)], { type: result.mimeType }),
  );
  audio.src = url;
  audio.load();
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      stopEnded();
      stopError();
      stopAbort();
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      URL.revokeObjectURL(url);
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };
    const stopEnded = listen(audio, "ended", () => finish(), { once: true });
    const stopError = listen(
      audio,
      "error",
      () => finish(new Error("The browser could not play the generated speech.")),
      { once: true },
    );
    const stopAbort = listen(signal, "abort", () => finish(), { once: true });
    void audio
      .play()
      .catch((error: unknown) => finish(error instanceof Error ? error : new Error(String(error))));
  });
}
