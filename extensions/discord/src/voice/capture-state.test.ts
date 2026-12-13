// Discord tests cover capture state plugin behavior.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearVoiceCaptureFinalizeTimer,
  finishVoiceCapture,
  scheduleVoiceCaptureFinalize,
  stopVoiceCaptureState,
  type VoiceCaptureEntry,
  type VoiceCaptureState,
} from "./capture-state.js";

describe("voice capture state", () => {
  afterEach(() => vi.useRealTimers());

  function setup() {
    const state: VoiceCaptureState = new Map();
    function schedule(destroy: () => void, userId = "u1") {
      const capture: VoiceCaptureEntry = { stream: { destroy } as never };
      state.set(userId, capture);
      scheduleVoiceCaptureFinalize({ state, userId, delayMs: 1_200 });
      return capture;
    }
    return { state, schedule };
  }

  it("keeps a replacement's finalize timer when an old decode finishes", async () => {
    vi.useFakeTimers();
    const { state, schedule } = setup();
    const first: VoiceCaptureEntry = { stream: { destroy: vi.fn() } as never };
    state.set("u1", first);
    finishVoiceCapture(state, "u1", first);
    const destroy = vi.fn();
    schedule(destroy);

    expect(finishVoiceCapture(state, "u1", first)).toBe(false);
    await vi.advanceTimersByTimeAsync(1_200);
    expect(destroy).toHaveBeenCalledOnce();
    expect(state.size).toBe(0);
  });

  it("clears active speaker state before destroying a finalized capture", async () => {
    vi.useFakeTimers();
    const { state, schedule } = setup();
    const destroy = vi.fn(() => {
      expect(state.has("u1")).toBe(false);
    });
    schedule(destroy);
    await vi.advanceTimersByTimeAsync(1_200);

    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("lets a pending finalize be canceled for the same capture", () => {
    const capture = setup().schedule(vi.fn());
    expect(clearVoiceCaptureFinalizeTimer(capture)).toBe(true);
    expect(clearVoiceCaptureFinalizeTimer(capture)).toBe(false);
  });

  it("retires every capture and cancels timers before terminal stream teardown", async () => {
    vi.useFakeTimers();
    const { state, schedule } = setup();
    const destroy = vi.fn(() => expect(state.size).toBe(0));
    for (const userId of ["u1", "u2"]) {
      schedule(destroy, userId);
    }

    stopVoiceCaptureState(state);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1_200);
    expect(destroy).toHaveBeenCalledTimes(2);
  });
});
