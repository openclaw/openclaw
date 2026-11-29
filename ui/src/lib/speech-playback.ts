import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { DEFAULT_MAX_TEXT_LENGTH } from "../../../src/tts/tts-limits.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";

const AUDIO_PRIMER_TIMEOUT_MS = 1_000;

const activePlayback = new WeakMap<GatewayBrowserClient, GatewaySpeechPlayback>();

export function resolveSpeechTextLimit(config: unknown): number {
  const limit = asOptionalRecord(asOptionalRecord(config)?.tts)?.maxTextLength;
  return typeof limit === "number" ? limit : DEFAULT_MAX_TEXT_LENGTH;
}

/** Browser playback only; the Gateway owns provider selection and synthesis. */
export class GatewaySpeechPlayback {
  private speech: AbortController | undefined;
  private audio: HTMLAudioElement | undefined;
  private ready: Promise<void> | undefined;
  private client: GatewayBrowserClient | undefined;
  private superseded: (() => void) | undefined;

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
    this.speech?.abort();
    if (this.client && activePlayback.get(this.client) === this) {
      activePlayback.delete(this.client);
    }
    this.superseded = undefined;
  }

  async speak(
    client: GatewayBrowserClient,
    text: string,
    method: "tts.speak" | "talk.speak" = "tts.speak",
    isCurrent: () => boolean = () => true,
    maxTextLength = DEFAULT_MAX_TEXT_LENGTH,
  ): Promise<void> {
    this.speech?.abort();
    const audio = this.prepare(client);
    const speech = new AbortController();
    this.speech = speech;
    try {
      const { playSpeechChunks } = await import("./speech-playback-output.ts");
      if (!speech.signal.aborted) {
        await playSpeechChunks(
          audio,
          this.ready,
          client,
          text,
          method,
          maxTextLength,
          isCurrent,
          speech.signal,
        );
      }
    } finally {
      if (this.speech === speech) {
        this.speech = undefined;
      }
    }
  }
}
