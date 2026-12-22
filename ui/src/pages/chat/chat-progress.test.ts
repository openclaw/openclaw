import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import {
  clearWorkingProgress,
  resetWorkingProgress,
  resolveWorkingProgress,
} from "./chat-progress.ts";
import { formatCompactionSavings } from "./components/chat-compaction-details.tsx";

const SESSION = "agent:main:main";
const progress = (...args: Tail<Parameters<typeof resolveWorkingProgress>>) =>
  resolveWorkingProgress(SESSION, ...args);
type Tail<T extends unknown[]> = T extends [unknown, ...infer Rest] ? Rest : never;
const send = (
  sendRunId: string,
  createdAt: number,
  sendState: ChatQueueItem["sendState"],
  sendError?: string,
) => ({
  id: sendRunId,
  text: "Retained send",
  createdAt,
  sendRunId,
  sendState,
  sendAttempts: 1,
  ...(sendError ? { sendError } : {}),
});

describe("compaction savings", () => {
  it.each([
    [900_000, 24_700, "saved 875.3k tokens (97.3%)"],
    [1_000, 0, "saved 1k tokens (100%)"],
    [10_000, 9_990, "saved 10 tokens (0.1%)"],
    [1_000, undefined, undefined],
    [1_000, -10, undefined],
    [0, 0, undefined],
    [1_000, 1_100, undefined],
    [Number.POSITIVE_INFINITY, 10, undefined],
  ])("reports the reduction from %s to %s tokens", (tokensBefore, tokensAfter, metric) => {
    expect(formatCompactionSavings(tokensBefore, tokensAfter)).toBe(metric);
  });
});

