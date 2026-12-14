import { MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearMaxDurationTimer,
  clearTranscriptWaiter,
  rejectTranscriptWaiter,
  resolveTranscriptWaiter,
  startMaxDurationTimer,
  waitForFinalTranscript,
} from "./timers.js";

function timerContext(maxDurationSeconds = 5, transcriptTimeoutMs = 1_000) {
  return {
    isStopping: () => false,
    trackCallWork: vi.fn(),
    activeCalls: new Map([["call-1", { id: "call-1", state: "active" }]]),
    maxDurationTimers: new Map(),
    endCallOperations: new Map<string, Promise<{ success: boolean; error?: string }>>(),
    transcriptWaiters: new Map(),
    config: { maxDurationSeconds, transcriptTimeoutMs },
  };
}

describe("voice-call manager timers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("delegates max-duration termination and logs typed failure", async () => {
    const ctx = timerContext();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const onTimeout = vi.fn(async () => ({ success: false, error: "carrier unavailable" }));

    startMaxDurationTimer({ ctx: ctx as never, callId: "call-1", onTimeout });

    expect(ctx.maxDurationTimers.has("call-1")).toBe(true);

    await vi.advanceTimersByTimeAsync(5_000);

    expect(ctx.activeCalls.get("call-1")).toEqual({ id: "call-1", state: "active" });
    expect(onTimeout).toHaveBeenCalledExactlyOnceWith("call-1");
    expect(warn).toHaveBeenCalledWith(
      "[voice-call] Failed to end max-duration call call-1: carrier unavailable",
    );
    expect(ctx.maxDurationTimers.has("call-1")).toBe(false);

    startMaxDurationTimer({ ctx: ctx as never, callId: "call-1", onTimeout });
    clearMaxDurationTimer(ctx as never, "call-1");
    expect(ctx.maxDurationTimers.has("call-1")).toBe(false);
  });

  it("ends the call itself when a pending hangup it joined fails", async () => {
    const ctx = timerContext();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const pending = Promise.resolve({ success: false, error: "carrier unavailable" });
    ctx.endCallOperations.set("call-1", pending);
    const onTimeout = vi
      .fn<(callId: string) => Promise<{ success: boolean; error?: string }>>()
      .mockImplementationOnce(() => pending)
      .mockImplementationOnce(async () => ({ success: true }));

    startMaxDurationTimer({ ctx: ctx as never, callId: "call-1", onTimeout });
    await vi.advanceTimersByTimeAsync(5_000);

    expect(onTimeout).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it("does not hang up again when the pending hangup it joined succeeds", async () => {
    const ctx = timerContext();
    const pending = Promise.resolve({ success: true });
    ctx.endCallOperations.set("call-1", pending);
    const onTimeout = vi.fn(() => pending);

    startMaxDurationTimer({ ctx: ctx as never, callId: "call-1", onTimeout });
    await vi.advanceTimersByTimeAsync(5_000);

    expect(onTimeout).toHaveBeenCalledOnce();
  });

  it.each([
    { override: 2, expected: 2 },
    { override: 9, expected: 5 },
  ])("bounds per-call duration $override at the configured cap", async ({ override, expected }) => {
    const ctx = {
      ...timerContext(),
      activeCalls: new Map([
        ["brief-call", { state: "active", metadata: { maxDurationSeconds: override } }],
      ]),
    };
    const onTimeout = vi.fn(async () => ({ success: true }));
    startMaxDurationTimer({ ctx: ctx as never, callId: "brief-call", onTimeout });
    await vi.advanceTimersByTimeAsync(expected * 1000 - 1);
    expect(onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onTimeout).toHaveBeenCalledWith("brief-call");
  });

  it("does not time out terminal calls", async () => {
    const ctx = {
      isStopping: () => false,
      trackCallWork: vi.fn(),
      activeCalls: new Map([["call-1", { id: "call-1", state: "completed" }]]),
      maxDurationTimers: new Map(),
      config: { maxDurationSeconds: 5 },
    };
    const onTimeout = vi.fn(async () => ({ success: true }));

    startMaxDurationTimer({
      ctx: ctx as never,
      callId: "call-1",
      onTimeout,
    });

    await vi.advanceTimersByTimeAsync(5_000);

    expect(onTimeout).not.toHaveBeenCalled();
  });

  it("caps oversized max duration and transcript timers", () => {
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const ctx = timerContext(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);

    try {
      startMaxDurationTimer({
        ctx: ctx as never,
        callId: "call-1",
        onTimeout: vi.fn(async () => ({ success: true })),
      });
      const transcript = waitForFinalTranscript(ctx as never, "call-2");

      expect(
        timeoutSpy.mock.calls.filter(([, delay]) => delay === MAX_TIMER_TIMEOUT_MS),
      ).toHaveLength(2);
      clearMaxDurationTimer(ctx as never, "call-1");
      rejectTranscriptWaiter(ctx as never, "call-2", "done");
      void transcript.catch(() => {});
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("waits for transcripts, resolves matching tokens, rejects mismatches and timeouts", async () => {
    const ctx = timerContext();

    const pending = waitForFinalTranscript(ctx as never, "call-1", "turn-1");
    expect(resolveTranscriptWaiter(ctx as never, "call-1", "ignored", "turn-2")).toBe(false);
    expect(resolveTranscriptWaiter(ctx as never, "call-1", "final transcript", "turn-1")).toBe(
      true,
    );
    await expect(pending).resolves.toBe("final transcript");

    const another = waitForFinalTranscript(ctx as never, "call-2");
    rejectTranscriptWaiter(ctx as never, "call-2", "provider failed");
    await expect(another).rejects.toThrow("provider failed");

    const timedOut = waitForFinalTranscript(ctx as never, "call-3").catch(
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    const timeoutError = await timedOut;
    expect(timeoutError).toBeInstanceOf(Error);
    expect((timeoutError as Error).message).toBe("Timed out waiting for transcript after 1000ms");

    const toClear = waitForFinalTranscript(ctx as never, "call-4");
    clearTranscriptWaiter(ctx as never, "call-4");
    expect(ctx.transcriptWaiters.has("call-4")).toBe(false);
    void toClear.catch(() => {});
  });

  it("rejects duplicate transcript waiters for the same call", async () => {
    const ctx = timerContext();

    const pending = waitForFinalTranscript(ctx as never, "call-1");
    await expect(waitForFinalTranscript(ctx as never, "call-1")).rejects.toThrow(
      "Already waiting for transcript",
    );
    rejectTranscriptWaiter(ctx as never, "call-1", "done");
    await expect(pending).rejects.toThrow("done");
  });
});
