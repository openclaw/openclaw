import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import { flushLogger, setLoggerOverride } from "../logging/logger.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withTestDir } from "../test-helpers/temp-dir.js";
import {
  adoptSelectedSystemEventEntries,
  claimSystemEventTurn,
  consumeSelectedSystemEventEntries,
  drainSystemEventEntries,
  enqueueAutomationSystemEvent,
  enqueueRequiredSystemEventEntry,
  prepareAutomationSystemEvents,
  enqueueSystemEvent,
  enqueueSystemEventEntry,
  enqueueSystemEventWithReceipt,
  isSystemEventContextChanged,
  peekSystemEventEntries,
  resetSystemEventsForTest,
} from "./system-events.js";

afterEach(resetSystemEventsForTest);
const texts = (sessionKey: string) => peekSystemEventEntries(sessionKey).map(({ text }) => text);
const scheduledOwner = (jobId: string) => ({
  jobId,
  assertCurrent: () => {},
  coalescing: { key: `${jobId}-receiver`, assertCurrent: () => {} },
});
async function consumeScheduled(
  sessionKey: string,
  jobId: string,
  time: number,
  expected: ReturnType<typeof peekSystemEventEntries>,
  remaining: ReturnType<typeof peekSystemEventEntries>,
) {
  const prepared = await prepareAutomationSystemEvents(
    sessionKey,
    makeCronJob({ id: jobId }),
    time,
  );
  try {
    expect(prepared.events).toEqual(expected);
    prepared.start();
    expect(peekSystemEventEntries(sessionKey)).toEqual(remaining);
  } finally {
    prepared.release();
  }
}

it("refuses overflow without invalidating pending occurrences or removal receipts", () => {
  const sessionKey = "agent:main:capacity";
  const remove = enqueueSystemEventWithReceipt("Exec completed", {
    sessionKey,
    contextKey: "exec:first",
  });
  for (let index = 1; index < 20; index++) {
    expect(
      enqueueSystemEvent(`Reminder ${index}`, { sessionKey, contextKey: `cron:${index}` }),
    ).toBe(true);
  }
  const pending = peekSystemEventEntries(sessionKey);
  const overflow = { sessionKey, contextKey: "cron:overflow" };
  expect(enqueueSystemEvent("Unadmitted notice", overflow)).toBe(false);
  expect(enqueueSystemEventEntry("Unadmitted notification", overflow)).toBeNull();
  expect(() => enqueueSystemEventWithReceipt("Unadmitted reminder", overflow)).toThrow(
    "queue is full",
  );
  expect(peekSystemEventEntries(sessionKey)).toEqual(pending);
  expect(isSystemEventContextChanged(sessionKey, "cron:19")).toBe(false);
  expect(enqueueSystemEvent("Reminder 19", { sessionKey, contextKey: "cron:19" })).toBe(false);
  expect(
    enqueueSystemEvent("Revised reminder", { sessionKey, contextKey: "cron:19", replace: true }),
  ).toBe(true);
  expect(remove?.()).toBe(true);
  expect(remove?.()).toBe(false);
  expect(enqueueSystemEvent("Admitted after consumption", overflow)).toBe(true);
  expect(consumeSelectedSystemEventEntries(sessionKey, pending).map(({ text }) => text)).toEqual(
    Array.from({ length: 18 }, (_, index) => `Reminder ${index + 1}`),
  );
  expect(texts(sessionKey)).toEqual(["Revised reminder", "Admitted after consumption"]);
});

it("does not record a refused keyed event as the session's last context", () => {
  const sessionKey = "agent:main:capacity-context";
  for (let index = 0; index < 20; index++) {
    expect(
      enqueueSystemEvent(`Reminder ${index}`, { sessionKey, contextKey: `cron:${index}` }),
    ).toBe(true);
  }
  expect(isSystemEventContextChanged(sessionKey, "cron:19")).toBe(false);

  // Refused at capacity: the queue never held this context, so it must not
  // become the last context a later change check compares against.
  expect(enqueueSystemEvent("Refused", { sessionKey, contextKey: "cron:refused" })).toBe(false);
  expect(isSystemEventContextChanged(sessionKey, "cron:refused")).toBe(true);
  expect(isSystemEventContextChanged(sessionKey, "cron:19")).toBe(false);

  // A refused durable re-enqueue with a new context behaves the same.
  expect(
    enqueueSystemEvent("Refused durable", {
      sessionKey,
      contextKey: "task:refused-durable",
      sessionDeliveryAckId: "refused-durable",
    }),
  ).toBe(false);
  expect(isSystemEventContextChanged(sessionKey, "cron:19")).toBe(false);
});

