// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bytesToBase64 } from "../../../lib/bytes-base64.ts";
import { useMockCleanup } from "../../../test-helpers/mock-cleanup.ts";
import { RealtimeTalkMediaStreamMeter, RealtimeTalkPcmOutputQueue } from "./audio.ts";
import {
  createPcmAudioContext,
  mockAudioNode,
  type MockAudioBufferSource,
} from "./input.test-support.ts";

function stubAudioContext(context: object) {
  vi.stubGlobal(
    "AudioContext",
    vi.fn(function () {
      return context;
    }),
  );
}

function outputContext() {
  const sources: MockAudioBufferSource[] = [];
  const Context = createPcmAudioContext([], [], sources);
  return Object.assign(new Context(), { currentTime: 0, sources });
}

function emitEnded(source: MockAudioBufferSource) {
  const listener = source.addEventListener.mock.calls.find(([type]) => type === "ended")?.[1];
  if (typeof listener !== "function") {
    throw new Error("Missing playback ended listener");
  }
  listener();
}

function meterContext(level = 0.2) {
  const source = mockAudioNode();
  const sample = vi.fn((samples: Float32Array) => samples.fill(level));
  const analyser = {
    fftSize: 0,
    smoothingTimeConstant: 0,
    disconnect: vi.fn(),
    getFloatTimeDomainData: sample,
  };
  const context = {
    suspend: vi.fn(async () => {}),
    resume: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    createMediaStreamSource: vi.fn(() => source),
    createAnalyser: () => analyser,
  };
  stubAudioContext(context);
  return { source, analyser, sample, context };
}

function silentPcmBase64(sampleCount: number): string {
  return bytesToBase64(new Uint8Array(sampleCount * 2));
}

