import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type {
  DiscordVoiceSegmentOutcome,
  DiscordVoiceAudioReceipt,
  DiscordVoiceTranscriptCapture,
} from "./recording-types.js";
import { publishRecordingUtterance, type RecordingSource } from "./recording-utterance.js";

type Capture = DiscordVoiceTranscriptCapture | undefined;
const MAX_REALTIME_RECORDING_BYTES = 1024 * 1024;
const MAX_REALTIME_RECORDING_FINALS = 1_000;

export class DiscordRealtimeRecordingInput {
  initialReceipt: DiscordVoiceAudioReceipt | undefined;
  capture: Capture;
  startedAt: number | undefined;
  hasAudio = false;
  eligible = true;
  unavailable: boolean;
  readonly settled = createDeferred<void>();
  private readonly sealed = { audio: false, batch: false };
  private pending = 0;
  onChange: (() => void) | undefined;

  constructor(batchDisabled: boolean) {
    this.unavailable = batchDisabled;
  }

  noteReceipt(receipt: DiscordVoiceAudioReceipt): void {
    this.initialReceipt ??= receipt;
  }

  submit(receipt: DiscordVoiceAudioReceipt | undefined): void {
    if (!this.hasAudio) {
      this.hasAudio = true;
      this.capture = receipt?.capture;
      this.startedAt = receipt?.startedAt;
    }
    if (!receipt?.capture || receipt.capture !== this.capture) {
      this.eligible = false;
    }
    this.onChange?.();
  }

  observeBatch(result: Promise<DiscordVoiceSegmentOutcome>): void {
    this.pending += 1;
    void result
      .then(
        (outcome) => {
          if (outcome.status === "unavailable") {
            this.unavailable = true;
          } else {
            this.eligible = false;
          }
        },
        () => {
          this.eligible = false;
        },
      )
      .finally(() => {
        this.pending -= 1;
        this.onChange?.();
        this.settleWhenComplete();
      });
  }

  exclude(): void {
    this.eligible = false;
    this.onChange?.();
  }

  seal(input: "audio" | "batch"): void {
    this.sealed[input] = true;
    this.onChange?.();
    this.settleWhenComplete();
  }

  private settleWhenComplete(): void {
    if (this.complete) {
      this.settled.resolve();
    }
  }

  get complete(): boolean {
    return this.sealed.audio && this.sealed.batch && this.pending === 0;
  }
}

export class DiscordRealtimeRecording {
  private readonly inputs = new Set<DiscordRealtimeRecordingInput>();
  private capture: Capture;
  private speaker: { id: string; label: string } | undefined;
  private firstStartedAt: number | undefined;
  private inputCount = 0;
  private unavailable = false;
  private stopped = false;
  private publishing = false;
  private finishCompletion: ReturnType<typeof createDeferred<void>> | undefined;
  private bytes = 0;
  private readonly unsettled = new Set<Promise<void>>();
  private readonly released = createDeferred<void>();
  private replies: Promise<void> | undefined;
  private finals: Array<{ text: string; bytes: number; startedAt?: number }> = [];

  constructor(
    private readonly params: {
      entry: RecordingSource;
      isCurrent: () => boolean;
      warn: (message: string) => void;
    },
  ) {}

  attach(input: DiscordRealtimeRecordingInput, speaker: { id: string; label: string }): void {
    const settled = input.settled.promise;
    this.unsettled.add(settled);
    void settled.then(() => this.unsettled.delete(settled));
    if (this.stopped) {
      return;
    }
    let observed = false;
    const changed = () => {
      if (input.hasAudio && (!input.eligible || !input.capture?.isCurrent())) {
        this.close();
        return;
      }
      if (input.hasAudio && !observed) {
        observed = true;
        if (this.capture && this.capture !== input.capture) {
          this.close();
          return;
        }
        this.capture = input.capture;
        this.capture?.replyDrains.add(this.drainReplies);
        this.speaker ??= speaker;
        this.inputCount += 1;
        this.firstStartedAt ??= input.startedAt;
      }
      if (input.complete) {
        if (input.hasAudio && !input.unavailable) {
          this.close();
          return;
        }
        this.unavailable ||= input.hasAudio && input.unavailable;
        input.onChange = undefined;
        this.inputs.delete(input);
      }
      void this.publish();
    };
    this.inputs.add(input);
    input.onChange = changed;
    changed();
  }

