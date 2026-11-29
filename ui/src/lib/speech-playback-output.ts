import type { TtsSpeakResult } from "@openclaw/gateway-protocol";
import { chunkText } from "../../../packages/markdown-core/src/chunk-text.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { base64ToBytes } from "./bytes-base64.ts";
import { listen } from "./reactive/listener.ts";

/** Dictation can prime and claim playback without loading speech synthesis. */
export async function playSpeechChunks(
  audio: HTMLAudioElement,
  ready: Promise<void> | undefined,
  client: GatewayBrowserClient,
  text: string,
  method: "tts.speak" | "talk.speak",
  maxTextLength: number,
  isCurrent: () => boolean,
  signal: AbortSignal,
): Promise<void> {
  const { promise: cancelled, resolve } = Promise.withResolvers<undefined>();
  const unlisten = listen(signal, "abort", () => resolve(undefined), { once: true });
  try {
    for (const textChunk of chunkText(text, maxTextLength)) {
      if (signal.aborted || !isCurrent()) {
        return;
      }
      const result = await Promise.race([
        client.request<TtsSpeakResult>(method, { text: textChunk }),
        cancelled,
      ]);
      if (!result) {
        return;
      }
      await Promise.race([ready, cancelled]);
      if (signal.aborted || !isCurrent()) {
        return;
      }
      await playChunk(audio, result, signal);
    }
  } finally {
    unlisten();
  }
}

function playChunk(
  audio: HTMLAudioElement,
  result: TtsSpeakResult,
  signal: AbortSignal,
): Promise<void> {
  const url = URL.createObjectURL(
    new Blob([base64ToBytes(result.audioBase64)], { type: result.mimeType }),
  );
  audio.src = url;
  audio.load();
  return new Promise<void>((resolve, reject) => {
    let finished = false;
    const finish = (error?: Error) => {
      if (finished) {
        return;
      }
      finished = true;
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
    const cancel = () => finish();
    const stopEnded = listen(audio, "ended", cancel, { once: true });
    const stopError = listen(
      audio,
      "error",
      () => finish(new Error("The browser could not play the generated speech.")),
      { once: true },
    );
    const stopAbort = listen(signal, "abort", cancel, { once: true });
    if (signal.aborted) {
      cancel();
      return;
    }
    void audio
      .play()
      .catch((error: unknown) => finish(error instanceof Error ? error : new Error(String(error))));
  });
}
