import { afterEach, describe, expect, it, vi } from "vitest";
import { TelegramPollingLivenessTracker } from "./polling-liveness.js";

const POLL_STALL_THRESHOLD_MS = 90_000;

afterEach(() => vi.restoreAllMocks());

describe("TelegramPollingLivenessTracker", () => {
  it("does not treat a wall-clock correction as an active getUpdates stall", () => {
    const wallClock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    let monotonicNow = 0;
    const tracker = new TelegramPollingLivenessTracker({
      monotonicNow: () => monotonicNow,
    });

    tracker.noteGetUpdatesStarted({ offset: 7 }, Date.now());

    wallClock.mockReturnValue(155_000);
    monotonicNow += 30_000;

    expect(tracker.detectStall({ thresholdMs: POLL_STALL_THRESHOLD_MS })).toBeNull();

    monotonicNow += POLL_STALL_THRESHOLD_MS - 30_000 + 1;
    const stall = tracker.detectStall({
      thresholdMs: POLL_STALL_THRESHOLD_MS,
    });

    expect(stall?.message).toContain("active getUpdates stuck");
  });

  it("rebases liveness after the watchdog itself was paused", () => {
    let now = 1_000;
    const tracker = new TelegramPollingLivenessTracker({
      monotonicNow: () => now,
    });
    tracker.noteGetUpdatesStarted({ offset: 7 }, now);

    now += 10 * 60 * 60 * 1_000;
    expect(tracker.detectStall({ thresholdMs: POLL_STALL_THRESHOLD_MS })).toBeNull();

    now += 30_000;
    expect(tracker.detectStall({ thresholdMs: POLL_STALL_THRESHOLD_MS })).toBeNull();
    now += 30_000;
    expect(tracker.detectStall({ thresholdMs: POLL_STALL_THRESHOLD_MS })).toBeNull();
    now += 30_001;
    expect(tracker.detectStall({ thresholdMs: POLL_STALL_THRESHOLD_MS })?.message).toContain(
      "active getUpdates stuck",
    );
  });
  it("starts a fresh stall window after a failed poll completes", () => {
    let now = 0;
    const tracker = new TelegramPollingLivenessTracker({ monotonicNow: () => now });
    tracker.noteGetUpdatesStarted({ offset: 1 }, Date.now());
    now = 80_000;
    tracker.noteGetUpdatesError(new Error("network unavailable"), Date.now());
    tracker.noteGetUpdatesFinished();
    now = 120_000;
    expect(tracker.detectStall({ thresholdMs: POLL_STALL_THRESHOLD_MS })).toBeNull();
    now = 170_001;
    expect(tracker.detectStall({ thresholdMs: POLL_STALL_THRESHOLD_MS })?.message).toContain(
      "Polling stall detected",
    );
  });

  it("does not report a network stall while batch admission keeps completing updates", () => {
    let now = 0;
    const tracker = new TelegramPollingLivenessTracker({ monotonicNow: () => now });
    tracker.noteGetUpdatesStarted({ offset: 100 }, now);
    now = 1_000;
    tracker.noteBatchAdmissionStarted(20, now);

    for (let update = 1; update <= 20; update += 1) {
      now += 10_000;
      tracker.noteAdmissionProgress();
      if (update % 3 === 0) {
        expect(tracker.detectStall({ thresholdMs: POLL_STALL_THRESHOLD_MS })).toBeNull();
      }
    }

    expect(tracker.formatDiagnosticFields()).toContain("inFlight=0 outcome=ok:20 admission=20/20");
  });

  it("reports a batch admission stall when no update completes within the threshold", () => {
    let now = 0;
    const tracker = new TelegramPollingLivenessTracker({ monotonicNow: () => now });
    tracker.noteGetUpdatesStarted({ offset: 100 }, now);
    tracker.noteBatchAdmissionStarted(20, now);
    now = 40_000;
    tracker.noteAdmissionProgress();

    now = 130_000;
    expect(tracker.detectStall({ thresholdMs: POLL_STALL_THRESHOLD_MS })).toBeNull();
    now += 1;
    const stall = tracker.detectStall({ thresholdMs: POLL_STALL_THRESHOLD_MS });

    expect(stall?.message).toContain("batch admission stalled for");
    expect(stall?.message).toContain("(1/20 policies settled)");
    expect(stall?.message).toContain("inFlight=0 outcome=ok:20 admission=1/20");
  });

  it("resumes network stall detection after batch admission finishes", () => {
    let now = 0;
    const tracker = new TelegramPollingLivenessTracker({ monotonicNow: () => now });
    tracker.noteGetUpdatesStarted({ offset: 100 }, now);
    tracker.noteBatchAdmissionStarted(20, now);
    now = 20_000;
    tracker.noteBatchAdmissionFinished();

    now += POLL_STALL_THRESHOLD_MS;
    expect(tracker.detectStall({ thresholdMs: POLL_STALL_THRESHOLD_MS })).toBeNull();
    now += 1;
    expect(tracker.detectStall({ thresholdMs: POLL_STALL_THRESHOLD_MS })?.message).toContain(
      "no completed getUpdates",
    );
  });
});
