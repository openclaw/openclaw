import {
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
  realtimeVoiceAudioDurationMs,
} from "../../../talk/provider-types.js";

const POLL_MS = 250;
const RESPONSE_WAIT_MS = 10_000;

type SpeechEntry = {
  owner: object;
  run: () => Array<void | Promise<void>>;
  isClosing?: boolean;
};

type QueuedEntry = SpeechEntry & { epoch: number | undefined };

export type RelaySpeechHost = {
  /** Changes when a cancelled turn or continuity reset retires earlier work; undefined once closed. */
  epoch: () => number | undefined;
  isConnected: () => boolean;
  isContinuous: () => boolean;
  onFailure: (error: unknown) => void;
  onProviderError: (error: Error) => void;
  /** Nothing waits here and the last result has been heard, so other speech may follow. */
  onIdle: () => void;
};

/** Submits spoken results one after another, each once the previous one has been heard. */
export class RelaySpeechQueue {
  private submitting?: { epoch: number | undefined };
  private acceptedUntil = 0;
  private respondingUntil = 0;
  private playbackEndsAt = 0;
  private entries: QueuedEntry[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private isSpeaking = false;
  private handledSubmissions = 0;
  private readonly heldErrors = new Map<unknown, () => void>();

  constructor(private readonly host: RelaySpeechHost) {}

  noteResponseExpected(): void {
    this.respondingUntil = Date.now() + RESPONSE_WAIT_MS;
  }

  noteOutputAudio(byteLength: number): void {
    this.noteResponseExpected();
    const now = Date.now();
    this.playbackEndsAt =
      Math.max(now, this.playbackEndsAt) +
      realtimeVoiceAudioDurationMs(REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ, byteLength);
  }

  noteResponseSettled(): void {
    this.acceptedUntil = 0;
    this.respondingUntil = 0;
  }

  noteOutputCleared(): void {
    this.noteResponseSettled();
    this.playbackEndsAt = 0;
  }

  /** Whether a result is waiting here, or the last one from here hasn't been heard yet. */
  get isBusy(): boolean {
    const epoch = this.host.epoch();
    return (
      this.entries.some((entry) => entry.epoch === epoch) || (this.isSpeaking && !this.isQuiet())
    );
  }

  enqueue(entry: SpeechEntry): void {
    this.entries.push({ ...entry, epoch: this.host.epoch() });
    this.pump();
  }

  /** Submits something the voice will speak; a refused submission leaves nothing to wait for. */
  async speak(submit: () => void | Promise<void>): Promise<void> {
    const until = Date.now() + RESPONSE_WAIT_MS;
    this.acceptedUntil = until;
    this.isSpeaking = true;
    try {
      await submit();
      if (this.acceptedUntil === until) {
        this.acceptedUntil = Date.now() + RESPONSE_WAIT_MS;
      }
    } catch (error) {
      if (this.acceptedUntil === until) {
        this.acceptedUntil = 0;
      }
      throw error;
    }
  }

  /** Runs a submission whose refusal the caller handles, so it isn't an error of the session. */
  async handleRefusal(submit: () => Promise<void>): Promise<void> {
    this.handledSubmissions += 1;
    try {
      await submit();
    } catch (error) {
      this.heldErrors.delete(error);
      throw error;
    } finally {
      this.handledSubmissions -= 1;
    }
  }

  /** Providers may report a refusal right before they throw it, so wait briefly for that. */
  reportProviderError(error: Error): void {
    if (this.handledSubmissions === 0) {
      this.host.onProviderError(error);
      return;
    }
    const report = () => {
      if (this.heldErrors.get(error) === report) {
        this.heldErrors.delete(error);
        this.host.onProviderError(error);
      }
    };
    this.heldErrors.set(error, report);
    setTimeout(report, 0);
  }

  flushProviderErrors(): void {
    for (const report of this.heldErrors.values()) {
      report();
    }
  }

  drop(owner: object): void {
    this.entries = this.entries.filter((entry) => entry.owner !== owner || entry.isClosing);
  }

  private isQuiet(): boolean {
    const now = Date.now();
    return (
      this.host.isConnected() &&
      (!this.submitting || this.submitting.epoch !== this.host.epoch()) &&
      (this.host.isContinuous() ||
        now >= Math.max(this.acceptedUntil, this.respondingUntil, this.playbackEndsAt))
    );
  }

  /** Holds back the rest until the provider has decided, as a refusal changes what is said next. */
  private async submit(entry: QueuedEntry): Promise<void> {
    const submitting = { epoch: entry.epoch };
    this.submitting = submitting;
    this.handledSubmissions += 1;
    try {
      const results = await Promise.allSettled(
        entry.run().map((result) => Promise.resolve(result)),
      );
      const refusals = results.filter((result) => result.status === "rejected");
      for (const { reason } of refusals) {
        this.heldErrors.delete(reason);
      }
      const refused = refusals[0];
      // A refusal that arrives after its turn was retired concerns nothing the caller still expects.
      if (refused && entry.epoch === this.host.epoch()) {
        this.host.onFailure(refused.reason);
      }
    } finally {
      this.handledSubmissions -= 1;
      if (this.submitting === submitting) {
        this.submitting = undefined;
        this.pump();
      }
    }
  }

  private pump(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const epoch = this.host.epoch();
    this.entries = this.entries.filter((entry) => entry.epoch === epoch && epoch !== undefined);
    while (this.isQuiet()) {
      const entry = this.entries.shift();
      if (!entry) {
        this.isSpeaking = false;
        this.host.onIdle();
        return;
      }
      void this.submit(entry).catch(this.host.onFailure);
    }
    if (this.entries.length > 0 || (this.isSpeaking && epoch !== undefined)) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.pump(), POLL_MS);
      this.timer.unref?.();
    }
  }
}
