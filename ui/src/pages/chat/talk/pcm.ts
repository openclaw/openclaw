import { base64ToBytes } from "../../../lib/bytes-base64.ts";
import { listen } from "../../../lib/reactive/listener.ts";

export function floatToPcm16(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return bytes;
}

function estimateBase64DecodedByteLength(value: string): number {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((value.length * 3) / 4) - padding);
}

const REALTIME_TALK_PCM_OUTPUT_MAX_QUEUED_SECONDS = 60;
const REALTIME_TALK_PCM_OUTPUT_MAX_SOURCES = 4_096;

type RealtimeTalkPcmOutputQueuePlayResult = "queued" | "ignored" | "overflow";

// Owns Web Audio sources and their completion callbacks; stop retires sources before ending them.
export class RealtimeTalkPcmOutputQueue {
  private context: AudioContext | null = null;
  private sampleRateHz = 0;
  private playhead = 0;
  private readonly sources = new Set<AudioBufferSourceNode>();
  private sourceListeners: AbortController | null = null;

  open(sampleRateHz: number): void {
    this.context = new AudioContext({ sampleRate: sampleRateHz });
    this.sampleRateHz = sampleRateHz;
  }

  close(): void {
    this.stop();
    void this.context?.close();
    this.context = null;
  }

  get isPlaying(): boolean {
    return this.sources.size > 0;
  }

  get playbackDelayMs(): number {
    return this.context
      ? Math.max(0, Math.ceil((this.playhead - this.context.currentTime) * 1000))
      : 0;
  }

  play(base64: string): RealtimeTalkPcmOutputQueuePlayResult {
    const outputContext = this.context;
    const outputSampleRateHz = this.sampleRateHz;
    if (!outputContext) {
      return "ignored";
    }
    const startAt = Math.max(outputContext.currentTime, this.playhead);
    const queuedSeconds = Math.max(0, startAt - outputContext.currentTime);
    const remainingSeconds = REALTIME_TALK_PCM_OUTPUT_MAX_QUEUED_SECONDS - queuedSeconds;
    const decodedByteLength = estimateBase64DecodedByteLength(base64);
    const sampleCount = Math.floor(decodedByteLength / 2);
    if (
      this.sources.size >= REALTIME_TALK_PCM_OUTPUT_MAX_SOURCES ||
      remainingSeconds <= 0 ||
      sampleCount / outputSampleRateHz > remainingSeconds
    ) {
      return "overflow";
    }
    let samples: Float32Array;
    try {
      const bytes = base64ToBytes(base64);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      samples = new Float32Array(Math.floor(bytes.byteLength / 2));
      for (let i = 0; i < samples.length; i += 1) {
        samples[i] = view.getInt16(i * 2, true) / 0x8000;
      }
    } catch {
      // Malformed base64 in a relayed frame must not throw back into the
      // realtime event path; drop it like any other ignorable frame.
      return "ignored";
    }
    if (samples.length === 0) {
      return "ignored";
    }
    const duration = samples.length / outputSampleRateHz;
    const nextPlayhead = startAt + duration;
    if (nextPlayhead - outputContext.currentTime > REALTIME_TALK_PCM_OUTPUT_MAX_QUEUED_SECONDS) {
      return "overflow";
    }
    const buffer = outputContext.createBuffer(1, samples.length, outputSampleRateHz);
    buffer.getChannelData(0).set(samples);
    const source = outputContext.createBufferSource();
    this.sources.add(source);
    this.sourceListeners ??= new AbortController();
    listen(source, "ended", () => this.sources.delete(source), {
      once: true,
      signal: this.sourceListeners.signal,
    });
    source.buffer = buffer;
    source.connect(outputContext.destination);
    source.start(startAt);
    this.playhead = nextPlayhead;
    return "queued";
  }

  stop(): void {
    // Release ownership first so synchronous or late `ended` events from stopped
    // sources cannot affect audio queued by a replacement playback turn.
    const sources = [...this.sources];
    this.sourceListeners?.abort();
    this.sourceListeners = null;
    this.sources.clear();
    this.playhead = this.context?.currentTime ?? 0;
    for (const source of sources) {
      try {
        source.stop();
      } catch {}
    }
  }
}