  transcript(text: string): void {
    if (this.stopped || !this.capture?.isCurrent() || !this.params.isCurrent()) {
      return;
    }
    const bytes = Buffer.byteLength(text);
    if (
      this.finals.length + Number(this.publishing) >= MAX_REALTIME_RECORDING_FINALS ||
      bytes > MAX_REALTIME_RECORDING_BYTES - this.bytes
    ) {
      this.params.warn(
        "discord voice: realtime recording backlog exceeded; configure batch audio transcription for independent recording.",
      );
      this.close();
      return;
    }
    this.bytes += bytes;
    this.finals.push({
      text,
      bytes,
      ...(this.inputCount < 2 ? { startedAt: this.firstStartedAt } : {}),
    });
    void this.publish();
  }

  reply(text: string): void {
    const capture = this.capture;
    if (!capture?.isCurrent()) {
      return;
    }
    const utterance = { text, startedAt: Date.now() };
    const participants = Promise.race([Promise.all(this.unsettled), this.released.promise]);
    const replies = Promise.all([this.replies, participants])
      .then(() =>
        publishRecordingUtterance(
          capture,
          this.params.entry,
          { id: "assistant", label: "Assistant" },
          utterance,
        ),
      )
      .catch(() =>
        this.params.warn(
          "discord voice: assistant reply recording failed; check transcript storage.",
        ),
      )
      .finally(() => {
        if (this.replies === replies) {
          this.replies = undefined;
        }
      });
    this.replies = replies;
  }

  private readonly drainReplies = (): Promise<void> | undefined => {
    this.released.resolve();
    return this.replies;
  };

  finish(): void | Promise<void> {
    const replies = this.drainReplies();
    this.capture?.replyDrains.delete(this.drainReplies);
    const participants = this.finishParticipants();
    return replies ? Promise.all([participants, replies]).then(() => undefined) : participants;
  }

  private finishParticipants(): void | Promise<void> {
    if (this.finishCompletion) {
      return this.finishCompletion.promise;
    }
    if (!this.publishing) {
      this.close();
      return;
    }
    this.finishCompletion = createDeferred<void>();
    return this.finishCompletion.promise;
  }

  close(): void {
    this.stopped = true;
    for (const input of this.inputs) {
      input.onChange = undefined;
    }
    this.inputs.clear();
    this.bytes -= this.finals.reduce((total, final) => total + final.bytes, 0);
    this.finals = [];
    if (!this.publishing) {
      this.finishCompletion?.resolve();
    }
  }

  private async publish(): Promise<void> {
    if (this.publishing || this.stopped || this.inputs.size > 0 || !this.unavailable) {
      return;
    }
    this.publishing = true;
    try {
      while (this.finals.length > 0 && !this.stopped && this.inputs.size === 0) {
        const capture = this.capture;
        const speaker = this.speaker;
        if (!capture?.isCurrent() || !speaker || !this.params.isCurrent()) {
          this.close();
          break;
        }
        const final = this.finals.shift()!;
        try {
          await publishRecordingUtterance(capture, this.params.entry, speaker, final);
        } catch {
          this.params.warn(
            "discord voice: realtime recording publication failed; check transcript storage.",
          );
        } finally {
          this.bytes -= final.bytes;
        }
      }
    } finally {
      this.publishing = false;
      if (this.finishCompletion) {
        this.close();
      }
    }
  }
}
