import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { DEFAULT_MAX_TEXT_LENGTH } from "../../../src/tts/tts-limits.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { retryControlUiImport } from "../app/stale-chunk-reload.ts";
import { listen } from "./reactive/listener.ts";
import { resolveUiTimeoutMs } from "./ui-timeouts.ts";

const AUDIO_PRIMER_TIMEOUT_MS = 1_000;

const pendingPlayback = new WeakMap<GatewayBrowserClient, GatewaySpeechPlayback>();
const activePlayback = new WeakMap<GatewayBrowserClient, GatewaySpeechPlayback>();

export function resolveSpeechTextLimit(config: unknown): number {
  const limit = asOptionalRecord(asOptionalRecord(config)?.tts)?.maxTextLength;
  return typeof limit === "number" ? limit : DEFAULT_MAX_TEXT_LENGTH;
}

export type SpeechSegment = { text: string; signal: AbortSignal };

export class GatewaySpeechPlayback {
  private generation = 0;
  private finish: (() => void) | undefined;
  private audio: HTMLAudioElement | undefined;
  private ready: Promise<void> | undefined;
  private client: GatewayBrowserClient | undefined;
  private superseded: (() => void) | undefined;
  private cancel: (() => void) | undefined;

  reserve(client: GatewayBrowserClient, superseded: () => void): void {
    this.clearPending(client);
    this.client = client;
    this.superseded = superseded;
    pendingPlayback.set(client, this);
    this.prepare();
  }

  private clearPending(client: GatewayBrowserClient): void {
    const pending = pendingPlayback.get(client);
    pendingPlayback.delete(client);
    if (pending && pending !== this) {
      pending.superseded?.();
    }
  }

  prepare(client?: GatewayBrowserClient, superseded?: () => void): HTMLAudioElement {
    if (client) {
      const previous = activePlayback.get(client);
      if (previous !== this || pendingPlayback.get(client) === this) {
        this.clearPending(client);
      }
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
    const audio = new Audio(
      "data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAIlYAAESsAAACABAAZGF0YQIAAAAAAA==",
    );
    this.audio = audio;
    const priming = audio.play();
    this.ready = new Promise<void>((resolve) => {
      let expired = false;
      const timeout = setTimeout(
        () => {
          expired = true;
          audio.pause();
          audio.removeAttribute("src");
          audio.load();
          resolve();
        },
        resolveUiTimeoutMs("ui.speech.audio-primer", AUDIO_PRIMER_TIMEOUT_MS),
      );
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
    if (this.client && pendingPlayback.get(this.client) === this) {
      pendingPlayback.delete(this.client);
    }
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
    text: string | ReadableStream<SpeechSegment>,
    method: "tts.speak" | "talk.speak" = "tts.speak",
    isCurrent: () => boolean = () => true,
    maxTextLength = DEFAULT_MAX_TEXT_LENGTH,
  ): Promise<void> {
    this.cancelPlayback();
    const audio = this.prepare(client);
    const generation = this.generation;
    const controller = new AbortController();
    const cancelled = new Promise<undefined>((resolve) => {
      this.cancel = () => {
        controller.abort();
        resolve(undefined);
      };
    });
    try {
      const { synthesizeAndPlay } = await retryControlUiImport(
        () => import("./speech-playback-queue.ts"),
      );
      await synthesizeAndPlay({
        client,
        method,
        text,
        maxTextLength,
        signal: controller.signal,
        cancelled,
        ready: this.ready,
        current: () => generation === this.generation && isCurrent(),
        play: (clip) => this.play(audio, clip),
      });
    } finally {
      controller.abort();
      if (generation === this.generation) {
        this.cancel = undefined;
      }
    }
  }

  private async play(audio: HTMLAudioElement, clip: Blob): Promise<void> {
    const url = URL.createObjectURL(clip);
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
