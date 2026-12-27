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
  captureEligible = true;
  participantWrite?: Promise<ParticipantWrite>;
  batchWrite?: "superseded" | "failed";
  unavailable: boolean;
  private readonly completion = createDeferred<void>();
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
      this.captureEligible = false;
    }
    this.changed();
  }

  observeBatch(result: Promise<DiscordVoiceSegmentOutcome>): void {
    this.pending += 1;
    void result
      .then(
        (outcome) => {
          if (outcome.status === "transcribed" || outcome.status === "empty") {
            this.batchWrite = "superseded";
          } else if (outcome.status === "excluded" && outcome.appendFailed) {
            this.batchWrite = "failed";
          }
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
        this.changed();
      });
  }

  exclude(): void {
    this.eligible = false;
    this.captureEligible = false;
    this.changed();
  }

  seal(input: "audio" | "batch"): void {
    this.sealed[input] = true;
    this.changed();
  }

  get complete(): boolean {
    return this.sealed.audio && this.sealed.batch && this.pending === 0;
  }

  whenComplete(): Promise<void> {
    return this.completion.promise;
  }

  private changed(): void {
    this.onChange?.();
    if (this.complete) {
      this.completion.resolve();
    }
  }
}

type ParticipantWrite = "saved" | "failed" | "discarded" | "superseded";

export class DiscordRealtimeRecording {
  private readonly inputs = new Map<DiscordRealtimeRecordingInput, number>();
  private nextInput = 0;
  private latestInput?: DiscordRealtimeRecordingInput;
  private capture: Capture;
  private speaker: { id: string; label: string } | undefined;
  private firstStartedAt: number | undefined;
  private inputCount = 0;
  private unavailable = false;
  private stopped = false;
  private publishing = false;
  private finishCompletion: ReturnType<typeof createDeferred<void>> | undefined;
  private bytes = 0;
  private finals: Array<{
    text: string;
    bytes: number;
    startedAt?: number;
    throughInput: number;
    stored: ReturnType<typeof createDeferred<ParticipantWrite>>;
  }> = [];

  constructor(
    private readonly params: {
      entry: RecordingSource;
      isCurrent: () => boolean;
      warn: (message: string) => void;
    },
  ) {}

  attach(input: DiscordRealtimeRecordingInput, speaker: { id: string; label: string }): void {
    if (this.stopped) {
      return;
    }
    let observed = false;
    const changed = () => {
      if (input.hasAudio && (!input.eligible || !input.capture?.isCurrent())) {
        this.close(input.batchWrite ?? "discarded");
        return;
      }
      if (input.hasAudio && !observed) {
        observed = true;
        if (this.capture && this.capture !== input.capture) {
          this.close();
          return;
        }
        this.latestInput = input;
        this.capture = input.capture;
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
    this.inputs.set(input, ++this.nextInput);
    input.onChange = changed;
    changed();
  }

  transcript(text: string, candidates: readonly DiscordRealtimeRecordingInput[]): void {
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
    const stored = createDeferred<ParticipantWrite>();
    for (const input of candidates) {
      input.participantWrite = stored.promise;
    }
    if (this.latestInput) {
      this.latestInput.participantWrite = stored.promise;
    }
    this.finals.push({
      stored,
      throughInput: this.nextInput,
      text,
      bytes,
      ...(this.inputCount < 2 ? { startedAt: this.firstStartedAt } : {}),
    });
    void this.publish();
  }

  finish(): void | Promise<void> {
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

  close(reason: Exclude<ParticipantWrite, "saved"> = "discarded"): void {
    this.stopped = true;
    for (const input of this.inputs.keys()) {
      input.onChange = undefined;
    }
    this.inputs.clear();
    this.bytes -= this.finals.reduce((total, final) => total + final.bytes, 0);
    for (const final of this.finals) {
      final.stored.resolve(reason);
    }
    this.finals = [];
    if (!this.publishing) {
      this.finishCompletion?.resolve();
    }
  }

  private async publish(): Promise<void> {
    if (this.publishing || this.stopped || !this.unavailable) {
      return;
    }
    this.publishing = true;
    try {
      while (this.finals.length > 0 && !this.stopped) {
        const oldest = this.inputs.values().next();
        if (!oldest.done && oldest.value <= this.finals[0]!.throughInput) {
          break;
        }
        const capture = this.capture;
        const speaker = this.speaker;
        if (!capture?.isCurrent() || !speaker || !this.params.isCurrent()) {
          this.close();
          break;
        }
        const final = this.finals.shift()!;
        try {
          await publishRecordingUtterance(capture, this.params.entry, speaker, final);
          final.stored.resolve("saved");
        } catch {
          final.stored.resolve("failed");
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
