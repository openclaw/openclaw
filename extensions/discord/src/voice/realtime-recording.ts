import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { RetainedSpeech } from "./realtime-playback.js";
import type {
  DiscordVoiceSegmentOutcome,
  DiscordVoiceAudioReceipt,
  DiscordVoiceTranscriptCapture,
} from "./recording-types.js";
import { publishRecordingUtterance, type RecordingSource } from "./recording-utterance.js";

type Capture = DiscordVoiceTranscriptCapture | undefined;
export type RecordingDrains = DiscordVoiceTranscriptCapture["recordingDrains"];
const MAX_REALTIME_RECORDING_BYTES = 1024 * 1024;
const MAX_REALTIME_RECORDING_FINALS = 1_000;

export class DiscordRealtimeRecordingInput {
  initialReceipt: DiscordVoiceAudioReceipt | undefined;
  capture: Capture;
  startedAt: number | undefined;
  hasAudio = false;
  eligible = true;
  private writer?: "batch" | "realtime";

  claimWriter(writer: "batch" | "realtime"): boolean {
    this.writer ??= writer;
    return this.writer === writer;
  }

  replyCapture: Capture;
  readonly settled = createDeferred<void>();
  onAudioClosed?: () => void;
  unavailable: boolean;
  private readonly sealed = { audio: false, batch: false };
  private pending = 0;
  onChange: (() => void) | undefined;