it("reports the sources in the full pool separately from the refused source", async () => {
  const sessionKey = "agent:main:slack:channel:synthetic";
  await withTestDir({ prefix: "system-event-sources-" }, async (dir) => {
    const file = path.join(dir, "queue.log");
    setLoggerOverride({ level: "warn", consoleLevel: "silent", file });
    try {
      enqueueRequiredSystemEventEntry("Wake", { sessionKey, contextKey: "cron:qa-id" });
      for (let i = 0; i < 18; i++) {
        enqueueSystemEvent("Notice", { sessionKey, contextKey: `slack:reaction:qa-id:${i}` });
      }
      enqueueSystemEvent("Notice", { sessionKey, contextKey: "slack:message:qa-id" });
      enqueueSystemEvent("Notice", { sessionKey, contextKey: "qa-id:custom" });
      const accepted = enqueueSystemEvent("Notice", { sessionKey, contextKey: "slack:pin:qa-id" });
      expect(accepted).toBe(false);
      await flushLogger();
      const warning = await readFile(file, "utf8");
      expect(JSON.parse(warning)["1"]).toMatchObject({
        traceId: expect.any(String),
        sessionKeyHash: expect.stringMatching(/^sha256:[a-f0-9]{12}$/),
        contextKeyHash: expect.stringMatching(/^sha256:[a-f0-9]{12}$/),
        outcome: "refused_full",
        pool: "passive",
        depth: 20,
        capacity: 20,
        oldestAgeMs: expect.any(Number),
        refusedSource: "slack:pin",
        queuedSources: { "slack:reaction": 18, "slack:message": 1, unknown: 1 },
      });
      expect(warning).not.toContain("qa-id");
      expect(warning).not.toContain(sessionKey);
    } finally {
      setLoggerOverride(null);
    }
  });
});

it("correlates repeated refusals with a single wake pool drain without logging private data", async () => {
  await withTestDir({ prefix: "system-event-drain-" }, async (dir) => {
    const file = path.join(dir, "events.log");
    const sessionKey = "agent:main:private-example";
    const send = (index: number, replace = false) =>
      enqueueRequiredSystemEventEntry(
        `private-message-${index}-${replace}`,
        {
          sessionKey,
          contextKey: `exec:private-task-${index}`,
          deliveryContext: { channel: "slack", to: "private-destination" },
          replace,
        },
        index === 20 ? { occurrenceId: "private-attempt" } : undefined,
      );
    setLoggerOverride({ level: "info", consoleLevel: "silent", file });
    try {
      for (let index = 0; index < 20; index++) {
        expect(send(index)).not.toBeNull();
      }
      for (let index = 0; index < 100; index++) {
        expect(() => send(20)).toThrow("queue is full");
      }
      expect(send(0)).toBeNull();
      expect(send(0, true)).not.toBeNull();
      const first = peekSystemEventEntries(sessionKey).slice(0, 1);
      expect(adoptSelectedSystemEventEntries(sessionKey, first)).toEqual(first);
      const retry = send(20);
      expect(retry).not.toBeNull();
      const drained = drainSystemEventEntries(sessionKey);
      expect(drained).toHaveLength(20);
      expect(new Set(drained.map((event) => event.id)).size).toBe(20);
      expect(drained).toContainEqual(retry);
      expect(drainSystemEventEntries(sessionKey)).toEqual([]);
      await flushLogger();
      const raw = await readFile(file, "utf8");
      expect(raw).not.toContain("private-");
      const logs = raw
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)["1"]);
      expect(logs).toHaveLength(2);
      expect(logs[0]).toMatchObject({
        traceId: expect.any(String),
        pool: "wake",
        firstRefusedIdHash: expect.stringMatching(/^sha256:[a-f0-9]{32}$/),
        refusedSource: "exec",
        queuedSources: { exec: 20 },
        depth: 20,
        deliveryHash: expect.stringMatching(/^sha256:/),
      });
      expect(logs[1]).toMatchObject({
        traceId: logs[0].traceId,
        pool: "wake",
        depth: 0,
        firstRefusedIdHash: logs[0].firstRefusedIdHash,
        firstRefusedIdDeparture: "drained",
        accepted: 22,
        duplicate: 1,
        refused: 100,
        refusedSources: { exec: 100 },
        terminal: { replaced: 1, adopted: 1, drained: 20, retired: 0, cancelled: 0 },
      });
    } finally {
      setLoggerOverride(null);
    }
  });
});

