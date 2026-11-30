import type { TtsSpeakResult } from "@openclaw/gateway-protocol";
import { chunkText } from "../../../packages/markdown-core/src/chunk-text.js";
import { alawByteToLinear, mulawToLinear } from "../../../src/shared/g711.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { base64ToBytes } from "./bytes-base64.ts";
import { listen } from "./reactive/listener.ts";

function speechPlaybackBlob(result: TtsSpeakResult): Blob {
  const bytes = base64ToBytes(result.audioBase64);
  const raw =
    result.provider === "elevenlabs" &&
    /^(pcm|ulaw|alaw)_([1-9]\d{3,5})$/.exec(result.outputFormat?.toLowerCase() ?? "");
  if (!raw) {
    return new Blob([bytes], { type: result.mimeType });
  }

  // Give the primed audio element mono S16LE WAV, independent of browser G.711 support.
  const [, encoding, rate] = raw;
  let pcm = bytes;
  if (encoding !== "pcm") {
    const decode = encoding === "ulaw" ? mulawToLinear : alawByteToLinear;
    pcm = new Uint8Array(bytes.length * 2);
    const samples = new DataView(pcm.buffer);
    bytes.forEach((value, index) => samples.setInt16(index * 2, decode(value), true));
  }
  const sampleRate = Number(rate);
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  const ascii = new TextEncoder();
  header.set(ascii.encode("RIFF"), 0);
  view.setUint32(4, 36 + pcm.length, true);
  header.set(ascii.encode("WAVEfmt "), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  header.set(ascii.encode("data"), 36);
  view.setUint32(40, pcm.length, true);
  return new Blob([header, pcm], { type: "audio/wav" });
}

export async function playGatewaySpeech({
  audio,
  client,
  text,
  method,
  isCurrent,
  maxTextLength,
  ready,
  signal,
}: {
  audio: HTMLAudioElement;
  client: GatewayBrowserClient;
  text: string;
  method: "tts.speak" | "talk.speak";
  isCurrent: () => boolean;
  maxTextLength: number;
  ready: Promise<void> | undefined;
  signal: AbortSignal;
}): Promise<void> {
  if (signal.aborted) {
    return;
  }
  const cancelled = new Promise<undefined>((resolve) => {
    listen(signal, "abort", () => resolve(undefined), { once: true });
  });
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
    await playClip(audio, speechPlaybackBlob(result), signal);
  }
}

async function playClip(audio: HTMLAudioElement, blob: Blob, signal: AbortSignal): Promise<void> {
  const url = URL.createObjectURL(blob);
  audio.src = url;
  audio.load();
  await new Promise<void>((resolve, reject) => {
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
    const done = () => finish();
    const stopAbort = listen(signal, "abort", done, { once: true });
    const stopEnded = listen(audio, "ended", done, { once: true });
    const stopError = listen(
      audio,
      "error",
      () => finish(new Error("The browser could not play the generated speech.")),
      { once: true },
    );
    void audio
      .play()
      .catch((error: unknown) => finish(error instanceof Error ? error : new Error(String(error))));
  });
}
