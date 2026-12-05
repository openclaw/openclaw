import { randomUUID } from "node:crypto";
import type { StreamFrameAdapter } from "./stream-frame-adapter.js";

const TELEPHONY_SAMPLE_RATE = 8_000;
const TELEPHONY_CHUNK_BYTES = 160;
// The lead absorbs event-loop timer lateness and network jitter in the telephony edge buffer.
// Barge-in clear flushes both queues, so this cushion does not add interruption latency.
const LEAD_MS = 160;
const DEFAULT_MAX_QUEUED_AUDIO_BYTES = TELEPHONY_SAMPLE_RATE * 120;
const QUEUE_COMPACT_HEAD_THRESHOLD = 256;
const MAX_PLAYBACK_SEGMENTS = 128;
const MAX_PENDING_MARK_BOUNDARIES = 64;

type RealtimeAudioQueueItem =
  | {
      chunk: Buffer;
      durationMs: number;
      segment: RealtimePlaybackSegment;
      type: "audio";
    }
  | {
      name: string;
      onSent?: (sent: boolean) => void;
      type: "mark";
    };

/** Retained playout accounting for one run of same-item provider audio. */
type RealtimePlaybackSegment = {
  itemId?: string;
  totalMs: number;
  sentMs: number;
  /** Cumulative send position of the segment's last sent frame. */
  lastSentEndMs?: number;
};

/** Send-time snapshot binding a carrier mark to the playback prefix before it. */
type RealtimeMarkBoundary = {
  name: string;
  sentMs: number;
};

export class RealtimeAudioPacer {
  private queue: RealtimeAudioQueueItem[] = [];
  private queueHead = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private queuedAudioBytes = 0;
  private closed = false;
  private streamClockMs: number | null = null;
  private playbackSegments: RealtimePlaybackSegment[] = [];
  private sentAudioMs = 0;
  private carrierAudioEndsAt = 0;
  private retiredAudioMs = 0;
  private confirmedPlayedMs = 0;
  private readonly playbackMarkPrefix = `openclaw-playout-${randomUUID()}`;
  private playbackMarkSequence = 0;
  private lastPlaybackMarkMs = 0;
  private markBoundaries: RealtimeMarkBoundary[] = [];
  private retiredItemOffsets = new Map<string, number>();

  constructor(
    private readonly params: {
      onBackpressure?: () => void;
      /** Fires whenever queued audio and playback state are discarded. */
      onPlaybackReset?: () => void;
      /** Fires for each audio chunk actually written to the carrier stream. */
      onAudioSent?: (audio: Buffer) => void;
      send: (message: string) => boolean;
      serializer: Pick<StreamFrameAdapter, "serializeMedia" | "serializeClear" | "serializeMark">;
    },
  ) {}

  /** Queue mulaw audio and split it into 20ms-ish telephony chunks. */
  sendAudio(muLaw: Buffer, metadata?: { itemId?: string }): void {
    if (this.closed || muLaw.length === 0) {
      return;
    }
    for (let offset = 0; offset < muLaw.length; offset += TELEPHONY_CHUNK_BYTES) {
      const chunk = Buffer.from(muLaw.subarray(offset, offset + TELEPHONY_CHUNK_BYTES));
      if (this.queuedAudioBytes + chunk.length > DEFAULT_MAX_QUEUED_AUDIO_BYTES) {
        this.failBackpressure();
        return;
      }
      const durationMs = chunk.length / 8;
      const segment = this.extendPlaybackSegment(metadata?.itemId, durationMs);
      if (!segment) {
        // Retention is at capacity with live segments. Losing a queued item's
        // playback identity would corrupt interruption accounting, so tear
        // down through the existing backpressure path instead of admitting it.
        this.failBackpressure();
        return;
      }
      this.queue.push({
        type: "audio",
        chunk,
        durationMs,
        segment,
      });
      this.queuedAudioBytes += chunk.length;
    }
    this.ensurePump();
  }

