import { afterEach, expect, test, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  consumeSelectedSystemEventEntries,
  resetSystemEventsForTest,
} from "../../infra/system-events.js";
import type { SessionEventOptions, SessionEventReceipt } from "./session-event-contract.js";

const mocks = vi.hoisted(() => ({ enqueue: vi.fn() }));
// mock-isolation: count started turns without running a model; the batch owner is real.
vi.mock("./session-event-handoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-event-handoff.js")>()),
  enqueueSessionEventForHost: mocks.enqueue,
  combineSessionEventTargetsForHost: (targets: unknown[]) => targets[0],
}));

const { enqueueBatchedSessionEventForHost } = await import("./session-event-batch.js");

afterEach(() => {
  vi.useRealTimers();
  resetSystemEventsForTest();
});

function completion(text: string): SessionEventReceipt {
  return enqueueBatchedSessionEventForHost(text, {
    agentId: "main",
    sessionKey: "agent:main:long-task",
    source: "exec",
    expectedTarget: { sessionId: "long-task", generation: "g", storePath: "/tmp/long-task" },
  } satisfies SessionEventOptions);
}

test("coalesces close completions and keeps waking a long task without a human message", async () => {
  vi.useFakeTimers();
  setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
  // A started turn adopts its occurrences, as ordinary admission does.
  mocks.enqueue.mockImplementation((_text: string, options: SessionEventOptions) => {
    consumeSelectedSystemEventEntries(options.sessionKey, options.occurrences ?? []);
    return {
      id: "turn",
      cancel: () => true,
      accepted: Promise.resolve({ ok: true }),
      settled: Promise.resolve({ status: "completed", executionStarted: true, delivered: true }),
    };
  });
  // Five exits inside the settle window share one turn.
  const burst = ["a", "b", "c", "d", "e"].map(completion);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(mocks.enqueue).toHaveBeenCalledTimes(1);
  expect(mocks.enqueue.mock.calls[0]?.[0]).toBe("a\nb\nc\nd\ne");
  await Promise.all(burst.map((receipt) => receipt.settled));

  // A long task: each completion turn starts the next command. Every result still wakes the chat.
  for (let turn = 2; turn <= 40; turn++) {
    const receipt = completion(`step ${turn}`);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await receipt.settled).toMatchObject({ status: "completed", executionStarted: true });
  }
  expect(mocks.enqueue).toHaveBeenCalledTimes(40);
});
