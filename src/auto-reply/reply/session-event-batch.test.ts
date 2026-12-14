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
  // The fixture target is not a captured one; members share it as is.
  combineSessionEventTargetsForHost: (targets: unknown[]) => targets[0],
}));
// mock-isolation: the chat's last human interaction is the budget's only input.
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
  // A started turn adopts its occurrences, as ordinary admission does.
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
  // Five exits inside the settle window share one turn.
  const burst = ["a", "b", "c", "d", "e"].map(completion);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(mocks.enqueue).toHaveBeenCalledTimes(1);
  expect(mocks.enqueue.mock.calls[0]?.[0]).toBe("a\nb\nc\nd\ne");
  await Promise.all(burst.map((receipt) => receipt.settled));

  // An admission refused before execution is not charged, so its retry still runs.
  refuseNext = true;
  const refused = completion("refused");
  await vi.advanceTimersByTimeAsync(1_000);
  await refused.settled;

  // Each completion turn starts the next command: 20 turns run, the 21st and later pause.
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

  // The next human message resets the budget.
  mocks.entry.lastInteractionAt = 2;
  const resumed = completion("after message");
  await vi.advanceTimersByTimeAsync(1_000);
  await resumed.settled;
  expect(mocks.enqueue).toHaveBeenCalledTimes(22);
});
