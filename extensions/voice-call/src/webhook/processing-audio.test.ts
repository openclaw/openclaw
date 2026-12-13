import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createProcessingAudioController,
  PROCESSING_AUDIO_FRAME_BYTES,
  PROCESSING_AUDIO_FRAME_MS,
  type ProcessingAudioController,
} from "./processing-audio.js";

describe("createProcessingAudioController", () => {
  let sendFrame: ReturnType<typeof vi.fn>;
  let clear: ReturnType<typeof vi.fn>;
  let controller: ProcessingAudioController;

  beforeEach(() => {
    vi.useFakeTimers();
    sendFrame = vi.fn();
    clear = vi.fn();
    controller = createProcessingAudioController({
      sendFrame,
      clear,
      // Four 20 ms frames; the loop seam is the interesting case.
      loop: Buffer.alloc(PROCESSING_AUDIO_FRAME_BYTES * 4, 0x55),
    });
  });

  afterEach(() => {
    controller.stop();
    vi.useRealTimers();
  });

  it("sends the first frame immediately on start", () => {
    controller.start();

    expect(sendFrame).toHaveBeenCalledTimes(1);
    const first = sendFrame.mock.calls[0]?.[0] as Buffer;
    expect(first).toHaveLength(PROCESSING_AUDIO_FRAME_BYTES);
    expect(controller.isActive()).toBe(true);
  });

  it("loops back to the start after the loop plays out", () => {
    controller.start();
    vi.advanceTimersByTime(PROCESSING_AUDIO_FRAME_MS * 4);

    // One immediate frame plus four timed frames; the fifth is the seam.
    expect(sendFrame).toHaveBeenCalledTimes(5);
    expect(sendFrame.mock.calls[4]?.[0]).toEqual(sendFrame.mock.calls[0]?.[0]);
  });

  it("start is idempotent while active", () => {
    controller.start();
    controller.start();

    expect(sendFrame).toHaveBeenCalledTimes(1);
  });

  it("stop clears queued audio and halts the loop", () => {
    controller.start();
    controller.stop();

    expect(clear).toHaveBeenCalledTimes(1);
    expect(controller.isActive()).toBe(false);
    vi.advanceTimersByTime(PROCESSING_AUDIO_FRAME_MS * 10);
    expect(sendFrame).toHaveBeenCalledTimes(1);
  });
});