it("distinguishes explicit turn cancellation from ordinary consumption", async () => {
  await withTestDir({ prefix: "system-event-cancel-" }, async (dir) => {
    const file = path.join(dir, "events.log");
    const sessionKey = "agent:main:cancel";
    setLoggerOverride({ level: "info", consoleLevel: "silent", file });
    try {
      for (let i = 0; i < 20; i++) {
        enqueueRequiredSystemEventEntry(`Event ${i}`, { sessionKey });
      }
      expect(() => enqueueRequiredSystemEventEntry("Full", { sessionKey })).toThrow(
        "queue is full",
      );
      const entries = peekSystemEventEntries(sessionKey);
      const cancel = vi.fn();
      const owner = claimSystemEventTurn(sessionKey, entries.slice(0, 1), cancel);
      expect(owner?.cancel()).toBe(true);
      expect(owner?.cancel()).toBe(false);
      expect(cancel).toHaveBeenCalledTimes(1);
      consumeSelectedSystemEventEntries(sessionKey, entries.slice(1, 2));
      expect(drainSystemEventEntries(sessionKey)).toEqual(entries.slice(2));
      await flushLogger();
      const lines = (await readFile(file, "utf8")).trim().split("\n");
      expect(JSON.parse(lines.at(-1)!)["1"].terminal).toMatchObject({
        cancelled: 1,
        retired: 1,
        drained: 18,
      });
    } finally {
      setLoggerOverride(null);
    }
  });
});

it("bounds passive notices separately from the turn-owned occurrences that resume a session", () => {
  const sessionKey = "agent:main:capacity-pools";
  for (let index = 0; index < 20; index++) {
    enqueueSystemEvent(`Exec completed ${index}`, { sessionKey, contextKey: `exec:${index}` });
  }
  expect(enqueueSystemEvent("Unadmitted notice", { sessionKey, contextKey: "exec:20" })).toBe(
    false,
  );
  for (let index = 0; index < 20; index++) {
    expect(enqueueRequiredSystemEventEntry(`Resume ${index}`, { sessionKey })).not.toBeNull();
  }
  expect(() => enqueueRequiredSystemEventEntry("Unadmitted resume", { sessionKey })).toThrow(
    "queue is full",
  );
  expect(texts(sessionKey)).toHaveLength(40);
});

it.each(["wake", "passive"] as const)(
  "requires a free %s slot when only the other pool holds the replacement target",
  (pool) => {
    const sessionKey = "agent:main:replacement";
    const target = { sessionKey, contextKey: "exec:target" };
    const enqueue = pool === "wake" ? enqueueRequiredSystemEventEntry : enqueueSystemEventEntry;
    const other = pool === "wake" ? enqueueSystemEventEntry : enqueueRequiredSystemEventEntry;
    const original = other("Original", target);
    expect(original).not.toBeNull();
    for (let i = 0; i < 20; i++) {
      expect(enqueue(`Pending ${i}`, { sessionKey, contextKey: `exec:${i}` })).not.toBeNull();
    }
    const pending = peekSystemEventEntries(sessionKey);
    const replace = () => enqueue("Updated", { ...target, replace: true });
    if (pool === "wake") {
      expect(replace).toThrow("queue is full");
    } else {
      expect(replace()).toBeNull();
    }
    expect(peekSystemEventEntries(sessionKey)).toEqual(pending);
    expect(consumeSelectedSystemEventEntries(sessionKey, pending.slice(1, 2))).toHaveLength(1);
    expect(replace()).not.toBeNull();
    expect(texts(sessionKey)).toEqual([...pending.slice(2).map(({ text }) => text), "Updated"]);
  },
);

