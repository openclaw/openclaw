import { randomUUID } from "node:crypto";
import { createDeferredCore } from "../../../shared/deferred.js";
import {
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
  realtimeVoiceAudioDurationMs,
} from "../../../talk/provider-types.js";

const PLAYBACK_ACK_GRACE_MS = 10_000;

type OpenResponse = {
  count: number;
  requestedAtMs: number;
  ended: Promise<void>;
  end: () => void;
};

export class RelayPlaybackBoundary {
  private estimatedEndMs = 0;
  private response?: OpenResponse;
  private unheard = false;
  private readonly unheardTexts = new Set<() => void>();
  private readonly openCalls = new Set<string>();
  private readonly waiting = new Map<string, () => void>();

  constructor(private readonly sendMark: (markName: string) => void) {}

  queued(byteLength: number): void {
    const durationMs = realtimeVoiceAudioDurationMs(
      REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
      byteLength,
    );
    this.estimatedEndMs = Math.max(Date.now(), this.estimatedEndMs) + durationMs;
  }

  wait(signal?: AbortSignal): void | Promise<void> {
    const timeoutMs = this.estimatedEndMs + PLAYBACK_ACK_GRACE_MS - Date.now();
    if (signal?.aborted) {
      return;
    }
    if (timeoutMs <= 0) {
      this.heard();
      return;
    }
    const { estimatedEndMs } = this;
    const markName = `relay-playback-${randomUUID()}`;
    return new Promise<void>((resolve) => {
      const settle = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", settle);
        this.waiting.delete(markName);
        if (!signal?.aborted && this.estimatedEndMs === estimatedEndMs) {
          this.estimatedEndMs = 0;
          this.heard();
        }
        resolve();
      };
      const timer = setTimeout(settle, timeoutMs);
      timer.unref?.();
      signal?.addEventListener("abort", settle, { once: true });
      this.waiting.set(markName, settle);
      this.sendMark(markName);
    });
  }

  waitForRequestedSpeech(signal?: AbortSignal): Promise<void> | undefined {
    return this.waitForResponse(signal) ?? ((this.unheard && this.wait(signal)) || undefined);
  }

  toolCalled(callId: string): void {
    this.openCalls.add(callId);
  }

  isResultAwaited(callId: string): boolean {
    return this.openCalls.has(callId);
  }

  responseRequested(
    alreadyResponding: boolean,
    continuesResponse = false,
    onInterrupted?: () => void,
  ): void {
    this.unheard = true;
    if (onInterrupted) {
      this.unheardTexts.add(onInterrupted);
    }
    if (this.response) {
      this.response.count += continuesResponse ? 0 : 1;
      this.response.requestedAtMs = Date.now();
    } else {
      this.openResponse(alreadyResponding && !continuesResponse ? 2 : 1);
    }
  }

  responseEnded(): void {
    this.openCalls.clear();
    if (this.response && --this.response.count <= 0) {
      this.closeResponse();
      if (this.unheardTexts.size > 0) {
        void this.wait();
      }
    }
  }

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

  private heard(): void {
    if (!this.response) {
      this.unheard = false;
      this.unheardTexts.clear();
    }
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

  interrupted(): void {
    // Gemini reports the response that a new prompt cut off as interrupted, then answers the prompt.
    if (this.response && this.response.count > 1) {
      this.clearAudio();
    } else {
      this.release();
    }
  }

  release(): void {
    for (const onInterrupted of this.unheardTexts) {
      onInterrupted();
    }
    this.unheardTexts.clear();
    this.unheard = false;
    this.openCalls.clear();
    this.closeResponse();
    this.clearAudio();
  }

  private clearAudio(): void {
    this.estimatedEndMs = 0;
    for (const settle of this.waiting.values()) {
      settle();
    }
  }
}