describe("RealtimeTalkMediaStreamMeter", () => {
  useMockCleanup({ realTimers: true, unstubGlobals: true });

  it("samples a WebRTC input stream and resets its level when stopped", () => {
    vi.useFakeTimers();
    const { context, source, analyser, sample } = meterContext();
    sample
      .mockImplementationOnce((samples) => samples.fill(0.2))
      .mockImplementation((samples) => samples.fill(0));
    const onLevel = vi.fn();
    const meter = new RealtimeTalkMediaStreamMeter(onLevel);

    meter.start({} as MediaStream);
    vi.advanceTimersByTime(3_000);

    expect(onLevel.mock.calls.some(([level]) => level > 0)).toBe(true);
    expect(onLevel).toHaveBeenLastCalledWith(0);
    meter.stop();

    expect(analyser.fftSize).toBe(512);
    expect(onLevel).toHaveBeenLastCalledWith(0);
    expect(source.disconnect).toHaveBeenCalledOnce();
    expect(analyser.disconnect).toHaveBeenCalledOnce();
    expect(context.close).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "pauses hidden metering, suspending only its own context (shared: %s)",
    (shared) => {
      vi.useFakeTimers();
      const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
      const { context, sample, source, analyser } = meterContext();
      const onLevel = vi.fn();
      const meter = new RealtimeTalkMediaStreamMeter(onLevel);
      meter.start({} as MediaStream, shared ? new AudioContext() : undefined);
      expect(sample).toHaveBeenCalledOnce();

      hidden.mockReturnValue(true);
      document.dispatchEvent(new Event("visibilitychange"));
      vi.advanceTimersByTime(3_000);
      expect(sample).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      expect(source.disconnect).not.toHaveBeenCalled();
      expect(analyser.disconnect).not.toHaveBeenCalled();
      expect(context.suspend).toHaveBeenCalledTimes(shared ? 0 : 1);

      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event("visibilitychange"));
      expect(sample).toHaveBeenCalledTimes(2);
      expect(context.resume).toHaveBeenCalledTimes(shared ? 0 : 1);
      vi.advanceTimersByTime(100);
      expect(sample).toHaveBeenCalledTimes(3);

      meter.stop();
      document.dispatchEvent(new Event("visibilitychange"));
      vi.advanceTimersByTime(100);
      expect(sample).toHaveBeenCalledTimes(3);
      expect(onLevel).toHaveBeenLastCalledWith(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(context.close).toHaveBeenCalledTimes(shared ? 0 : 1);
      hidden.mockReturnValue(true);
      meter.start({} as MediaStream, shared ? new AudioContext() : undefined);
      vi.advanceTimersByTime(1_000);
      expect(sample).toHaveBeenCalledTimes(3);
      expect(context.suspend).toHaveBeenCalledTimes(shared ? 0 : 2);
      expect(vi.getTimerCount()).toBe(0);
      meter.stop();
    },
  );

  it("reclaims its interval when the initial level callback stops it", () => {
    vi.useFakeTimers();
    const { context, source, analyser } = meterContext(0.25);
    const onLevel = vi.fn((level: number) => {
      if (level > 0) {
        meter.stop();
      }
    });
    const meter = new RealtimeTalkMediaStreamMeter(onLevel);

    meter.start({} as MediaStream);
    meter.stop();
    meter.stop();
    vi.advanceTimersByTime(1_000);

    expect(vi.getTimerCount()).toBe(0);
    expect(source.disconnect).toHaveBeenCalledOnce();
    expect(analyser.disconnect).toHaveBeenCalledOnce();
    expect(context.close).toHaveBeenCalledOnce();
  });

  it("closes an owned AudioContext when analyser setup fails", () => {
    const { context } = meterContext();
    context.createMediaStreamSource.mockImplementation(() => {
      throw new Error("source unavailable");
    });
    const onLevel = vi.fn();

    new RealtimeTalkMediaStreamMeter(onLevel).start({} as MediaStream);

    expect(context.close).toHaveBeenCalledOnce();
    expect(onLevel).toHaveBeenLastCalledWith(0);
  });
});

describe("RealtimeTalkPcmOutputQueue", () => {
  let context: ReturnType<typeof outputContext>;
  let queue: RealtimeTalkPcmOutputQueue;
  beforeEach(() => {
    context = outputContext();
    queue = openQueue(100);
  });
  afterEach(() => vi.unstubAllGlobals());

  function openQueue(sampleRateHz: number) {
    stubAudioContext(context);
    const output = new RealtimeTalkPcmOutputQueue();
    output.open(sampleRateHz);
    return output;
  }

  it("preserves ordered playback while the AudioContext advances normally", () => {
    context.currentTime = 1;

    expect(queue.play(silentPcmBase64(100))).toBe("queued");
    context.currentTime = 1.5;
    expect(queue.play(silentPcmBase64(50))).toBe("queued");

    expect(context.sources.map((source) => source.start.mock.calls[0]?.[0])).toEqual([1, 2]);
    expect(queue).toMatchObject({ playbackDelayMs: 1000, isPlaying: true });
  });

  it("compacts excess silence at the actual playhead without cutting quiet words or moving earlier marks", () => {
    queue = openQueue(1000);
    const voiced = new Int16Array(200).fill(1);
    const mixed = new Int16Array(2400);
    mixed.set(voiced);
    mixed.set(voiced, 2200);
    expect(queue.play(bytesToBase64(new Uint8Array(mixed.buffer)), 250)).toBe("queued");
    const mark = queue.playbackBoundary;
    expect(mark).toBeCloseTo(0.45);
    const buffer = context.sources[0]?.buffer as AudioBuffer;
    const played = buffer.getChannelData(0);
    expect(played.filter((value) => value !== 0)).toEqual(new Float32Array(400).fill(1 / 32768));
    expect(queue.play(silentPcmBase64(2400), 250)).toBe("ignored");
    expect(queue.playbackBoundary).toBe(mark);
    context.currentTime = 0.35;
    expect(queue.play(silentPcmBase64(2400), 250)).toBe("queued");
    expect(queue.playbackDelayMs).toBeLessThanOrEqual(251);
    expect(queue.remainingDelayMs(mark)).toBeLessThanOrEqual(101);
  });

  it("retains a contiguous voiced lead and catches up during subsequent silence", () => {
    queue = openQueue(1000);
    const voiced = new Int16Array(2400).fill(100);
    expect(queue.play(bytesToBase64(new Uint8Array(voiced.buffer)), 250)).toBe("queued");
    expect(queue.playbackBoundary).toBeCloseTo(2.4);
    expect(queue.play(silentPcmBase64(2400), 250)).toBe("ignored");
    context.currentTime = 2.3;
    expect(queue.play(silentPcmBase64(2400), 250)).toBe("queued");
    expect(queue.playbackDelayMs).toBeLessThanOrEqual(251);
  });

  it("queues a thirty-second generated reply without cancelling its tail", () => {
    queue = openQueue(24_000);
    const frame = silentPcmBase64(480);
    for (let index = 0; index < 1_500; index += 1) {
      expect(queue.play(frame)).toBe("queued");
    }
    expect(queue.playbackDelayMs).toBeCloseTo(30_000, -1);
    expect(context.sources).toHaveLength(1_500);
  });

  it("bounds a frozen AudioContext by queued seconds before allocating another source", () => {
    expect(queue.play(silentPcmBase64(5_600))).toBe("queued");
    expect(queue.play(silentPcmBase64(500))).toBe("overflow");

    expect(context.sources).toHaveLength(1);
    expect(queue.playbackDelayMs).toBe(56_000);
  });

  it.each([
    ["oversized", "!".repeat(30_000), "overflow"],
    ["malformed", "!!!", "ignored"],
  ])("rejects %s frames before allocating a source", (_kind, frame, result) => {
    expect(queue.play(frame)).toBe(result);
    expect(context.sources).toHaveLength(0);
  });

  it("hard-caps source ownership across ten thousand suspended-context chunks", () => {
    queue = openQueue(48_000);
    const results = { queued: 0, overflow: 0, ignored: 0 };
    const frame = silentPcmBase64(1);
    for (let index = 0; index < 10_000; index += 1) {
      results[queue.play(frame)] += 1;
    }
    expect(results).toEqual({ queued: 4_096, overflow: 5_904, ignored: 0 });
    expect(context.sources).toHaveLength(4_096);
  });

  it("releases source ownership on ended", () => {
    queue = openQueue(48_000);
    const chunk = silentPcmBase64(1);

    for (let index = 0; index < 4_096; index += 1) {
      expect(queue.play(chunk)).toBe("queued");
    }
    expect(queue.play(chunk)).toBe("overflow");

    emitEnded(context.sources[0]!);

    expect(queue.play(chunk)).toBe("queued");
    expect(context.sources).toHaveLength(4_097);
  });

  it("stops idempotently and isolates late ended events from replacement playback", () => {
    const chunk = silentPcmBase64(100);

    expect(queue.play(chunk)).toBe("queued");
    const oldSource = context.sources[0];
    context.currentTime = 0.25;
    queue.stop();
    queue.stop();

    expect(oldSource?.stop).toHaveBeenCalledOnce();
    expect(queue).toMatchObject({ isPlaying: false, playbackDelayMs: 0 });

    expect(queue.play(chunk)).toBe("queued");
    const replacementSource = context.sources[1];
    emitEnded(oldSource!);

    expect(queue).toMatchObject({ isPlaying: true, playbackDelayMs: 1000 });
    expect(replacementSource?.stop).not.toHaveBeenCalled();
  });
});
