import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { wakeOwedExec } from "../../agents/bash-tools.exec-notify.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  claimSystemEventTurn,
  consumeSelectedSystemEventEntries,
  enqueueRequiredSystemEventEntry,
  peekSystemEventEntries,
  peekSystemEvents,
  resetSystemEventsForTest,
} from "../../infra/system-events.js";
import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import {
  bindGatewayContextResolver,
  getGatewayContextResolver,
} from "../../plugins/runtime/gateway-request-scope.js";
import { chatRef } from "../../sessions/chat-ref.js";
import * as owedStore from "../../sessions/owed.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { readAgentDeletionJournalStatusInWorker } from "../../state/agent-deletion-journal.read.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import type { SessionEventOptions, SessionEventReceipt } from "./session-event-contract.js";

const mocks = vi.hoisted(() => ({ enqueue: vi.fn() }));
// mock-isolation: count started turns without running a model; the batch owner is real.
vi.mock("./session-event-handoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-event-handoff.js")>()),
  enqueueSessionEventForHost: mocks.enqueue,
}));

const { enqueueBatchedSessionEventForHost } = await import("./session-event-batch.js");

let state: OpenClawTestState;

beforeAll(async () => {
  // Combining targets checks the same owner status that the Gateway loads at capture.
  state = await createOpenClawTestState({ label: "session-event-batch" });
  openOpenClawStateDatabase();
  await readAgentDeletionJournalStatusInWorker("main");
});

afterAll(() => state?.cleanup());

afterEach(() => {
  vi.useRealTimers();
  resetSystemEventsForTest();
});

function completion(text: string): SessionEventReceipt {
  return enqueueBatchedSessionEventForHost(text, {
    agentId: "main",
    sessionKey: "agent:main:long-task",
    source: "exec",
    expectedTarget: target,
  } satisfies SessionEventOptions);
}

function prepareBatch(admissionDelay = 0) {
  vi.useFakeTimers();
  setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
  // A started turn adopts its occurrences, as ordinary admission does.
  mocks.enqueue.mockReset().mockImplementation((_text: string, options: SessionEventOptions) => {
    const start = async () => {
      if (admissionDelay) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, admissionDelay);
        });
      }
      consumeSelectedSystemEventEntries(options.sessionKey, options.occurrences ?? []);
      return { status: "completed", executionStarted: true, delivered: true };
    };
    return {
      id: "turn",
      cancel: () => true,
      accepted: Promise.resolve({ ok: true }),
      settled: start(),
    };
  });
}

const sessionKey = "agent:main:long-task";
const storePath = "long-task";
const item: owedStore.Owed = {
  id: "exec:extra",
  to: chatRef({ agentId: "main", sessionKey, storePath }),
  kind: "exec",
  text: "extra result",
};
const target = { agentId: "main", sessionKey, sessionId: "long-task", generation: "g", storePath };

// A saved row stays pending until a started turn adopts a wake carrying its text.
async function pendingUntilWoken(entry: owedStore.Owed) {
  const woken = mocks.enqueue.mock.calls.some(([text]) => String(text).includes(entry.text));
  return woken ? undefined : entry;
}

test.each([false, true])(
  "holds one stored retry through batch admission, stopped=%s",
  async (stop) => {
    prepareBatch(400);
    using read = vi
      .spyOn(owedStore, "readPendingOwed")
      .mockResolvedValue(undefined)
      .mockResolvedValueOnce(item);
    using withheld = vi.spyOn(owedStore, "withhold").mockResolvedValue(undefined);
    const burst = Array.from({ length: 20 }, (_, index) => completion(`exit ${index}`));
    let cancel: (() => boolean) | undefined;
    const wake = wakeOwedExec(
      item,
      { expectedTarget: target },
      (remove) => {
        cancel = remove;
      },
      1,
    );
    await vi.advanceTimersByTimeAsync(1_200);
    const earlyReads = read.mock.calls.length;
    const stopped = stop && cancel?.();
    await vi.advanceTimersByTimeAsync(1_600);
    await Promise.all([...burst.map((receipt) => receipt.settled), wake]);
    expect(earlyReads).toBe(0);
    if (stop) {
      expect(stopped).toBe(true);
      expect(mocks.enqueue).toHaveBeenCalledTimes(1);
      expect(withheld).toHaveBeenCalledWith(item, "user-stop");
    } else {
      expect(mocks.enqueue).toHaveBeenCalledTimes(2);
      expect(mocks.enqueue.mock.calls[1]?.[0]).toBe(item.text);
      expect(withheld).not.toHaveBeenCalled();
    }
  },
);