  /**
   * Retained provider items in playback order with consumed playout duration.
   * Queued audio has not reached the telephony line, so unplayed items report zero.
   */
  getPlaybackState(): { itemId: string; audioEndMs: number }[] {
    let remaining = Math.max(0, this.confirmedPlayedMs - this.retiredAudioMs);
    const playedByItem = new Map<string, number>();
    for (const segment of this.playbackSegments) {
      const consumed = Math.min(remaining, segment.sentMs);
      remaining -= consumed;
      if (segment.itemId !== undefined) {
        const previousMs =
          playedByItem.get(segment.itemId) ?? this.retiredItemOffsets.get(segment.itemId) ?? 0;
        playedByItem.set(segment.itemId, previousMs + consumed);
      }
    }
    return Array.from(playedByItem, ([itemId, audioEndMs]) => ({
      itemId,
      audioEndMs: Math.floor(audioEndMs),
    }));
  }

  /** Estimate media still buffered at the carrier from actual send cadence. */
  getEstimatedCarrierBufferedMs(): number {
    return Math.max(0, this.carrierAudioEndsAt - Date.now());
  }

  /** Queue a provider mark frame after prior audio frames. */
  sendMark(name: string, onSent?: (sent: boolean) => void): void {
    if (this.closed || !name) {
      onSent?.(false);
      return;
    }
    this.queue.push({ type: "mark", name, onSent });
    this.ensurePump();
  }

  /** Retire the playback prefix once the carrier confirms playout reached the mark. */
  acknowledgeMark(name?: string): void {
    if (this.closed || !name) {
      return;
    }
    const boundaryIndex = this.markBoundaries.findIndex((boundary) => boundary.name === name);
    if (boundaryIndex < 0) {
      return;
    }
    // Carrier marks fire in send order, so every earlier boundary retires too.
    const boundary = this.markBoundaries[boundaryIndex];
    this.markBoundaries.splice(0, boundaryIndex + 1);
    if (!boundary) {
      return;
    }
    // Progress marks can confirm a prefix while the same item still has queued audio.
    while (this.playbackSegments.length > 0) {
      const head = this.playbackSegments[0];
      if (
        !head ||
        head.sentMs < head.totalMs ||
        head.lastSentEndMs === undefined ||
        head.lastSentEndMs > boundary.sentMs
      ) {
        break;
      }
      this.playbackSegments.shift();
      this.retiredAudioMs += head.sentMs;
      // Providers can resume the same item after acknowledgement; retain its played offset.
      if (head.itemId !== undefined) {
        this.retiredItemOffsets.set(
          head.itemId,
          (this.retiredItemOffsets.get(head.itemId) ?? 0) + head.sentMs,
        );
      }
    }
    this.confirmedPlayedMs = Math.max(
      this.confirmedPlayedMs,
      Math.min(boundary.sentMs, this.sentAudioMs),
    );
  }

  /** Clear queued audio and notify the provider stream. */
  clearAudio(): number {
    if (this.closed) {
      return 0;
    }
    const clearedAudioBytes = this.queuedAudioBytes;
    this.resetPlaybackState();
    this.params.send(this.params.serializer.serializeClear());
    return clearedAudioBytes;
  }

  /** True while queued audio or a paced send timer can still reach the telephony stream. */
  hasPendingAudio(): boolean {
    return !this.closed && (this.queuedAudioBytes > 0 || this.timer !== null);
  }

  hasPlaybackAudio(tailMs: number): boolean {
    return this.hasPendingAudio() || Date.now() < this.carrierAudioEndsAt + tailMs;
  }

  close(): void {
    this.closed = true;
    this.resetPlaybackState();
  }

  private extendPlaybackSegment(
    itemId: string | undefined,
    durationMs: number,
  ): RealtimePlaybackSegment | null {
    let segment = this.playbackSegments.at(-1);
    if (!segment || segment.itemId !== itemId) {
      if (this.playbackSegments.length >= MAX_PLAYBACK_SEGMENTS) {
        return null;
      }
      segment = { itemId, totalMs: 0, sentMs: 0 };
      this.playbackSegments.push(segment);
    }
    segment.totalMs += durationMs;
    return segment;
  }

