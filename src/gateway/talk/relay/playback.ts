import { randomUUID } from "node:crypto";
import { createDeferredCore } from "../../../shared/deferred.js";
import {
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
  realtimeVoiceAudioDurationMs,
} from "../../../talk/provider-types.js";

const PLAYBACK_ACK_GRACE_MS = 10_000;

type OpenResponse = {
  /** Responses that the provider still has to end. */
  count: number;
  requestedAtMs: number;
  ended: Promise<void>;
  end: () => void;
};

/** Lets the relay wait until the provider answered and its client has played the audio so far. */
export class RelayPlaybackBoundary {
  private estimatedEndMs = 0;
  private response?: OpenResponse;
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

  /** A new prompt interrupts a response, even one that has no audio yet. */
  responseRequested(alreadyResponding: boolean): void {
    if (this.response) {
      this.response.count += 1;
      this.response.requestedAtMs = Date.now();
    } else {
      this.openResponse(alreadyResponding ? 2 : 1);
    }
  }

  responseEnded(): void {
    if (this.response && --this.response.count <= 0) {
      this.closeResponse();
    }
  }

  /** Undefined if no response is open. A provider that never ends one only delays the caller. */
  waitForResponse(signal?: AbortSignal, responding = false): Promise<void> | undefined {
    if (signal?.aborted || (!this.response && !responding)) {
      return undefined;
    }
    const response = this.response ?? this.openResponse(1);
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", settle);
        resolve();
      };
      const check = () => {
        const waitUntilMs = Math.max(this.estimatedEndMs, response.requestedAtMs);
        const timeoutMs = waitUntilMs + PLAYBACK_ACK_GRACE_MS - Date.now();
        if (timeoutMs > 0) {
          timer = setTimeout(check, timeoutMs);
          timer.unref?.();
          return;
        }
        if (this.response === response) {
          this.closeResponse();
        }
        settle();
      };
      signal?.addEventListener("abort", settle, { once: true });
      void response.ended.then(settle);
      check();
    });
  }

  private openResponse(count: number): OpenResponse {
    const { promise: ended, resolve: end } = createDeferredCore();
    return (this.response = { count, requestedAtMs: Date.now(), ended, end });
  }

  private closeResponse(): void {
    this.response?.end();
    this.response = undefined;
  }

  acknowledge(markName: string): boolean {
    const settle = this.waiting.get(markName);
    settle?.();
    return settle !== undefined;
  }

  /** Playback was cleared or the session ended. */
  release(): void {
    this.estimatedEndMs = 0;
    this.closeResponse();
    for (const settle of this.waiting.values()) {
      settle();
    }
  }
}
