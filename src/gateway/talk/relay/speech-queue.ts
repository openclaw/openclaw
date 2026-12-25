import {
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
  realtimeVoiceAudioDurationMs,
} from "../../../talk/provider-types.js";

const POLL_MS = 250;
const RESPONSE_WAIT_MS = 10_000;

type SpeechEntry = {
  owner: object;
  run: () => Array<void | Promise<void>>;
};

export type RelaySpeechHost = {
  /** Changes when a cancelled turn or continuity reset retires earlier work; undefined once closed. */
  epoch: () => number | undefined;
  isConnected: () => boolean;
  isContinuous: () => boolean;
  onFailure: (error: unknown) => void;
};

/** Submits spoken results one after another, each once the previous one has been heard. */
export class RelaySpeechQueue {
  private submittingUntil = 0;
  private acceptedUntil = 0;
  private respondingUntil = 0;
  private playbackEndsAt = 0;
  private entries: Array<SpeechEntry & { epoch: number | undefined; notBefore?: number }> = [];
  private timer?: ReturnType<typeof setTimeout>;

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

  get hasEntries(): boolean {
    const epoch = this.host.epoch();
    return this.entries.some((entry) => entry.epoch === epoch);
  }

  enqueue(entry: SpeechEntry): void {
    this.entries.push({ ...entry, epoch: this.host.epoch() });
    if (!this.timer) {
      this.pump();
    }
  }

  /** Submits something the voice will speak; a refused submission leaves nothing to wait for. */
  async speak(submit: () => void | Promise<void>): Promise<void> {
    const until = Date.now() + RESPONSE_WAIT_MS;
    this.acceptedUntil = until;
    try {
      await submit();
    } catch (error) {
      if (this.acceptedUntil === until) {
        this.acceptedUntil = 0;
      }
      throw error;
    }
  }

  /** Puts entries in front, so that nothing already waiting overtakes them. */
  enqueueFirst(entries: SpeechEntry[], delayMs = 0): void {
    const epoch = this.host.epoch();
    const notBefore = Date.now() + delayMs;
    this.entries.unshift(...entries.map((entry) => ({ ...entry, epoch, notBefore })));
    this.pump();
  }

  drop(owner: object): void {
    this.entries = this.entries.filter((entry) => entry.owner !== owner);
  }

  private isQuiet(): boolean {
    const now = Date.now();
    return (
      this.host.isConnected() &&
      now >= Math.max(this.submittingUntil, this.entries[0]?.notBefore ?? 0) &&
      (this.host.isContinuous() ||
        now >= Math.max(this.acceptedUntil, this.respondingUntil, this.playbackEndsAt))
    );
  }

  private async submit(entry: SpeechEntry): Promise<void> {
    const until = Date.now() + RESPONSE_WAIT_MS;
    this.submittingUntil = until;
    try {
      const results = await Promise.allSettled(
        entry.run().map((result) => Promise.resolve(result)),
      );
      const refused = results.find((result) => result.status === "rejected");
      if (refused) {
        this.host.onFailure(refused.reason);
      }
    } finally {
      if (this.submittingUntil === until) {
        this.submittingUntil = 0;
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
        return;
      }
      void this.submit(entry).catch(this.host.onFailure);
    }
    if (this.entries.length > 0) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.pump(), POLL_MS);
      this.timer.unref?.();
    }
  }
}
