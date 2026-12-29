import { afterEach, expect, it, vi } from "vitest";
import * as handoff from "../auto-reply/reply/session-event-handoff.js";
import { addSession } from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { armExecStallNotice } from "./bash-tools.exec-notify.js";

afterEach(() => {
  resetProcessRegistryForTests();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each([
  [undefined, 900_000, true],
  [10_000, 10_000, true],
  [1_200_000, 1_200_000, true],
  [10_000, 10_000, false],
] as const)(
  "notifies once after the last output for quiet setting %s (expected %d ms, background %s)",
  (configured, quietMs, backgrounded) => {
    vi.useFakeTimers();
    vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "agents.exec-stall-quiet": configured }));
    const notice = vi.spyOn(handoff, "enqueueSessionEventForHost").mockReturnValue({
      id: "stall",
      cancel: () => true,
      accepted: Promise.resolve({ ok: true }),
      settled: Promise.resolve({ status: "completed", executionStarted: true, delivered: true }),
    });
    const session = createProcessSessionFixture({ id: "quiet-command", backgrounded });
    session.sessionKey = "agent:main:main";
    addSession(session);
    armExecStallNotice(session, false);
    vi.advanceTimersByTime(5_000);
    session.processActivity = { resultSettled: false, lastOutputAtMs: Date.now() };
    vi.advanceTimersByTime(quietMs - 1);
    expect(notice).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(notice).toHaveBeenCalledTimes(backgrounded ? 1 : 0);
    vi.advanceTimersByTime(quietMs);
    expect(notice).toHaveBeenCalledTimes(backgrounded ? 1 : 0);
  },
);
