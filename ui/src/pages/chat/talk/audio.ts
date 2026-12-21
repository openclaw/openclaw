import { base64ToBytes } from "../../../lib/bytes-base64.ts";
import { listen } from "../../../lib/reactive/listener.ts";

export function floatToPcm16(samples: Float32Array): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return bytes;
}

export function floatToG711Ulaw(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    const pcm16 = Math.round(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff);
    let sign = 0;
    let magnitude = pcm16;
    if (magnitude < 0) {
      sign = 0x80;
      magnitude = -magnitude;
    }
    magnitude = Math.min(magnitude, 32635) + 0x84;

    let exponent = 7;
    let mask = 0x4000;
    while ((magnitude & mask) === 0 && exponent > 0) {
      exponent -= 1;
      mask >>= 1;
    }
    const mantissa = (magnitude >> (exponent + 3)) & 0x0f;
    bytes[i] = ~(sign | (exponent << 4) | mantissa) & 0xff;
  }
  return bytes;
}

export function measureRealtimeTalkAudioFrame(samples: Float32Array) {
  let peak = 0;
  let sumSquares = 0;
  for (const rawSample of samples) {
    const sample = Number.isFinite(rawSample) ? rawSample : 0;
    const absolute = Math.abs(sample);
    peak = Math.max(peak, absolute);
    sumSquares += sample * sample;
  }
  return {
    peak,
    rms: samples.length > 0 ? Math.sqrt(sumSquares / samples.length) : 0,
  };
}

export class RealtimeTalkPcmInputPump {
  private source: MediaStreamAudioSourceNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private sink: GainNode | null = null;

  start(
    media: MediaStream,
    context: AudioContext,
    onSamples: (samples: Float32Array) => void,
    bufferSize = 4096,
  ): void {
    this.stop();
    this.source = context.createMediaStreamSource(media);
    this.processor = context.createScriptProcessor(bufferSize, 1, 1);
    this.sink = context.createGain();
    this.sink.gain.value = 0;
    this.processor.onaudioprocess = (event) => onSamples(event.inputBuffer.getChannelData(0));
    this.source.connect(this.processor);
    this.processor.connect(this.sink);
    this.sink.connect(context.destination);
  }

  stop(): void {
    if (this.processor) {
      this.processor.onaudioprocess = null;
      this.processor.disconnect();
      this.processor = null;
    }
    this.sink?.disconnect();
    this.sink = null;
    this.source?.disconnect();
    this.source = null;
  }
}

export class RealtimeTalkMediaStreamMeter {
  private context: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private analyser: AnalyserNode | null = null;
  private timer: ReturnType<typeof globalThis.setInterval> | null = null;
  private releaseVisibility: (() => void) | undefined;
  private ownsContext = false;
  private level = 0;
  private noiseFloor = 0.01;
  private readonly samples = new Float32Array(512);
  private lastLevel = -1;

  constructor(private readonly onLevel: (level: number) => void) {}

  start(media: MediaStream, sharedContext?: AudioContext): void {
    this.stop(false);
    try {
      const context = sharedContext ?? new AudioContext();
      this.context = context;
      this.ownsContext = !sharedContext;
      const source = context.createMediaStreamSource(media);
      this.source = source;
      const analyser = context.createAnalyser();
      this.analyser = analyser;
      analyser.fftSize = this.samples.length;
      analyser.smoothingTimeConstant = 0;
      source.connect(analyser);
      this.releaseVisibility = listen(document, "visibilitychange", () => {
        const meterContext = this.context;
        if (this.ownsContext && meterContext) {
          void (document.hidden ? meterContext.suspend() : meterContext.resume()).catch(() => {});
        }
        this.updateSampling();
      });
      if (document.hidden && this.ownsContext) {
        void context.suspend().catch(() => {});
      }
      this.updateSampling();
    } catch {
      this.stop();
    }
  }