describe("resolveWorkingProgress", () => {
  it("ticks while a supplied start is in the future", () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const first = progress("run", 110_000, [], [], []);
    vi.setSystemTime(105_000);
    expect(progress("run", 110_000, [], [], [])).toEqual(first);
  });
  it("does not backdate a fresh turn before or after its start arrives", () => {
    vi.useFakeTimers();
    vi.setSystemTime(60_000);
    const { key } = progress(null, null, [], [], []);
    vi.setSystemTime(2_885_000);
    expect(progress("fresh", null, [], [], [])).toMatchObject({
      key,
      startedAt: 2_885_000,
    });
    expect(progress("fresh", 2_880_000, [], [], [])).toMatchObject({ key, startedAt: 2_880_000 });
  });
  it.each([undefined, false])(
    "prefers a keyed start after idle (provisional: %s)",
    (provisional) => {
      vi.useFakeTimers();
      vi.setSystemTime(60_000);
      clearWorkingProgress(SESSION);
      const { key } = progress(null, null, [], [], []);
      vi.setSystemTime(2_885_000);
      const clock = { sessionKey: SESSION, runId: "fresh", startedAt: 2_880_000, provisional };
      expect(progress("fresh", clock, [], [], [])).toMatchObject({
        key,
        startedAt: clock.startedAt,
      });
      expect(progress("fresh", null, [], [], []).startedAt).toBe(clock.startedAt);
    },
  );
  it("retains an anonymous row only until a different owner is known", () => {
    const old = progress("old", 100, [], [], []);
    expect(progress(null, null, [], [], [])).toMatchObject({ key: old.key, runId: null });
    expect(progress("fresh", 200, [], [], []).key).not.toBe(old.key);
  });
  it("uses the roster only until a matching activity or submission supplies a start", () => {
    const roster = { sessionKey: SESSION, runId: "live", startedAt: 25_000, provisional: true };
    const tool = { runId: "live", __openclawToolStreamReceivedAt: 100_000 };
    const preamble = { runId: "live", ts: 100_000, toolCallId: "read" };
    expect(progress("live", roster, [], [preamble], [tool]).startedAt).toBe(25_000);
    expect(progress("live", roster, [], [{ runId: "live", ts: 95_000 }], []).startedAt).toBe(
      95_000,
    );
    expect(
      progress("next", { ...roster, runId: "next" }, [send("next", 96_000, "sending")], [], [])
        .startedAt,
    ).toBe(96_000);
  });
  beforeEach(() => resetWorkingProgress());
  afterEach(() => {
    resetWorkingProgress();
    vi.useRealTimers();
  });

  it.each([
    [null, 1_000],
    ["initial-turn", 11_000],
  ] as const)(
    "uses the attempt clock only for the placement turn (%s)",
    (placementTurnId, startedAt) => {
      expect(
        progress(
          null,
          11_000,
          [{ ...send("run", 1_000, "sending"), id: "initial-turn" }],
          [],
          [],
          placementTurnId,
        ),
      ).toMatchObject({ startedAt });
    },
  );

  it.each(["failed", "held", "waiting-idle"] as const)(
    "does not let an older %s send identify an unknown active turn",
    (sendState) => {
      expect(
        progress(
          null,
          2_000,
          [{ ...send("old-run", 1_000, sendState), sendError: "Review required" }],
          [],
          [],
        ),
      ).toMatchObject({ runId: null, startedAt: 2_000 });
    },
  );

  it.each(["failed", "held", "waiting-idle", "waiting-reconnect"] as const)(
    "retains matching durable timing from a %s send after the run is identified",
    (sendState) => {
      const queue = ["old-run", "active-run"].map((id, i) =>
        send(
          id,
          (i + 1) * 1_000,
          sendState,
          sendState === "waiting-reconnect" ? undefined : "Review required",
        ),
      );
      expect(progress("active-run", 3_000, queue, [], [])).toMatchObject({
        runId: "active-run",
        startedAt: 2_000,
      });
    },
  );

  it("keeps a submitted turn's identity and timing across a delayed foreign preamble", () => {
    const queue = [send("new-run", 60_000, "sending")];
    const submitted = progress(null, null, queue, [], []);
    const segments = [{ runId: "old-run", ts: 1_000 }];
    expect(progress(null, null, queue, segments, [])).toEqual(submitted);
    expect(progress("new-run", 61_000, [], segments, [])).toEqual(submitted);
    expect(submitted).toMatchObject({ runId: "new-run", startedAt: 60_000 });
  });

  it.each(["other-run", undefined])(
    "ignores stream and tool timing without matching ownership (%s)",
    (runId) => {
      expect(
        progress(
          "active-run",
          3_000,
          [],
          [
            { runId, ts: 500 },
            { runId: "active-run", ts: 2_000 },
          ],
          [
            { runId, __openclawToolStreamReceivedAt: 100 },
            { runId: "active-run", __openclawToolStreamReceivedAt: 2_500 },
          ],
        ),
      ).toMatchObject({ runId: "active-run", startedAt: 2_000 });
    },
  );

  it("prefers observed stream identity over a future queued send", () => {
    expect(
      progress(
        null,
        1_000,
        [send("future-run", 500, "waiting-reconnect")],
        [{ ts: 1_000, runId: "active-run" }],
        [],
      ),
    ).toMatchObject({ runId: "active-run", startedAt: 1_000 });
  });

  it("infers a new run only from activity received after the pane was idle", () => {
    vi.useFakeTimers();
    vi.setSystemTime(30_000);
    clearWorkingProgress(SESSION);
    vi.setSystemTime(61_000);
    expect(
      progress(
        null,
        null,
        [],
        [{ ts: 800 }, { runId: "first-run", ts: 900 }],
        [
          { runId: "first-run", __openclawToolStreamReceivedAt: 1_100 },
          { runId: "second-run", __openclawToolStreamReceivedAt: 60_300 },
        ],
      ),
    ).toMatchObject({ runId: "second-run", startedAt: 60_300 });
  });

  it("bounds working timing while keeping a recently read run across session churn", () => {
    const retired = "agent:main:retired";
    resolveWorkingProgress(retired, "retired-run", 1_000, [], [], []);
    const current = progress("current-run", 2_000, [], [], []);
    for (let index = 0; index < 40; index++) {
      resolveWorkingProgress(`agent:main:other-${index}`, `run-${index}`, 3_000, [], [], []);
      if (index % 5 === 0) {
        expect(progress("current-run", 9_000, [], [], [])).toEqual(current);
      }
    }
    expect(progress("current-run", 9_000, [], [], [])).toEqual(current);
    expect(resolveWorkingProgress(retired, "retired-run", 9_000, [], [], [])).toMatchObject({
      runId: "retired-run",
      startedAt: 9_000,
    });
  });

  it("bounds idle cutoffs while preserving a recently read session's stale-activity barrier", () => {
    vi.useFakeTimers();
    vi.setSystemTime(30_000);
    const retired = "agent:main:retired";
    clearWorkingProgress(retired);
    clearWorkingProgress(SESSION);
    vi.setSystemTime(60_000);
    const stale = [{ runId: "stale-run", ts: 1_000 }];
    for (let index = 0; index < 40; index++) {
      clearWorkingProgress(`agent:main:other-${index}`);
      if (index % 5 === 0) {
        expect(progress(null, null, [], stale, [])).toMatchObject({
          runId: null,
          startedAt: 60_000,
        });
      }
    }
    expect(progress(null, null, [], stale, [])).toMatchObject({ runId: null, startedAt: 60_000 });
    expect(resolveWorkingProgress(retired, null, null, [], stale, [])).toMatchObject({
      runId: "stale-run",
      startedAt: 1_000,
    });
  });
});
