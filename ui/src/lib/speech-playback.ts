import type { TtsSpeakResult } from "@openclaw/gateway-protocol";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { alawByteToLinear, mulawToLinear } from "../../../src/shared/g711.js";
import { DEFAULT_MAX_TEXT_LENGTH } from "../../../src/tts/tts-limits.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { base64ToBytes } from "./bytes-base64.ts";
import { listen } from "./reactive/listener.ts";

const AUDIO_PRIMER_TIMEOUT_MS = 1_000;

const activePlayback = new WeakMap<GatewayBrowserClient, GatewaySpeechPlayback>();

export function resolveSpeechTextLimit(config: unknown): number {
  const limit = asOptionalRecord(asOptionalRecord(config)?.tts)?.maxTextLength;
  return typeof limit === "number" ? limit : DEFAULT_MAX_TEXT_LENGTH;
}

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

/** Browser playback only; the Gateway owns provider selection and synthesis. */
export class GatewaySpeechPlayback {
  private generation = 0;
  private finish: (() => void) | undefined;
  private audio: HTMLAudioElement | undefined;
  private ready: Promise<void> | undefined;
  private client: GatewayBrowserClient | undefined;
  private superseded: (() => void) | undefined;
  private cancel: (() => void) | undefined;

  prepare(client?: GatewayBrowserClient, superseded?: () => void): HTMLAudioElement {
    if (client) {
      const previous = activePlayback.get(client);
      if (previous !== this) {
        const onSuperseded = previous?.superseded;
        previous?.stop();
        onSuperseded?.();
        activePlayback.set(client, this);
      }
      this.client = client;
    }
    this.superseded = superseded ?? this.superseded;
    if (this.audio) {
      return this.audio;
    }
    // Safari grants playback to an element during a gesture, before synthesis awaits.
    const audio = new Audio(
      "data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAIlYAAESsAAACABAAZGF0YQIAAAAAAA==",
    );
    this.audio = audio;
    const priming = audio.play();
    this.ready = new Promise<void>((resolve) => {
      let expired = false;
      const timeout = setTimeout(() => {
        expired = true;
        // Retire the primer before a reply reuses this element.
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
        resolve();
      }, AUDIO_PRIMER_TIMEOUT_MS);
      void priming.then(
        () => {
          clearTimeout(timeout);
          if (!expired) {
            audio.pause();
          }
          resolve();
        },
        () => {
          clearTimeout(timeout);
          resolve();
        },
      );
    });
    return audio;
  }

  stop(): void {
    this.cancelPlayback();
    if (this.client && activePlayback.get(this.client) === this) {
      activePlayback.delete(this.client);
    }
    this.superseded = undefined;
  }

  private cancelPlayback(): void {
    this.generation += 1;
    this.cancel?.();
    this.cancel = undefined;
    this.finish?.();
  }

  async speak(
    client: GatewayBrowserClient,
    text: string,
    method: "tts.speak" | "talk.speak" = "tts.speak",
    isCurrent: () => boolean = () => true,
    maxTextLength = DEFAULT_MAX_TEXT_LENGTH,
  ): Promise<void> {
    this.cancelPlayback();
    const audio = this.prepare(client);
    const generation = this.generation;
    const cancelled = new Promise<undefined>((resolve) => {
      this.cancel = () => resolve(undefined);
    });
    try {
      const { chunkText } = await import("../../../packages/markdown-core/src/chunk-text.js");
      for (const textChunk of chunkText(text, maxTextLength)) {
        if (generation !== this.generation || !isCurrent()) {
          return;
        }
        const response = await Promise.race([
          client
            .request<TtsSpeakResult>(method, { text: textChunk })
            .then((result) => ({ result })),
          cancelled,
        ]);
        if (!response) {
          return;
        }
        await Promise.race([this.ready, cancelled]);
        if (generation !== this.generation || !isCurrent()) {
          return;
        }
        await this.play(audio, response.result);
      }
    } finally {
      if (generation === this.generation) {
        this.cancel = undefined;
      }
    }
  }

  private async play(audio: HTMLAudioElement, result: TtsSpeakResult): Promise<void> {
    const url = URL.createObjectURL(speechPlaybackBlob(result));
    audio.src = url;
    audio.load();
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        if (this.finish !== cancel) {
          return;
        }
        this.finish = undefined;
        stopEnded();
        stopError();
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
      const failed = () => finish(new Error("The browser could not play the generated speech."));
      this.finish = cancel;
      const stopEnded = listen(audio, "ended", cancel, { once: true });
      const stopError = listen(audio, "error", failed, { once: true });
      void audio
        .play()
        .catch((error: unknown) =>
          finish(error instanceof Error ? error : new Error(String(error))),
        );
    });
  }
}