  constructor(readonly batchDisabled: boolean) {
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
      // Once capture ends, later frames do not invalidate a final already accepted.
      // A failed receive still revokes it through reject().
      if (this.replyCapture?.isCurrent()) {
        this.replyCapture = undefined;
      }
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

  reject(): void {
    this.replyCapture = undefined;
    this.onAudioClosed?.();
    this.exclude();
  }

  seal(input: "audio" | "batch"): void {
    this.sealed[input] = true;
    if (input === "audio") {
      this.onAudioClosed?.();
    }
    this.onChange?.();
    this.settleWhenComplete();
  }

  private settleWhenComplete(): void {
    if (this.complete) {
      this.settled.resolve();
    }
  }

  get receiving(): boolean {
    return Boolean(this.initialReceipt && !this.sealed.audio && this.replyCapture);
  }

  get audioClosed(): boolean {
    return this.sealed.audio;
  }

  get complete(): boolean {
    return this.sealed.audio && this.sealed.batch && this.pending === 0;
  }
}

type QueuedRow = {
  text: string;
  bytes: number;
  startedAt?: number;
  capture: DiscordVoiceTranscriptCapture;
  speaker: { id: string; label: string };
  reply: boolean;
  ready: boolean;
  fallbackAfterReset?: boolean;
  waitThrough?: number;
  saved: ReturnType<typeof createDeferred<boolean>>;
  replayOf?: Promise<boolean>;
  input?: DiscordRealtimeRecordingInput;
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
  private readonly unsettled = new Set<number>();
  private readonly sequences = new WeakMap<DiscordRealtimeRecordingInput, number>();
  private inputSequence = 0;
  private previousWrites = new WeakMap<RetainedSpeech, Promise<boolean> | undefined>();
  private draining = false;
  private detached = false;
  private readonly registeredWith = new Set<RecordingDrains>();
  private drained: ReturnType<typeof createDeferred<void>> | undefined;
  private responding?: { input?: DiscordRealtimeRecordingInput; speech?: RetainedSpeech };
  private latestInputs: DiscordRealtimeRecordingInput[] = [];
  private rows: QueuedRow[] = [];

  constructor(
    private readonly params: {
      entry: RecordingSource;
      isCurrent: () => boolean;
      warn: (message: string) => void;
      roomDrains: RecordingDrains;
    },
  ) {}

  attach(input: DiscordRealtimeRecordingInput, speaker: { id: string; label: string }): void {
    input.onAudioClosed = () => {
      input.onAudioClosed = undefined;
      if (this.draining) {
        void this.publish();
      }
    };
    const sequence = ++this.inputSequence;
    this.sequences.set(input, sequence);
    this.unsettled.add(sequence);
    void input.settled.promise.then(() => {
      this.unsettled.delete(sequence);
      if (!input.eligible || !input.unavailable) {
        this.keep((row) => row.ready || row.input !== input || !row.fallbackAfterReset);
      }
      const first = this.unsettled.values().next().value ?? Infinity;
      for (const row of this.rows) {
        if (row.waitThrough !== undefined && row.waitThrough < first) {
          row.ready = true;
        }
      }
      void this.publish();
    });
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
    const { capture, speaker } = this;
    if (this.stopped || !speaker || !capture?.isCurrent() || !this.params.isCurrent()) {
      return;
    }
    const bytes = Buffer.byteLength(text);
    if (!this.makeRoom(bytes)) {
      this.params.warn(
        "discord voice: realtime recording backlog exceeded; configure batch audio transcription for independent recording.",
      );
      this.keep((row) => row.reply);
      this.close();
      return;
    }
    const startedAt = this.inputCount < 2 ? this.firstStartedAt : undefined;
    this.accept({
      text,
      bytes,
      startedAt,
      capture,
      speaker,
      reply: false,
      ready: false,
      input: this.latestInputs.find((input) => input.hasAudio),
      saved: createDeferred(),
    });
  }

  /** Capture that owns the question, even when another voice speaks the answer. */
  replyInput(): DiscordRealtimeRecordingInput | undefined {
    return this.latestInputs.find((input) => input.hasAudio);
  }

  replyCapture(): Capture {
    return this.replyInput()?.replyCapture;
  }

  beginReply(speech?: RetainedSpeech): void {
    if (speech && speech.recordable !== false && !speech.input) {
      const input = this.replyInput();
      if (
        speech.recordable === undefined ||
        (speech.recording === this && input?.replyCapture === speech.capture)
      ) {
        speech.input = input;
      }
    }
    this.responding ??= { input: speech ? speech.input : this.replyInput(), speech };
  }

  endReply(): void {
    this.responding = undefined;
  }

  /** Speaking a saved answer again records it only if the first save failed. */
  reply(text: string, activeSpeech?: RetainedSpeech): void {
    this.beginReply(activeSpeech);
    const response = this.responding;
    this.endReply();
    const speech = response?.speech ?? activeSpeech;
    const owner = speech?.recording ?? this;
    // Only earlier attempts count as replays. Every final in this attempt shares the same snapshot.
    if (speech && !this.previousWrites.has(speech)) {
      this.previousWrites.set(speech, speech.saved);
    }
    owner.enqueueReply(
      speech && this.previousWrites.get(speech),
      text,
      speech,
      speech ? speech.input : response?.input,
    );
  }

  private enqueueReply(
    replayOf: Promise<boolean> | undefined,
    text: string,
    speech?: RetainedSpeech,
    input?: DiscordRealtimeRecordingInput,
  ): void {
    const capture = input ? input.replyCapture : speech?.capture;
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
    const waitThrough = (input && this.sequences.get(input)) ?? this.inputSequence;
    const row: QueuedRow = {
      text,
      bytes,
      startedAt: Date.now(),
      capture,
      speaker: { id: "assistant", label: "Assistant" },
      reply: true,
      ready: (this.unsettled.values().next().value ?? Infinity) > waitThrough,
      waitThrough,
      saved: createDeferred(),
      replayOf,
      input,
    };
    if (speech) {
      const prior = speech.saved;
      speech.saved = prior
        ? prior.then((written) => written || row.saved.promise)
        : row.saved.promise;
    }
    this.accept(row);
  }

  private accept(row: QueuedRow): void {
    this.rows.push(row);
    this.settleRows();
    for (const drains of [row.capture.recordingDrains, this.params.roomDrains]) {
      this.registeredWith.add(drains);
      drains.add(this.drain);
    }
    void this.publish();
  }

  private isFull(
    bytes: number,
    rows = this.publishing ? [this.publishing, ...this.rows] : this.rows,
  ) {
    return (
      rows.length >= MAX_REALTIME_RECORDING_FINALS ||
      rows.reduce((total, row) => total + row.bytes, bytes) > MAX_REALTIME_RECORDING_BYTES
    );
  }

  private makeRoom(bytes: number): boolean {
    while (this.isFull(bytes)) {
      const newest = this.rows.findLast((row) => row.reply);
      if (!newest) {
        return this.publishing?.reply === true && !this.isFull(bytes, this.rows);
      }
      this.keep((row) => row !== newest);
    }
    return true;
  }

  private keep(wanted: (row: QueuedRow) => boolean): void {
    this.rows = this.rows.filter((row) => {
      const kept = wanted(row);
      if (!kept) {
        row.saved.resolve(false);
      }
      return kept;
    });
  }

  private settleRows(): void {
    if (this.stopped) {
      return;
    }
    for (const row of this.rows) {
      if (row.reply || row.ready) {
        continue;
      }
      const input = row.input;
      if (input?.eligible && input.replyCapture === row.capture) {
        row.ready =
          (input.complete && input.unavailable) ||
          (this.draining &&
            (input.receiving || input.audioClosed) &&
            input.claimWriter("realtime"));
      } else if (!input && !this.inputs.size) {
        row.ready = this.unavailable;
      }
    }
  }

  private readonly drain = (boundary?: "stop"): Promise<void> | undefined => {
    this.draining = true;
    this.settleRows();
    if (boundary === "stop") {
      for (const row of this.rows) {
        if (row.input?.receiving) {
          // Stop ends capture, not conversation. Later input failures cannot revoke accepted text.
          row.input = undefined;
        }
      }
    }
    this.close();
    if (!this.rows.length && !this.publishing) {
      return undefined;
    }
    this.drained ??= createDeferred<void>();
    return this.drained.promise;
  };

  finish(detached = false): void {
    if (!this.draining) {
      this.keep((row) => !row.reply || row.capture.isCurrent());
    }
    if (
      !this.draining &&
      (detached || this.rows.some((row) => row.reply && row.capture.isCurrent()))
    ) {
      // Stop and leave can still drain this queue through the recording owner.
      this.detached = true;
      void this.publish();
      return;
    }
    void this.drain();
  }

  resetContinuity(): void {
    this.previousWrites = new WeakMap();
    // A blocked write can delay publication after the next input already settled.
    this.settleRows();
    for (const row of this.rows) {
      if (!row.reply && row.input?.audioClosed && row.input.eligible && !row.input.complete) {
        row.fallbackAfterReset = true;
      }
    }
    this.keep((row) => !row.reply || (row.input?.audioClosed ?? true));
    this.close();
    this.endReply();
    this.latestInputs = [];
    this.capture = undefined;
    this.speaker = undefined;
    this.firstStartedAt = undefined;
    this.inputCount = 0;
    this.unavailable = false;
    this.stopped = this.draining;
  }

  close(): void {
    this.stopped = true;
    for (const input of this.inputs) {
      input.onChange = undefined;
    }
    this.inputs.clear();
    this.keep(
      (row) => row.reply || row.ready || (!this.draining && row.fallbackAfterReset !== undefined),
    );
    void this.publish();
  }

  private async publish(): Promise<void> {
    if (this.publishing) {
      return;
    }
    for (;;) {
      this.settleRows();
      const row = this.rows[0];
      if (!row) {
        break;
      }
      if (!row.ready && !(this.draining && row.reply && !row.input?.receiving)) {
        return;
      }
      this.rows.shift();
      const current = row.capture.isCurrent() && (this.detached || this.params.isCurrent());
      if ((!this.draining && !current) || (row.input && !row.input.replyCapture)) {
        row.saved.resolve(false);
        continue;
      }
      this.publishing = row;
      try {
        if (row.replayOf && (await row.replayOf)) {
          row.saved.resolve(true);
          continue;
        }
        await publishRecordingUtterance(
          { ...row.capture, onUtterance: row.capture.onAcceptedUtterance },
          this.params.entry,
          row.speaker,
          row,
        );
        row.saved.resolve(true);
      } catch {
        row.saved.resolve(false);
        this.params.warn(
          "discord voice: realtime recording publication failed; check transcript storage.",
        );
      } finally {
        this.publishing = undefined;
      }
    }
    for (const drains of this.registeredWith) {
      drains.delete(this.drain);
    }
    this.registeredWith.clear();
    this.drained?.resolve();
    this.drained = undefined;
  }
}
