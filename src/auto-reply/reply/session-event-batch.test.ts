import { afterEach, expect, test, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  consumeSelectedSystemEventEntries,
  resetSystemEventsForTest,
} from "../../infra/system-events.js";
import type { SessionEventOptions, SessionEventReceipt } from "./session-event-contract.js";

const mocks = vi.hoisted(() => ({
  enqueue: vi.fn(),
  entry: { sessionId: "budget", lifecycleRevision: "r1", lastInteractionAt: 1 },
  notice: vi.fn(async (_params: { notice: { text: string }; deliver?: object }) => ({
    status: "posted",
    delivered: false,
  })),
}));
// mock-isolation: count started turns without running a model; the batch owner is real.
vi.mock("./session-event-handoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-event-handoff.js")>()),
  enqueueSessionEventForHost: mocks.enqueue,
  combineSessionEventTargetsForHost: (targets: unknown[]) => targets[0],
}));
// mock-isolation: control the human interaction timestamp without a session store.
vi.mock("../../config/sessions/session-entry-read-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/session-entry-read-runtime.js")>()),
  readSessionEntryReadOnlyInWorker: async () => mocks.entry,
}));
// mock-isolation: record the pause notice without a transcript or channel.
vi.mock("../../sessions/session-notice.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-notice.js")>()),
  postSessionNotice: mocks.notice,
}));

const { enqueueBatchedSessionEventForHost } = await import("./session-event-batch.js");

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  resetSystemEventsForTest();
});

function completion(text: string): SessionEventReceipt {
  return enqueueBatchedSessionEventForHost(text, {
    agentId: "main",
    sessionKey: "agent:main:budget",
    source: "exec",
    expectedTarget: { sessionId: "budget", generation: "g", storePath: "/tmp/budget" },
  } satisfies SessionEventOptions);
}

test("coalesces close completions and pauses a runaway loop with one notice", async () => {
  vi.useFakeTimers();
  setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
  const refuseOnce = captureTurns();
  const burst = ["a", "b", "c", "d", "e"].map(completion);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(mocks.enqueue).toHaveBeenCalledTimes(1);
  expect(mocks.enqueue.mock.calls[0]?.[0]).toBe("a\nb\nc\nd\ne");
  await Promise.all(burst.map((receipt) => receipt.settled));

  refuseOnce();
  const refused = completion("refused");
  await vi.advanceTimersByTimeAsync(1_000);
  await refused.settled;

  const outcomes = [];
  for (let turn = 2; turn <= 22; turn++) {
    const receipt = completion(`loop ${turn}`);
    await vi.advanceTimersByTimeAsync(1_000);
    outcomes.push(await receipt.settled);
  }
  expect(mocks.enqueue).toHaveBeenCalledTimes(21);
  expect(outcomes.slice(-2)).toEqual([
    expect.objectContaining({ status: "failed", executionStarted: false }),
    expect.objectContaining({ status: "failed", executionStarted: false }),
  ]);
  expect(mocks.notice).toHaveBeenCalledTimes(1);
  expect(mocks.notice.mock.calls[0]?.[0]).toMatchObject({
    notice: { text: expect.stringContaining("Paused automatic follow-ups") },
    deliver: {},
  });

  mocks.entry.lastInteractionAt++;
  const resumed = completion("after message");
  await vi.advanceTimersByTimeAsync(1_000);
  await resumed.settled;
  expect(mocks.enqueue).toHaveBeenCalledTimes(22);
});

function captureTurns() {
  let refuseNext = false;
  mocks.enqueue.mockImplementation((_text: string, options: SessionEventOptions) => {
    consumeSelectedSystemEventEntries(options.sessionKey, options.occurrences ?? []);
    const executionStarted = !refuseNext;
    refuseNext = false;
    return {
      id: "turn",
      cancel: () => true,
      accepted: Promise.resolve({ ok: true }),
      settled: Promise.resolve({
        status: executionStarted ? "completed" : "failed",
        executionStarted,
        delivered: executionStarted,
      }),
    };
  });
  return () => {
    refuseNext = true;
  };
}

test.each([
  { globalLimit: 2, agentLimit: undefined, started: 2 },
  { globalLimit: 2, agentLimit: 21, started: 21 },
  { globalLimit: 2, agentLimit: 0, started: 22 },
])(
  "respects global $globalLimit and agent $agentLimit completion limits",
  async ({ globalLimit, agentLimit, started }) => {
    vi.useFakeTimers();
    mocks.entry.lastInteractionAt++;
    setRuntimeConfigSnapshot({
      tools: { exec: { maxCompletionTurnsPerMessage: globalLimit } },
      agents: {
        entries: { main: { tools: { exec: { maxCompletionTurnsPerMessage: agentLimit } } } },
      },
    });
    captureTurns();
    for (let i = 0; i < 22; i++) {
      const receipt = completion(`check ${i}`);
      await vi.advanceTimersByTimeAsync(1_000);
      await receipt.settled;
    }
    expect(mocks.enqueue).toHaveBeenCalledTimes(started);
    if (agentLimit === 0) {
      expect(mocks.notice).not.toHaveBeenCalled();
    } else {
      expect(mocks.notice).toHaveBeenCalledTimes(1);
      expect(mocks.notice.mock.calls[0]?.[0].notice.text).toContain(`${started} turns started`);
    }
  },
);
