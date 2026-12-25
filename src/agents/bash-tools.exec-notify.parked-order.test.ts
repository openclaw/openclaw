import { afterEach, expect, it, vi } from "vitest";
import {
  consumeSelectedSystemEventEntries,
  enqueueRequiredSystemEventEntry,
  resetSystemEventsForTest,
} from "../infra/system-events.js";
import { chatRef } from "../sessions/chat-ref.js";
import type { Owed } from "../sessions/owed.js";

const sessionKey = "agent:main:dashboard:parked-order";
const admitted: string[] = [];

vi.mock("../sessions/owed.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/owed.js")>()),
  readPendingOwed: async (owed: Owed) => owed,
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

afterEach(() => {
  vi.useRealTimers();
  resetSystemEventsForTest();
});

it("keeps parked exit results in order when one opening is followed by a full queue", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  const fillers = Array.from({ length: 20 }, (_, i) =>
    enqueueRequiredSystemEventEntry(`other ${i}`, { sessionKey }),
  );
  const owed = (name: string): Owed => ({
    id: `exec:${name}`,
    kind: "exec",
    text: name,
    to: chatRef({ agentId: "main", sessionKey, storePath: "/unused" }),
  });
  for (const name of ["A", "B", "C"]) {
    void wakeOwedExec(owed(name), {}, undefined, 1);
  }
  const open = async () => {
    consumeSelectedSystemEventEntries(
      sessionKey,
      fillers.splice(0, 1).flatMap((event) => (event ? [event] : [])),
    );
    await vi.advanceTimersByTimeAsync(0);
  };

  await open();
  expect(admitted).toEqual(["A"]);
  // The queue stays full past the one-second fallback; nothing may skip ahead.
  await vi.advanceTimersByTimeAsync(1_500);
  expect(admitted).toEqual(["A"]);
  await open();
  await open();
  expect(admitted).toEqual(["A", "B", "C"]);
});
