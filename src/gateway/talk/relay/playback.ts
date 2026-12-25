import { randomUUID } from "node:crypto";
import { createDeferredCore } from "../../../shared/deferred.js";
import {
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
  realtimeVoiceAudioDurationMs,
} from "../../../talk/provider-types.js";

const PLAYBACK_ACK_GRACE_MS = 10_000;

type RequestedText = {
  onSpoken: () => void;
  responsesLeft: number;
  hasAudio: boolean;
};

type OpenResponse = {
  count: number;
  requestedAtMs: number;
  ended: Promise<void>;
  end: () => void;
};

export class RelayPlaybackBoundary {
  queuedFrames = 0;
  private estimatedEndMs = 0;
  private response?: OpenResponse;
  private unheard = false;
  private readonly unheardTexts = new Set<RequestedText>();
  private readonly openCalls = new Set<string>();
  private readonly waiting = new Map<string, (discarded?: boolean) => void>();

  constructor(private readonly sendMark: (markName: string) => void) {}

  queued(byteLength: number): void {
    this.queuedFrames += 1;
    const durationMs = realtimeVoiceAudioDurationMs(
      REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
      byteLength,
    );
    this.estimatedEndMs = Math.max(Date.now(), this.estimatedEndMs) + durationMs;
    for (const text of this.unheardTexts) {
      text.hasAudio ||= text.responsesLeft === 1;
    }
  }

  wait(signal?: AbortSignal): void | Promise<void> {
    const timeoutMs = this.estimatedEndMs + PLAYBACK_ACK_GRACE_MS - Date.now();
    if (signal?.aborted) {
      return;
    }
    const { estimatedEndMs } = this;
    if (timeoutMs <= 0) {
      this.settleAudio(estimatedEndMs === 0);
      return;
    }
    const markName = `relay-playback-${randomUUID()}`;
    return new Promise<void>((resolve) => {
      const release = () => settle(false);
      const settle = (played: boolean) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", release);
        this.waiting.delete(markName);
        if (!signal?.aborted && this.estimatedEndMs === estimatedEndMs) {
          this.settleAudio(played);
        }
        resolve();
      };
      let timer = setTimeout(release, timeoutMs);
      timer.unref?.();
      signal?.addEventListener("abort", release, { once: true });
      this.waiting.set(markName, (discarded) => {
        const played = discarded === false;
        const unplayedMs = this.estimatedEndMs === estimatedEndMs ? estimatedEndMs - Date.now() : 0;
        if (discarded || unplayedMs <= 0) {
          settle(played);
          return;
        }
        clearTimeout(timer);
        timer = setTimeout(() => settle(played), unplayedMs);
        timer.unref?.();
      });
      this.sendMark(markName);
    });
  }

  waitForRequestedSpeech(signal?: AbortSignal): Promise<void> | undefined {
    const pending = this.waitForResponse(signal) ?? (this.unheard && this.wait(signal));
    return pending ? pending.then(() => this.waitForRequestedSpeech(signal)) : undefined;
  }

  toolCalled(callId: string): void {
    this.openCalls.add(callId);
  }

  isResultAwaited(callId: string): boolean {
    return this.openCalls.has(callId);
  }

  responseRequested(params: {
    alreadyResponding: boolean;
    continuesResponse?: boolean;
    framesBefore: number;
    onSpoken?: () => void;
  }): void {
    const { alreadyResponding, continuesResponse = false, onSpoken } = params;
    this.unheard = true;
    if (this.response) {
      this.response.count += continuesResponse ? 0 : 1;
      this.response.requestedAtMs = Date.now();
    }
    const { count } =
      this.response ?? this.openResponse(alreadyResponding && !continuesResponse ? 2 : 1);
    if (onSpoken) {
      const responsesLeft = continuesResponse ? 1 : count;
      this.unheardTexts.add({
        onSpoken,
        responsesLeft,
        hasAudio: responsesLeft === 1 && this.queuedFrames > params.framesBefore,
      });
    }
  }

  responseEnded(completed: boolean): void {
    this.openCalls.clear();
    if (!this.response) {
      return;
    }
    this.endTexts(1, completed);
    if (--this.response.count <= 0) {
      this.closeResponse();
      if (this.unheardTexts.size > 0) {
        void this.wait();
      }
    }
  }

  private endTexts(responses: number, completed: boolean): void {
    for (const text of this.unheardTexts) {
      text.responsesLeft = Math.max(0, text.responsesLeft - responses);
      if (text.responsesLeft === 0 && !(completed && text.hasAudio)) {
        this.unheardTexts.delete(text);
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
          this.endTexts(response.count, false);
          this.closeResponse();
        }
        settle();
      };
      signal?.addEventListener("abort", settle, { once: true });
      void response.ended.then(settle);
      check();
    });
  }

  private settleAudio(played: boolean): void {
    this.estimatedEndMs = 0;
    if (!played) {
      this.keepTextsWithAudio();
    }
    if (!this.response) {
      this.unheard = false;
      for (const { onSpoken } of this.unheardTexts) {
        onSpoken();
      }
      this.unheardTexts.clear();
    }
  }

  private keepTextsWithAudio(): void {
    for (const text of this.unheardTexts) {
      if (text.hasAudio) {
        this.unheardTexts.delete(text);
      }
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

  acknowledge(markName: string, discarded?: boolean): boolean {
    if (discarded) {
      this.keepTextsWithAudio();
    }
    const settle = this.waiting.get(markName);
    settle?.(discarded);
    return settle !== undefined;
  }

  interrupted(): void {
    if (this.response && this.response.count > 1) {
      for (const text of this.unheardTexts) {
        if (text.responsesLeft <= 1) {
          this.unheardTexts.delete(text);
        }
      }
      this.clearAudio();
    } else {
      this.release();
    }
  }

  release(): void {
    this.unheardTexts.clear();
    this.unheard = false;
    this.openCalls.clear();
    this.closeResponse();
    this.clearAudio();
  }

  private clearAudio(): void {
    this.estimatedEndMs = 0;
    for (const settle of this.waiting.values()) {
      settle(true);
    }
  }
}