test("keeps a saved result waiting while the handoff cannot start", async () => {
  prepareBatch(10_000);
  using read = vi.spyOn(owedStore, "readPendingOwed").mockImplementation(pendingUntilWoken);
  using withheld = vi.spyOn(owedStore, "withhold").mockResolvedValue(undefined);
  const burst = Array.from({ length: 20 }, (_, index) => completion(`exit ${index}`));
  const wake = wakeOwedExec(item, { expectedTarget: target }, undefined, 1);
  await vi.advanceTimersByTimeAsync(10_500);
  const waiting = read.mock.calls.length;
  await vi.advanceTimersByTimeAsync(21_000);
  await Promise.all([...burst.map((receipt) => receipt.settled), wake]);
  expect(waiting).toBe(0);
  expect(withheld).not.toHaveBeenCalled();
  // One read to retry, one to confirm the started turn consumed the row.
  expect(read).toHaveBeenCalledTimes(2);
  expect(mocks.enqueue).toHaveBeenCalledTimes(2);
  expect(mocks.enqueue.mock.calls[1]?.[0]).toBe(item.text);
});

test("shares one capacity wait without letting a stop or a missing row cancel another exit", async () => {
  prepareBatch();
  const stopped = { ...item, id: "exec:stopped", text: "stopped" };
  const missing = { ...item, id: "exec:missing", text: "missing" };
  const later = { ...item, id: "exec:later", text: "later result" };
  const pending = new Set([item.id, stopped.id, later.id]);
  using read = vi
    .spyOn(owedStore, "readPendingOwed")
    .mockImplementation(async (entry) => (pending.delete(entry.id) ? entry : undefined));
  using withheld = vi.spyOn(owedStore, "withhold").mockResolvedValue(undefined);
  using fold = vi.spyOn(owedStore, "fold").mockResolvedValue(undefined);
  const burst = Array.from({ length: 20 }, (_, index) => completion(`exit ${index}`));
  let cancel: (() => boolean) | undefined;
  const before = vi.getTimerCount();
  const wakes = [missing, stopped, item, later].map((entry) =>
    wakeOwedExec(
      entry,
      { expectedTarget: target },
      (remove) => {
        if (entry === stopped) {
          cancel = remove;
        }
      },
      1,
    ),
  );
  const timers = vi.getTimerCount() - before;
  const removed = cancel?.();
  await vi.advanceTimersByTimeAsync(2_000);
  await Promise.all([...burst.map((receipt) => receipt.settled), ...wakes]);
  expect(timers).toBe(0);
  expect(removed).toBe(true);
  expect(read).toHaveBeenCalledWith(missing);
  expect(withheld).toHaveBeenCalledExactlyOnceWith(stopped, "user-stop");
  expect(fold).toHaveBeenCalledTimes(1);
  expect(mocks.enqueue).toHaveBeenCalledTimes(2);
  expect(mocks.enqueue.mock.calls[1]?.[0]).toBe(`${item.text}\n${later.text}`);
});

test("keeps later retries waiting when the first batch releases one slot", async () => {
  prepareBatch();
  const later = { ...item, id: "exec:later", text: "later result" };
  using read = vi.spyOn(owedStore, "readPendingOwed").mockImplementation(pendingUntilWoken);
  using withheld = vi.spyOn(owedStore, "withhold").mockResolvedValue(undefined);
  using fold = vi.spyOn(owedStore, "fold").mockResolvedValue(undefined);
  const first = enqueueBatchedSessionEventForHost("first", {
    agentId: "main",
    sessionKey,
    source: "exec",
    sourceRunId: "first-run",
    expectedTarget: target,
  });
  const burst = Array.from({ length: 19 }, (_, index) => completion(`exit ${index}`));
  const wakes = [item, later].map((entry) =>
    wakeOwedExec(entry, { expectedTarget: target }, undefined, 1),
  );
  await vi.advanceTimersByTimeAsync(1_000);
  const reads = read.mock.calls.slice();
  await vi.advanceTimersByTimeAsync(2_000);
  await Promise.all([first.settled, ...burst.map((receipt) => receipt.settled), ...wakes]);
  expect(reads).toEqual([[item]]);
  expect(withheld).not.toHaveBeenCalled();
  expect(fold).toHaveBeenCalledTimes(1);
  expect(mocks.enqueue).toHaveBeenCalledTimes(3);
  expect(mocks.enqueue.mock.calls[2]?.[0]).toBe(`${item.text}\n${later.text}`);
});

