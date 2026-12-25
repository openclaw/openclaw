import { randomUUID } from "node:crypto";
import type { StreamFrameAdapter } from "./stream-frame-adapter.js";

const TELEPHONY_SAMPLE_RATE = 8_000;
const TELEPHONY_CHUNK_BYTES = 160;
const LEAD_MS = 160;
const DEFAULT_MAX_QUEUED_AUDIO_BYTES = TELEPHONY_SAMPLE_RATE * 120;
const QUEUE_COMPACT_HEAD_THRESHOLD = 256;
const MAX_PLAYBACK_SEGMENTS = 128;
const MAX_PENDING_MARK_BOUNDARIES = 64;

type RealtimePlaybackMark = string | (() => string | undefined);

type RealtimeAudioQueueItem =
  | {
      chunk: Buffer;
      durationMs: number;
      segment: RealtimePlaybackSegment;
      type: "audio";
    }
  | {
      name: RealtimePlaybackMark;
      onSent?: (sent: boolean) => void;
      type: "mark";
    };

type RealtimePlaybackSegment = {
  itemId?: string;
  totalMs: number;
  sentMs: number;
  lastSentEndMs?: number;
};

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
  private carrierAudioEndsAt = Number.NEGATIVE_INFINITY;
  private retiredAudioMs = 0;
  private confirmedPlayedMs = 0;
  private readonly playbackMarkPrefix = `openclaw-playout-${randomUUID()}`;
  private playbackMarkSequence = 0;
  private lastPlaybackMarkMs = 0;
  private markBoundaries: RealtimeMarkBoundary[] = [];
  private retiredItemOffsets = new Map<string, number>();

  constructor(
    private readonly params: {
      getOutputAudioTargetMs?: () => number | undefined;
      onBackpressure?: () => void;
      onPlaybackReset?: () => void;
      onAudioSent?: (audio: Buffer) => void;
      send: (message: string) => boolean;
      serializer: Pick<StreamFrameAdapter, "serializeMedia" | "serializeClear" | "serializeMark">;
    },
  ) {}

  sendAudio(muLaw: Buffer, metadata?: { itemId?: string }): void {
    if (this.closed || muLaw.length === 0) {
      return;
    }
    const targetMs = this.params.getOutputAudioTargetMs?.();
    const carrierLeadMs =
      targetMs === undefined ? 0 : Math.max(0, (this.streamClockMs ?? 0) - performance.now());
    for (let offset = 0; offset < muLaw.length; offset += TELEPHONY_CHUNK_BYTES) {
      const frame = muLaw.subarray(offset, offset + TELEPHONY_CHUNK_BYTES);
      const durationMs = frame.length / 8;
      // Both mu-law zero encodings are digital silence. Leave quiet speech and its
      // carrier marks intact even when a burst exceeds the provider's target.
      if (
        targetMs !== undefined &&
        carrierLeadMs + this.queuedAudioBytes / 8 + durationMs > targetMs &&
        frame.every((value) => value === 0xff || value === 0x7f)
      ) {
        continue;
      }
      const chunk = Buffer.from(frame);
      if (this.queuedAudioBytes + chunk.length > DEFAULT_MAX_QUEUED_AUDIO_BYTES) {
        this.failBackpressure();
        return;
      }
      const segment = this.extendPlaybackSegment(metadata?.itemId, durationMs);
      if (!segment) {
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

  getEstimatedCarrierBufferedMs(): number {
    return Math.max(0, this.carrierAudioEndsAt - performance.now());
  }

  sendMark(name: RealtimePlaybackMark, onSent?: (sent: boolean) => void): void {
    if (this.closed || !name) {
      onSent?.(false);
      return;
    }
    this.queue.push({ type: "mark", name, onSent });
    this.ensurePump();
  }

  acknowledgeMark(name?: string): void {
    if (this.closed || !name) {
      return;
    }
    const boundaryIndex = this.markBoundaries.findIndex((boundary) => boundary.name === name);
    if (boundaryIndex < 0) {
      return;
    }
    const boundary = this.markBoundaries[boundaryIndex];
    this.markBoundaries.splice(0, boundaryIndex + 1);
    if (!boundary) {
      return;
    }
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

  clearAudio(): number {
    if (this.closed) {
      return 0;
    }
    const clearedAudioBytes = this.queuedAudioBytes;
    this.resetPlaybackState();
    this.params.send(this.params.serializer.serializeClear());
    return clearedAudioBytes;
  }

  hasPendingAudio(matches?: (chunk: Buffer) => boolean): boolean {
    if (matches) {
      return this.queue.some(
        (item, index) => index >= this.queueHead && item.type === "audio" && matches(item.chunk),
      );
    }
    return !this.closed && (this.queuedAudioBytes > 0 || this.timer !== null);
  }

  hasPlaybackAudio(tailMs: number): boolean {
    return this.hasPendingAudio() || performance.now() < this.carrierAudioEndsAt + tailMs;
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
    this.carrierAudioEndsAt = Math.min(this.carrierAudioEndsAt, performance.now());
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

  private pump(): void {
    this.timer = null;
    if (this.closed) {
      return;
    }
    const now = performance.now();
    const continuous = this.params.getOutputAudioTargetMs?.() !== undefined;
    if (continuous) {
      // The carrier may still be playing after the local queue empties. Restarting
      // every small packet at "now" sends the entire burst ahead of the caller.
      this.streamClockMs = Math.max(this.streamClockMs ?? now, now);
    } else {
      this.streamClockMs ??= now;
    }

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
      if (!continuous) {
        this.streamClockMs = null;
      }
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
      this.carrierAudioEndsAt =
        Math.max(performance.now(), this.carrierAudioEndsAt) + item.durationMs;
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
    this.lastPlaybackMarkMs = this.sentAudioMs;
    this.playbackMarkSequence += 1;
    return this.sendMarkItem(`${this.playbackMarkPrefix}-${this.playbackMarkSequence}`);
  }

  private sendMarkItem(mark: RealtimePlaybackMark): boolean {
    const name = typeof mark === "string" ? mark : mark();
    if (!name) {
      return true;
    }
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
