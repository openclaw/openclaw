import { randomUUID } from "node:crypto";
import {
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
  realtimeVoiceAudioDurationMs,
} from "../../../talk/provider-types.js";

const PLAYBACK_ACK_GRACE_MS = 10_000;

/** Lets the relay wait until its client has played the audio sent so far. */
export class RelayPlaybackBoundary {
  private estimatedEndMs = 0;
  private readonly waiting = new Map<string, () => void>();

  constructor(private readonly sendMark: (markName: string) => void) {}

  queued(byteLength: number): void {
    const durationMs = realtimeVoiceAudioDurationMs(
      REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
      byteLength,
    );
    this.estimatedEndMs = Math.max(Date.now(), this.estimatedEndMs) + durationMs;
  }

  /** Resolves on the client's mark; the estimate only bounds a client that never answers. */
  wait(signal?: AbortSignal): void | Promise<void> {
    const timeoutMs = this.estimatedEndMs + PLAYBACK_ACK_GRACE_MS - Date.now();
    if (timeoutMs <= 0 || signal?.aborted) {
      return;
    }
    const markName = `relay-playback-${randomUUID()}`;
    return new Promise<void>((resolve) => {
      const settle = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", settle);
        this.waiting.delete(markName);
        resolve();
      };
      const timer = setTimeout(settle, timeoutMs);
      timer.unref?.();
      signal?.addEventListener("abort", settle, { once: true });
      this.waiting.set(markName, settle);
      this.sendMark(markName);
    });
  }

  acknowledge(markName: string): boolean {
    const settle = this.waiting.get(markName);
    settle?.();
    return settle !== undefined;
  }

  /** Playback was cleared or the session ended. */
  release(): void {
    this.estimatedEndMs = 0;
    for (const settle of this.waiting.values()) {
      settle();
    }
  }
}