it("coalesces deferred duplicates only within the same selected scheduled slot", async () => {
  const sessionKey = "agent:main:scheduled-slots";
  const owner = scheduledOwner("receiver");
  const enqueue = (notBeforeRunAtMs: number) =>
    enqueueAutomationSystemEvent("Notice", { sessionKey }, { ...owner, notBeforeRunAtMs });
  expect(enqueue(100)).toBe("queued");
  expect(enqueue(100)).toBe("coalesced");
  expect(enqueue(200)).toBe("queued");
  const original = peekSystemEventEntries(sessionKey);
  await consumeScheduled(sessionKey, owner.jobId, 100, original.slice(0, 1), original.slice(1));
  await consumeScheduled(sessionKey, owner.jobId, 200, original.slice(1), []);
});

it("budgets independent deferred turns separately while retaining queue and event bounds", async () => {
  const sessionKey = "agent:main:independent-deferred-budget";
  const owner = { ...scheduledOwner("receiver"), notBeforeRunAtMs: 100 };
  const manual = { ...owner, separateTurn: true as const };
  const enqueue = (text: string) => enqueueAutomationSystemEvent(text, { sessionKey }, manual);
  expect(enqueue("a".repeat(1200))).toBe("queued");
  expect(enqueue("b".repeat(1200))).toBe("queued");
  expect(() => enqueue("x".repeat(2001))).toThrow("prompt limit of 2000");
  expect(enqueueAutomationSystemEvent("c".repeat(1200), { sessionKey }, owner)).toBe("queued");
  expect(() => enqueueAutomationSystemEvent("d".repeat(1200), { sessionKey }, owner)).toThrow(
    "prompt limit of 2000",
  );
  const prepared = await prepareAutomationSystemEvents(
    sessionKey,
    makeCronJob({ id: owner.jobId }),
    100,
  );
  try {
    expect(prepared.events.map(({ text }) => text)).toEqual(["c".repeat(1200)]);
  } finally {
    prepared.release();
  }
  for (let index = 3; index < 20; index++) {
    expect(enqueue(`Independent ${index}`)).toBe("queued");
  }
  expect(() => enqueue("Overflow")).toThrow("queue is full");
});

it("coalesces an exact duplicate in a full scheduled batch without admitting more text", async () => {
  const sessionKey = "agent:main:bounded-deferred";
  const owner = {
    ...scheduledOwner("one-shot"),
    notBeforeRunAtMs: 100,
  };
  const enqueue = (text: string) => enqueueAutomationSystemEvent(text, { sessionKey }, owner);
  const first = "A".repeat(950);
  const second = "B".repeat(1049);
  expect(enqueue(first)).toBe("queued");
  expect(enqueue(second)).toBe("queued");
  const original = peekSystemEventEntries(sessionKey);
  expect(enqueue(first)).toBe("coalesced");
  expect(() => enqueue("Overflow")).toThrow("prompt limit of 2000 weighted characters");
  expect(peekSystemEventEntries(sessionKey)).toEqual(original);
  await consumeScheduled(sessionKey, owner.jobId, 100, original, []);
});

it("captures only its selected notices before preparation and releases failed admission", async () => {
  const sessionKey = "agent:main:deferred-admission";
  const entered = createDeferredCore();
  const resume = createDeferredCore();
  const release = vi.fn();
  const assertLease = vi.fn();
  const prepare = vi.fn(async () => {
    entered.resolve();
    await resume.promise;
    return { assertCurrent: assertLease, release };
  });
  const first = { jobId: "first", notBeforeRunAtMs: 100, assertCurrent() {}, prepare };
  enqueueAutomationSystemEvent("Captured", { sessionKey }, first);
  enqueueAutomationSystemEvent("Sibling", { sessionKey }, { ...first, jobId: "second" });
  const job = makeCronJob({ id: first.jobId });
  const pending = prepareAutomationSystemEvents(sessionKey, job, 100);
  await entered.promise;
  enqueueSystemEvent("Captured", { sessionKey });
  enqueueAutomationSystemEvent("Late arrival", { sessionKey }, first);
  resume.resolve();
  const prepared = await pending;
  expect(prepared.events.map((event) => event.text)).toEqual(["Captured"]);
  prepared.release();
  expect(release).toHaveBeenCalledOnce();
  expect(() => prepared.start()).toThrow("preparation was released");
  expect(texts(sessionKey)).toEqual(["Captured", "Sibling", "Captured", "Late arrival"]);
  const retry = await prepareAutomationSystemEvents(sessionKey, job, 100);
  retry.start();
  expect(texts(sessionKey)).toEqual(["Sibling", "Captured"]);
  expect(release).toHaveBeenCalledTimes(3);
});
