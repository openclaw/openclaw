import { formatErrorMessage } from "../../../infra/errors.js";
import {
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
  realtimeVoiceAudioDurationMs,
} from "../../../talk/provider-types.js";

const POLL_MS = 250;
const RESPONSE_WAIT_MS = 10_000;

type SpeechEntry = {
  owner: object;
  run: () => Array<void | Promise<void>>;
  /** Called before the next entry runs if this one was played without being interrupted. */
  onHeard?: () => void;
};

export type RelaySpeechHost = {
  /** Changes when a cancelled turn or continuity reset retires earlier work; undefined once closed. */
  epoch: () => number | undefined;
  isConnected: () => boolean;
  isContinuous: () => boolean;
  warn: (message: string) => void;
};

/** Submits spoken results one after another, each once the previous one has been heard. */
export class RelaySpeechQueue {
  private respondingUntil = 0;
  private playbackEndsAt = 0;
  private entries: Array<SpeechEntry & { epoch: number | undefined }> = [];
  private timer?: ReturnType<typeof setTimeout>;
  private onHeard?: () => void;
  private audioStarted = false;

  constructor(private readonly host: RelaySpeechHost) {}

  noteResponseExpected(): void {
    this.respondingUntil = Date.now() + RESPONSE_WAIT_MS;
  }

  noteOutputAudio(byteLength: number): void {
    this.noteResponseExpected();
    this.audioStarted = true;
    const now = Date.now();
    this.playbackEndsAt =
      Math.max(now, this.playbackEndsAt) +
      realtimeVoiceAudioDurationMs(REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ, byteLength);
  }

  noteResponseSettled(): void {
    this.respondingUntil = 0;
  }

  noteOutputCleared(): void {
    this.respondingUntil = 0;
    this.playbackEndsAt = 0;
    this.onHeard = undefined;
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

  drop(owner: object): void {
    this.entries = this.entries.filter((entry) => entry.owner !== owner);
  }

  private isQuiet(): boolean {
    const now = Date.now();
    return (
      this.host.isConnected() &&
      (this.host.isContinuous() || (now >= this.respondingUntil && now >= this.playbackEndsAt))
    );
  }

  private pump(): void {
    this.timer = undefined;
    const epoch = this.host.epoch();
    this.entries = this.entries.filter((entry) => entry.epoch === epoch && epoch !== undefined);
    while (this.isQuiet()) {
      const entry = this.entries.shift();
      if (!entry) {
        return;
      }
      if (this.audioStarted && !this.host.isContinuous()) {
        this.onHeard?.();
      }
      this.onHeard = entry.onHeard;
      this.audioStarted = false;
      const submitted = async () => {
        await Promise.all(entry.run().map((result) => Promise.resolve(result)));
      };
      void submitted().catch((error: unknown) =>
        this.host.warn(`failed to submit realtime relay speech: ${formatErrorMessage(error)}`),
      );
    }
    if (this.entries.length > 0) {
      this.timer = setTimeout(() => this.pump(), POLL_MS);
      this.timer.unref?.();
    }
  }
}