  private resetPlaybackState(): void {
    this.carrierAudioEndsAt = Math.min(this.carrierAudioEndsAt, Date.now());
    this.clearTimer();
    this.resetQueue();
    this.playbackSegments = [];
    this.queuedAudioBytes = 0;
    this.sentAudioMs = 0;
    this.retiredAudioMs = 0;
    this.confirmedPlayedMs = 0;
    this.lastPlaybackMarkMs = 0;
    this.markBoundaries = [];
    this.retiredItemOffsets.clear();
    this.streamClockMs = null;
    this.params.onPlaybackReset?.();
  }

  private clearTimer(): void {
    if (!this.timer) {
      return;
    }
    clearTimeout(this.timer);
    this.timer = null;
  }

  private ensurePump(): void {
    if (!this.timer) {
      this.pump();
    }
  }

  private failBackpressure(): void {
    this.close();
    this.params.onBackpressure?.();
  }

  /** Take one queued item without shifting the remaining paced-audio backlog. */
  private takeNextItem(): RealtimeAudioQueueItem | undefined {
    const item = this.queue[this.queueHead];
    this.queueHead += 1;
    if (this.queueHead >= this.queue.length) {
      this.resetQueue();
    } else if (
      this.queueHead > QUEUE_COMPACT_HEAD_THRESHOLD &&
      this.queueHead * 2 > this.queue.length
    ) {
      this.queue.splice(0, this.queueHead);
      this.queueHead = 0;
    }
    return item;
  }

  private resetQueue(): void {
    this.queue.length = 0;
    this.queueHead = 0;
  }

  /** Fill the provider playout cushion, then wake at the next timeline boundary. */
  private pump(): void {
    this.timer = null;
    if (this.closed) {
      return;
    }
    const now = performance.now();
    this.streamClockMs ??= now;

    while (this.queueHead < this.queue.length && this.streamClockMs < now + LEAD_MS) {
      const item = this.takeNextItem();
      if (!item) {
        break;
      }

      const sent = item.type === "audio" ? this.sendAudioItem(item) : this.sendMarkItem(item.name);
      if (item.type === "mark") {
        item.onSent?.(sent);
      }
      if (!sent) {
        this.resetQueue();
        this.queuedAudioBytes = 0;
        this.streamClockMs = null;
        return;
      }
    }

    if (this.queueHead === this.queue.length) {
      this.streamClockMs = null;
      return;
    }
    const delayMs = Math.max(1, this.streamClockMs - LEAD_MS - performance.now());
    this.timer = setTimeout(() => this.pump(), delayMs);
  }

  private sendAudioItem(item: Extract<RealtimeAudioQueueItem, { type: "audio" }>): boolean {
    this.queuedAudioBytes = Math.max(0, this.queuedAudioBytes - item.chunk.length);
    const sent = this.params.send(
      this.params.serializer.serializeMedia(item.chunk.toString("base64")),
    );
    if (sent) {
      // A drained local queue can still leave audio buffered at the carrier.
      this.carrierAudioEndsAt = Math.max(Date.now(), this.carrierAudioEndsAt) + item.durationMs;
      this.params.onAudioSent?.(item.chunk);
      item.segment.sentMs += item.durationMs;
      this.sentAudioMs += item.durationMs;
      item.segment.lastSentEndMs = this.sentAudioMs;
    }
    this.streamClockMs = (this.streamClockMs ?? performance.now()) + item.durationMs;
    if (
      !sent ||
      item.segment.itemId === undefined ||
      this.sentAudioMs - this.lastPlaybackMarkMs < LEAD_MS
    ) {
      return sent;
    }
    // Confirm playout during long provider chunks, before their final provider mark.
    this.lastPlaybackMarkMs = this.sentAudioMs;
    this.playbackMarkSequence += 1;
    return this.sendMarkItem(`${this.playbackMarkPrefix}-${this.playbackMarkSequence}`);
  }

  /** Send a queued mark frame and bind it to the playback prefix before it. */
  private sendMarkItem(name: string): boolean {
    const sent = this.params.send(this.params.serializer.serializeMark(name));
    if (sent) {
      this.markBoundaries.push({
        name,
        sentMs: this.sentAudioMs,
      });
      if (this.markBoundaries.length > MAX_PENDING_MARK_BOUNDARIES) {
        this.markBoundaries.shift();
      }
    }
    return sent;
  }
}
