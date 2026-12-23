import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  consumeSelectedSystemEventEntries,
  enqueueRequiredSystemEventEntry,
  resetSystemEventsForTest,
} from "../infra/system-events.js";
import { chatRef } from "../sessions/chat-ref.js";
import type { Owed } from "../sessions/owed.js";
import { AgentDatabaseExecutionAdmissionClosedError } from "../state/agent-database-admission-error.js";

const sessionKey = "agent:main:dashboard:parked-order";
const admitted: string[] = [];
const read = vi.hoisted(() => vi.fn());
const withhold = vi.hoisted(() => vi.fn());

vi.mock("../sessions/owed.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/owed.js")>()),
  readPendingOwed: read,
  withhold,
}));
vi.mock("../auto-reply/reply/session-event-batch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auto-reply/reply/session-event-batch.js")>()),
  // Throws SystemEventQueueFullError while the queue is full, like the real lane.
  enqueueBatchedSessionEventForHost: (text: string) => {
    enqueueRequiredSystemEventEntry(text, { sessionKey });
    admitted.push(text);
    return { cancel: () => false, settled: new Promise(() => {}) };
  },
}));

const { wakeOwedExec } = await import("./bash-tools.exec-notify.js");

beforeEach(() => {
  admitted.length = 0;
  read.mockReset().mockImplementation(async (owed: Owed) => owed);
  withhold.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  resetSystemEventsForTest();
});

const owed = (name: string): Owed => ({
  id: `exec:${name}`,
  kind: "exec",
  text: name,
  to: chatRef({ agentId: "main", sessionKey, storePath: "/unused" }),
});

/** Fills the chat's wake queue and returns a way to free one place. */
function fillWakeQueue() {
  const fillers = Array.from({ length: 20 }, (_, i) =>
    enqueueRequiredSystemEventEntry(`other ${i}`, { sessionKey }),
  );
  return async () => {
    consumeSelectedSystemEventEntries(
      sessionKey,
      fillers.splice(0, 1).flatMap((event) => (event ? [event] : [])),
    );
    await vi.advanceTimersByTimeAsync(0);
  };
}

it("keeps parked exit results in order when one opening is followed by a full queue", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  const open = fillWakeQueue();
  for (const name of ["A", "B", "C"]) {
    void wakeOwedExec(owed(name), {}, undefined, 1);
  }

  await open();
  expect(admitted).toEqual(["A"]);
  // The queue stays full past the one-second fallback; nothing may skip ahead.
  await vi.advanceTimersByTimeAsync(1_500);
  expect(admitted).toEqual(["A"]);
  await open();
  await open();
  expect(admitted).toEqual(["A", "B", "C"]);
});

it("keeps a parked result owed and reads it at a slow pace while its database reopens", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  const open = fillWakeQueue();
  read.mockRejectedValue(new AgentDatabaseExecutionAdmissionClosedError("reopening"));
  void wakeOwedExec(owed("A"), {}, undefined, 1);
  await open();
  await vi.advanceTimersByTimeAsync(60_000);
  // Waits of 1, 2 and 4 seconds, then one read every 5 seconds.
  expect(read).toHaveBeenCalledTimes(14);
  expect(withhold).not.toHaveBeenCalled();
  expect(admitted).toEqual([]);
  read.mockImplementation(async (item: Owed) => item);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(admitted).toEqual(["A"]);
  expect(withhold).not.toHaveBeenCalled();
});

it("never delivers a parked result that its agent read while the lookup was refused", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  const open = fillWakeQueue();
  read.mockRejectedValue(new AgentDatabaseExecutionAdmissionClosedError("reopening"));
  const onWake = vi.fn<(cancel: () => boolean) => void>();
  const settled = wakeOwedExec(owed("A"), {}, onWake, 1);
  await open();
  await vi.advanceTimersByTimeAsync(1_500);
  expect(read).toHaveBeenCalledTimes(2);
  expect(onWake.mock.lastCall?.[0]()).toBe(true);
  read.mockImplementation(async (item: Owed) => item);
  await vi.advanceTimersByTimeAsync(10_000);
  await settled;
  expect(withhold).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: "exec:A" }),
    "user-stop",
  );
  expect(admitted).toEqual([]);
});