test("delivers an early and a late arrival together once the queue frees", async () => {
  prepareBatch(9_200);
  const later = { ...item, id: "exec:later", text: "later result" };
  using read = vi.spyOn(owedStore, "readPendingOwed").mockImplementation(pendingUntilWoken);
  using withheld = vi.spyOn(owedStore, "withhold").mockResolvedValue(undefined);
  using fold = vi.spyOn(owedStore, "fold").mockResolvedValue(undefined);
  const burst = Array.from({ length: 20 }, (_, index) => completion(`exit ${index}`));
  const first = wakeOwedExec(item, { expectedTarget: target }, undefined, 1);
  await vi.advanceTimersByTimeAsync(9_900);
  const second = wakeOwedExec(later, { expectedTarget: target }, undefined, 1);
  await vi.advanceTimersByTimeAsync(100);
  const reads = read.mock.calls.slice();
  await vi.advanceTimersByTimeAsync(21_000);
  await Promise.all([...burst.map((receipt) => receipt.settled), first, second]);
  expect(reads).toEqual([]);
  expect(withheld).not.toHaveBeenCalled();
  expect(fold).toHaveBeenCalledTimes(1);
  expect(mocks.enqueue).toHaveBeenCalledTimes(2);
  expect(mocks.enqueue.mock.calls[1]?.[0]).toBe(`${item.text}\n${later.text}`);
});

test("parks every saved result behind one capacity wait, however many there are", async () => {
  prepareBatch();
  using read = vi.spyOn(owedStore, "readPendingOwed").mockResolvedValue(undefined);
  const burst = Array.from({ length: 20 }, (_, index) => completion(`exit ${index}`));
  const exits = Array.from({ length: 21 }, (_, index) =>
    wakeOwedExec(
      { ...item, id: `exec:overflow-${index}` },
      { expectedTarget: target },
      undefined,
      1,
    ),
  );
  await vi.advanceTimersByTimeAsync(500);
  const before = read.mock.calls.map(([entry]) => entry.id);
  await vi.advanceTimersByTimeAsync(500);
  // Twenty free slots resume the twenty oldest; the last waits for the next opening.
  const resumed = read.mock.calls.map(([entry]) => entry.id);
  await vi.advanceTimersByTimeAsync(1_500);
  await Promise.all([...burst.map((receipt) => receipt.settled), ...exits]);
  expect(before).toEqual([]);
  expect(resumed).toEqual(Array.from({ length: 20 }, (_, index) => `exec:overflow-${index}`));
  expect(read).toHaveBeenCalledTimes(21);
  expect(mocks.enqueue).toHaveBeenCalledTimes(1);
});

test("waits for a freed slot without repeating a refused admission", async () => {
  prepareBatch();
  using read = vi.spyOn(owedStore, "readPendingOwed").mockImplementation(pendingUntilWoken);
  using withheld = vi.spyOn(owedStore, "withhold").mockResolvedValue(undefined);
  const waiting = Array.from({ length: 20 }, (_, index) =>
    enqueueRequiredSystemEventEntry(`waiting ${index}`, {
      sessionKey,
      contextKey: `exec:${index}`,
    }),
  );
  const assertCurrent = vi.fn();
  const timers = vi.getTimerCount();
  const wake = wakeOwedExec(item, { expectedTarget: { ...target, assertCurrent } }, undefined, 1);
  const scheduled = vi.getTimerCount() - timers;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(scheduled).toBe(0);
  expect(assertCurrent).toHaveBeenCalledTimes(1);
  expect(read).not.toHaveBeenCalled();
  consumeSelectedSystemEventEntries(sessionKey, [waiting[0]!]);
  await vi.advanceTimersByTimeAsync(1_000);
  await wake;
  expect(read).toHaveBeenCalledTimes(2);
  expect(withheld).not.toHaveBeenCalled();
  expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith(item.text, expect.anything());
});

