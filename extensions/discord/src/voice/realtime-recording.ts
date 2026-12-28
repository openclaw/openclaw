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
  replyCapture: Capture;
  readonly settled = createDeferred<void>();
  unavailable: boolean;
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
      this.replyCapture = receipt?.capture;
      this.startedAt = receipt?.startedAt;
    }
    if (!receipt?.capture || receipt.capture !== this.capture) {
      this.eligible = false;
      this.replyCapture = undefined;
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
    this.replyCapture = undefined;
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

type QueuedRow = {
  text: string;
  bytes: number;
  startedAt?: number;
  reply?: { capture: DiscordVoiceTranscriptCapture; ready: boolean };
};

export class DiscordRealtimeRecording {
  private readonly inputs = new Set<DiscordRealtimeRecordingInput>();
  private capture: Capture;
  private speaker: { id: string; label: string } | undefined;
  private firstStartedAt: number | undefined;
  private inputCount = 0;
  private unavailable = false;
  private stopped = false;
  private publishing: QueuedRow | undefined;
  private readonly unsettled = new Set<Promise<void>>();
  private draining = false;
  private readonly captures = new Set<DiscordVoiceTranscriptCapture>();
  private drained: ReturnType<typeof createDeferred<void>> | undefined;
  private latestInputs: DiscordRealtimeRecordingInput[] = [];
  private carriedCapture: Capture;
  private carriedReply: string | undefined;
  private lastReply: string | undefined;
  private rows: QueuedRow[] = [];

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
    this.latestInputs = [
      input,
      ...this.latestInputs.filter((latest) => latest.hasAudio).slice(0, 1),
    ];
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
    if (!this.makeRoom(bytes)) {
      this.params.warn(
        "discord voice: realtime recording backlog exceeded; configure batch audio transcription for independent recording.",
      );
      this.close();
      return;
    }
    this.rows.push({
      text,
      bytes,
      ...(this.inputCount < 2 ? { startedAt: this.firstStartedAt } : {}),
    });
    void this.publish();
  }

  reply(text: string): void {
    if (text === this.carriedReply) {
      this.carriedReply = undefined;
      return;
    }
    const capture = this.replyCapture;
    if (!capture?.isCurrent()) {
      return;
    }
    const bytes = Buffer.byteLength(text);
    if (this.isFull(bytes)) {
      this.params.warn(
        "discord voice: assistant reply backlog exceeded; check transcript storage.",
      );
      return;
    }
    this.lastReply = text;
    const reply = { capture, ready: this.draining };
    this.rows.push({ text, bytes, startedAt: Date.now(), reply });
    this.awaitedBy(capture);
    void Promise.all(this.unsettled).then(() => {
      reply.ready = true;
      void this.publish();
    });
    void this.publish();
  }

  private get replyCapture(): Capture {
    const heard = this.latestInputs.find((input) => input.hasAudio);
    return heard ? heard.replyCapture : this.carriedCapture;
  }

  carryRepliesFrom(previous: DiscordRealtimeRecording, speech: readonly string[]): void {
    this.carriedCapture = previous.replyCapture;
    this.carriedReply = speech.find((text) => text === previous.lastReply);
  }

  private isFull(bytes: number): boolean {
    const rows = this.publishing ? [this.publishing, ...this.rows] : this.rows;
    return (
      rows.length >= MAX_REALTIME_RECORDING_FINALS ||
      rows.reduce((total, row) => total + row.bytes, bytes) > MAX_REALTIME_RECORDING_BYTES
    );
  }

  private makeRoom(bytes: number): boolean {
    while (this.isFull(bytes)) {
      const reply = this.rows.findLastIndex((row) => row.reply);
      if (reply === -1) {
        return false;
      }
      this.rows.splice(reply, 1);
    }
    return true;
  }

  private readonly drain = (): Promise<void> | undefined => {
    this.draining = true;
    for (const { reply } of this.rows) {
      if (reply) {
        reply.ready = true;
      }
    }
    if (this.inputs.size > 0 || !this.unavailable) {
      this.close();
    }
    void this.publish();
    if (!this.rows.length && !this.publishing) {
      return undefined;
    }
    this.drained ??= createDeferred<void>();
    return this.drained.promise;
  };

  finish(): void {
    if (this.drain() && this.capture) {
      this.awaitedBy(this.capture);
    }
  }

  private awaitedBy(capture: DiscordVoiceTranscriptCapture): void {
    this.captures.add(capture);
    capture.recordingDrains.add(this.drain);
  }

  resetContinuity(): void {
    this.rows = this.rows.filter((row) => !row.reply || row.reply.ready);
    this.close();
    this.latestInputs = [];
    this.carriedCapture = undefined;
  }

  close(): void {
    this.stopped = true;
    for (const input of this.inputs) {
      input.onChange = undefined;
    }
    this.inputs.clear();
    this.rows = this.rows.filter((row) => row.reply);
    void this.publish();
  }

  private async publish(): Promise<void> {
    if (this.publishing) {
      return;
    }
    for (let row = this.rows[0]; row; row = this.rows[0]) {
      const participantReady = !this.stopped && this.inputs.size === 0 && this.unavailable;
      if (!(row.reply ? row.reply.ready : participantReady)) {
        return;
      }
      const capture = row.reply?.capture ?? this.capture;
      const speaker = row.reply ? { id: "assistant", label: "Assistant" } : this.speaker;
      if (
        !capture ||
        !speaker ||
        (!row.reply && !(this.draining || (capture.isCurrent() && this.params.isCurrent())))
      ) {
        this.close();
        return;
      }
      this.publishing = this.rows.shift()!;
      try {
        await publishRecordingUtterance(
          { ...capture, onUtterance: capture.onAcceptedUtterance },
          this.params.entry,
          speaker,
          row,
        );
      } catch {
        this.params.warn(
          "discord voice: realtime recording publication failed; check transcript storage.",
        );
      } finally {
        this.publishing = undefined;
      }
    }
    for (const capture of this.captures) {
      capture.recordingDrains.delete(this.drain);
    }
    this.captures.clear();
    this.drained?.resolve();
    this.drained = undefined;
  }
}