  stop(notify = true): void {
    this.releaseVisibility?.();
    this.releaseVisibility = undefined;
    if (this.timer !== null) {
      globalThis.clearInterval(this.timer);
      this.timer = null;
    }
    this.source?.disconnect();
    this.source = null;
    this.analyser?.disconnect();
    this.analyser = null;
    if (this.ownsContext) {
      void this.context?.close();
    }
    this.context = null;
    this.ownsContext = false;
    this.level = 0;
    this.noiseFloor = 0.01;
    this.lastLevel = -1;
    if (notify) {
      this.onLevel(0);
    }
  }

  private updateSampling(): void {
    if (this.timer !== null) {
      globalThis.clearInterval(this.timer);
      this.timer = null;
    }
    if (!this.analyser || document.hidden) {
      return;
    }
    this.timer = globalThis.setInterval(() => this.publishCurrentLevel(), 100);
    this.publishCurrentLevel();
  }

  private publishCurrentLevel(): void {
    if (!this.analyser) {
      return;
    }
    this.analyser.getFloatTimeDomainData(this.samples);
    const frame = measureRealtimeTalkAudioFrame(this.samples);
    const signal = 0.65 * frame.rms + 0.35 * frame.peak;
    if (signal <= Math.max(0.02, this.noiseFloor * 2)) {
      this.noiseFloor = 0.95 * this.noiseFloor + 0.05 * signal;
    }
    const gatedSignal = Math.max(0, signal - this.noiseFloor * 1.5);
    const target = Math.min(1, Math.sqrt(gatedSignal / 0.18));
    const smoothing = target > this.level ? 0.65 : 0.18;
    this.level = smoothing * target + (1 - smoothing) * this.level;
    if (this.level < 0.01) {
      this.level = 0;
    }
    const level = Math.round(this.level * 100) / 100;
    if (level === this.lastLevel) {
      return;
    }
    this.lastLevel = level;
    this.onLevel(level);
  }
}

function estimateBase64DecodedByteLength(value: string): number {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((value.length * 3) / 4) - padding);
}

const REALTIME_TALK_PCM_OUTPUT_MAX_QUEUED_SECONDS = 60;
const REALTIME_TALK_PCM_OUTPUT_MAX_SOURCES = 4_096;

type RealtimeTalkPcmOutputQueuePlayResult = "queued" | "ignored" | "overflow";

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

  get playbackBoundary(): number {
    return this.playhead;
  }

  get playbackDelayMs(): number {
    return this.remainingDelayMs(this.playhead);
  }

  remainingDelayMs(boundary: number): number {
    return this.context
      ? Math.max(
          0,
          Math.ceil((Math.min(this.playhead, boundary) - this.context.currentTime) * 1000),
        )
      : 0;
  }

  play(base64: string, outputAudioTargetMs?: number): RealtimeTalkPcmOutputQueuePlayResult {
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
      sampleCount / outputSampleRateHz >
        (outputAudioTargetMs === undefined
          ? remainingSeconds
          : REALTIME_TALK_PCM_OUTPUT_MAX_QUEUED_SECONDS)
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
      return "ignored";
    }
    if (
      outputAudioTargetMs !== undefined &&
      (queuedSeconds + samples.length / outputSampleRateHz) * 1000 > outputAudioTargetMs
    ) {
      // Shorten only whole silent frames. A voiced burst can exceed the target until
      // playback catches up. Clipping it would drop words or cut off an interruption.
      const frameSamples = Math.max(1, Math.round(outputSampleRateHz / 100));
      const budget = Math.floor((outputAudioTargetMs / 1000 - queuedSeconds) * outputSampleRateHz);
      let kept = 0;
      for (let i = 0; i < samples.length; i += frameSamples) {
        const end = Math.min(i + frameSamples, samples.length);
        if (kept + end - i > budget && samples.subarray(i, end).every((value) => value === 0)) {
          continue;
        }
        if (kept !== i) {
          samples.copyWithin(kept, i, end);
        }
        kept += end - i;
      }
      samples = samples.subarray(0, kept);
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