test.each([true, false])(
  "keeps a fresh retry separate from a final attempt, exhaustedFirst=%s",
  async (exhaustedFirst) => {
    prepareBatch();
    const spent = { ...item, id: "exec:spent", text: "final attempt" };
    const pending = new Set([item.id, spent.id]);
    using read = vi
      .spyOn(owedStore, "readPendingOwed")
      .mockImplementation(async (entry) => (pending.delete(entry.id) ? entry : undefined));
    using withheld = vi.spyOn(owedStore, "withhold").mockResolvedValue(undefined);
    using fold = vi.spyOn(owedStore, "fold").mockResolvedValue(undefined);
    const refuse = () => {
      throw new Error("refused before admission");
    };
    mocks.enqueue.mockImplementationOnce(refuse).mockImplementationOnce(refuse);
    const ordered = exhaustedFirst ? [spent, item] : [item, spent];
    const wakes = ordered.map((entry) =>
      wakeOwedExec(entry, { expectedTarget: target }, undefined, entry === spent ? 0 : 1),
    );
    await vi.advanceTimersByTimeAsync(2_000);
    await Promise.all(wakes);
    expect(fold).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledWith(item);
    expect(mocks.enqueue.mock.calls.map(([text]) => text)).toEqual([
      ...ordered.map((entry) => entry.text),
      item.text,
    ]);
    expect(withheld).toHaveBeenCalledExactlyOnceWith(spent, "failed");
    expect(peekSystemEvents(sessionKey)).toEqual([]);
  },
);

function storedCompletion(text: string) {
  return enqueueBatchedSessionEventForHost(text, {
    agentId: "main",
    sessionKey,
    source: "exec",
    execResultStored: true,
    sourceTurnId: `exec:${text}`,
    expectedTarget: target,
  });
}

test("keeps both results when a poll acknowledges the first during storage", async () => {
  prepareBatch();
  const stored = createDeferredCore();
  using fold = vi.spyOn(owedStore, "fold").mockReturnValue(stored.promise);
  const first = storedCompletion("first");
  const second = storedCompletion("second");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(fold).toHaveBeenCalledTimes(1);
  stored.resolve(undefined);
  expect(first.cancel()).toBe(false);
  expect(peekSystemEvents(sessionKey)).toEqual(["first", "second"]);
  await expect(second.settled).resolves.toMatchObject({ status: "completed" });
  expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith("first\nsecond", expect.anything());
  expect(peekSystemEvents(sessionKey)).toHaveLength(0);
});

test.each([
  { removeFirst: false, pollSecond: false },
  { removeFirst: false, pollSecond: true },
  { removeFirst: true, pollSecond: false },
  { removeFirst: true, pollSecond: true },
])(
  "settles the shared retry after one acknowledgement, removeFirst=$removeFirst pollSecond=$pollSecond",
  async ({ removeFirst, pollSecond }) => {
    prepareBatch();
    const stored = createDeferredCore();
    using fold = vi.spyOn(owedStore, "fold").mockReturnValue(stored.promise);
    const second = { ...item, id: "exec:second", text: "second result" };
    const combined = { ...item, text: `${item.text}\n${second.text}` };
    using read = vi
      .spyOn(owedStore, "readPendingOwed")
      .mockImplementation(async (entry) =>
        entry.id === item.id && mocks.enqueue.mock.calls.length < 2 ? combined : undefined,
      );
    using withheld = vi.spyOn(owedStore, "withhold").mockResolvedValue(undefined);
    const assertSecond = vi.fn();
    const resolveSecond = vi.fn(() => undefined);
    const head = { ...target, toolsAllow: ["read", "write"] };
    const sibling = { ...target, toolsAllow: ["read"], assertCurrent: assertSecond };
    bindGatewayContextResolver(head, () => undefined);
    bindGatewayContextResolver(sibling, resolveSecond);
    let shared: SessionEventOptions["expectedTarget"];
    mocks.enqueue.mockImplementationOnce((_text: string, options: SessionEventOptions) => {
      shared = options.expectedTarget;
      assertSecond.mockClear();
      throw new Error("refused before admission");
    });
    const remove = new Map<string, () => boolean>();
    const completed = vi.fn();
    let polled = false;
    const wakes = [item, second].map((entry) =>
      wakeOwedExec(
        entry,
        { expectedTarget: entry === item ? head : sibling },
        (cancel) => {
          if (polled && entry === item) {
            cancel();
          } else {
            remove.set(entry.id, cancel);
          }
        },
        1,
        () => completed(entry.id),
      ).finally(() => remove.delete(entry.id)),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fold).toHaveBeenCalledTimes(1);
    stored.resolve(undefined);
    if (removeFirst) {
      const first = peekSystemEventEntries(sessionKey).slice(0, 1);
      expect(consumeSelectedSystemEventEntries(sessionKey, first)).toHaveLength(1);
    } else {
      polled = true;
      expect(remove.get(item.id)?.()).toBe(false);
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledWith(item);
    expect(peekSystemEvents(sessionKey)).toEqual([combined.text]);
    if (pollSecond) {
      expect(remove.get(second.id)?.()).toBe(true);
    }
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all(wakes);
    expect(remove.size).toBe(0);
    expect(peekSystemEvents(sessionKey)).toHaveLength(0);
    if (pollSecond) {
      expect(mocks.enqueue).toHaveBeenCalledTimes(1);
      expect(withheld).toHaveBeenCalledExactlyOnceWith(combined, "user-stop");
      expect(completed).not.toHaveBeenCalled();
    } else {
      expect(mocks.enqueue).toHaveBeenCalledTimes(2);
      const retry: SessionEventOptions = mocks.enqueue.mock.calls[1]![1];
      expect(mocks.enqueue.mock.calls[1]?.[0]).toBe(combined.text);
      expect(retry.expectedTarget).toBe(shared);
      expect(retry.expectedTarget?.toolsAllow).toEqual(["read"]);
      expect(assertSecond).toHaveBeenCalled();
      getGatewayContextResolver(retry.expectedTarget!)?.();
      expect(resolveSecond).toHaveBeenCalled();
      expect(withheld).not.toHaveBeenCalled();
      expect(completed).toHaveBeenCalledWith(item.id);
      expect(completed).toHaveBeenCalledWith(second.id);
    }
  },
);

test("keeps the ordinary retry of a shared turn that a full queue refused", async () => {
  prepareBatch();
  const second = { ...item, id: "exec:second", text: "second result" };
  const combined = { ...item, text: `${item.text}\n${second.text}` };
  using fold = vi.spyOn(owedStore, "fold").mockResolvedValue(undefined);
  using read = vi
    .spyOn(owedStore, "readPendingOwed")
    .mockImplementation(async (entry) =>
      entry.id === item.id && mocks.enqueue.mock.calls.length < 3 ? combined : undefined,
    );
  using withheld = vi.spyOn(owedStore, "withhold").mockResolvedValue(undefined);
  mocks.enqueue
    .mockImplementationOnce(() => {
      throw new WorkerTaskError("queue is full", "overloaded");
    })
    .mockImplementationOnce(() => {
      throw new Error("refused before admission");
    });
  const completed = vi.fn();
  const wakes = [item, second].map((entry) =>
    wakeOwedExec(entry, { expectedTarget: target }, undefined, 1, () => completed(entry.id)),
  );
  await vi.advanceTimersByTimeAsync(10_000);
  await Promise.all(wakes);
  expect(fold).toHaveBeenCalledTimes(1);
  expect(mocks.enqueue.mock.calls.map(([text]) => text)).toEqual(Array(3).fill(combined.text));
  expect(read).toHaveBeenCalled();
  expect(withheld).not.toHaveBeenCalled();
  expect(completed.mock.calls).toEqual([[item.id], [second.id]]);
});

test.each([false, true])(
  "protects a shared turn with no retries left, removeBeforeHandoff=%s",
  async (removeBeforeHandoff) => {
    prepareBatch();
    const stored = createDeferredCore();
    using fold = vi.spyOn(owedStore, "fold").mockReturnValue(stored.promise);
    using read = vi.spyOn(owedStore, "readPendingOwed").mockResolvedValue(undefined);
    const second = { ...item, id: "exec:second", text: "second result" };
    const aborted = vi.fn();
    const completed = vi.fn();
    let pollFirst: (() => boolean) | undefined;
    const wakes = [item, second].map((entry) =>
      wakeOwedExec(
        entry,
        { expectedTarget: target },
        (cancel) => {
          if (entry === item) {
            pollFirst = cancel;
          }
        },
        0,
        completed,
      ),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fold).toHaveBeenCalledTimes(1);
    const first = peekSystemEventEntries(sessionKey).slice(0, 1);
    if (removeBeforeHandoff) {
      expect(consumeSelectedSystemEventEntries(sessionKey, first)).toHaveLength(1);
    } else {
      expect(pollFirst?.()).toBe(false);
    }
    mocks.enqueue.mockImplementationOnce((_text: string, options: SessionEventOptions) => {
      const owner = claimSystemEventTurn(sessionKey, options.occurrences ?? [], aborted, "main");
      if (!owner) {
        throw new Error("missing shared occurrence");
      }
      consumeSelectedSystemEventEntries(sessionKey, first);
      owner.start();
      return {
        id: "turn",
        cancel: owner.cancel,
        accepted: Promise.resolve({ ok: true }),
        settled: Promise.resolve({ status: "completed", executionStarted: true, delivered: true }),
      };
    });
    stored.resolve(undefined);
    await Promise.all(wakes);
    expect(aborted).not.toHaveBeenCalled();
    expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith(
      `${item.text}\n${second.text}`,
      expect.anything(),
    );
    expect(completed).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledTimes(2);
    expect(peekSystemEvents(sessionKey)).toHaveLength(0);
  },
);

test("releases the lane when every stored result is acknowledged", async () => {
  prepareBatch();
  const stored = createDeferredCore();
  using fold = vi.spyOn(owedStore, "fold").mockReturnValue(stored.promise);
  const first = storedCompletion("first");
  const second = storedCompletion("second");
  const later = completion("later");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(fold).toHaveBeenCalledTimes(1);
  expect(first.cancel()).toBe(false);
  expect(first.cancel()).toBe(false);
  expect(second.cancel()).toBe(true);
  stored.resolve(undefined);
  await expect(first.settled).resolves.toMatchObject({ status: "cancelled" });
  await expect(second.settled).resolves.toMatchObject({ status: "cancelled" });
  await expect(later.settled).resolves.toMatchObject({ status: "completed" });
  expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith("later", expect.anything());
});

test("honors individual acknowledgements if combining stored results fails", async () => {
  prepareBatch();
  const stored = createDeferredCore();
  using fold = vi.spyOn(owedStore, "fold").mockReturnValue(stored.promise);
  const first = storedCompletion("first");
  const second = storedCompletion("second");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(fold).toHaveBeenCalledTimes(1);
  expect(second.cancel()).toBe(false);
  stored.reject(new Error("storage refused"));
  await expect(first.settled).resolves.toMatchObject({ status: "failed", executionStarted: false });
  await expect(second.settled).resolves.toMatchObject({ status: "cancelled" });
  expect(mocks.enqueue).not.toHaveBeenCalled();
  expect(peekSystemEvents(sessionKey)).toHaveLength(0);
});

test("splits a burst when the session ID or lifecycle revision changes under the same key", async () => {
  prepareBatch();
  const original = { ...target, lifecycleRevision: "first" };
  const revised = { ...target, lifecycleRevision: "second" };
  const targets = [original, { ...original }, revised, { ...revised, sessionId: "replacement" }];
  const burst = targets.map((expectedTarget, index) =>
    enqueueBatchedSessionEventForHost(`exit ${index}`, {
      agentId: "main",
      sessionKey,
      source: "exec",
      expectedTarget,
    }),
  );
  await vi.advanceTimersByTimeAsync(3_000);
  expect(mocks.enqueue.mock.calls.map(([text]) => text)).toEqual([
    "exit 0\nexit 1",
    "exit 2",
    "exit 3",
  ]);
  await Promise.all(burst.map((receipt) => receipt.settled));
  expect(peekSystemEvents(sessionKey)).toEqual([]);
});

test("coalesces close completions and keeps waking a long task without a human message", async () => {
  prepareBatch();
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
