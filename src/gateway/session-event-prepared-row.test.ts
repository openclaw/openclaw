import { performance } from "node:perf_hooks";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  createSubagentStoreRunFixture,
  persistRegistryFixture,
} from "../agents/subagents/registry/subagent-registry-state.fixture.test-support.js";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import { MAX_SESSION_ROW_FACTS_KEYS } from "../config/sessions/session-transcript-worker.types.js";
import { createMainThreadStallMonitor, getMainThreadTaskName } from "../infra/main-thread-stall.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createLifecycleEventBroadcastHandler } from "./server-session-lifecycle-events.js";
import {
  drainSessionEventPublications,
  sessionEventPublicationRows,
  withPreparedSessionEventRow,
} from "./session-event-prepared-row.js";
import { retainSessionListForegroundWork } from "./session-projection-work.js";
import { readPreparedSessionRows, type SessionRowReadView } from "./session-row-prepared-read.js";
import * as records from "./session-row-projection-record.js";
import { createSessionRowProjection } from "./session-row-projection.js";
import { createSessionRowProjectionFixture } from "./session-row-projection.test-support.js";

it.each([0, 7])(
  "defers bursts into bounded per-tick slices so I/O runs and costly callbacks yield (cost %i ms)",
  async (cost) => {
    vi.useFakeTimers({ toFake: ["setImmediate", "clearImmediate"] });
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const keys = Array.from({ length: 12 }, (_, index) => `agent:main:burst-${index}`);
    const yieldedKey = "agent:main:burst-9";
    const projection = createSessionRowProjectionFixture({
      cfg,
      store: Object.fromEntries(keys.map((key) => [key, { sessionId: key, updatedAt: 1 }])),
    });
    const held = createDeferredCore();
    let preparations = 0;
    const prepareTasks = new Set<string | undefined>();
    projection.withPreparedExactRows = async (queries, consume) => {
      preparations++;
      prepareTasks.add(getMainThreadTaskName());
      if (queries(cfg).some((query) => query.key === keys[0])) {
        await held.promise;
      }
      return readPreparedSessionRows(projection, () => true, queries, consume);
    };
    const monitor = createMainThreadStallMonitor();
    const tasks = new Set<string | undefined>();
    const published: string[] = [];
    const labels = new Map<string, string | undefined>();
    let atIo = -1;
    const work = keys.map((key) =>
      withPreparedSessionEventRow(projection, key, "main", () => {
        if (published.length === 0) {
          setImmediate(() => {
            atIo = published.length;
            projection.setEntry(yieldedKey, {
              sessionId: yieldedKey,
              updatedAt: 2,
              label: "after yield",
            });
          });
        }
        tasks.add(getMainThreadTaskName());
        published.push(key);
        labels.set(key, projection.snapshot({ key, agentId: "main" }).row?.label);
        now += cost;
      }),
    );
    const settled = Promise.all(work);
    try {
      await vi.runAllTimersAsync();
      expect(atIo).toBeGreaterThan(0);
      expect(atIo).toBeLessThan(keys.length - 1);
      expect(published).toEqual(keys.slice(1));
      expect(labels.get(yieldedKey)).toBe("after yield");
      held.resolve();
      await vi.runAllTimersAsync();
      await settled;
      await drainSessionEventPublications(projection);
      expect(published).toEqual([...keys.slice(1), keys[0]]);
      expect(preparations).toBe(keys.length);
      expect(prepareTasks).toEqual(new Set(["gateway:session-event"]));
      expect(tasks).toEqual(new Set(["gateway:session-event"]));
    } finally {
      held.resolve();
      await vi.runAllTimersAsync();
      await settled;
      projection.dispose();
      monitor.stop();
      clock.mockRestore();
      vi.useRealTimers();
    }
  },
);

it("does not livelock when synchronous row preparation exceeds the turn budget", async () => {
  vi.useFakeTimers({ toFake: ["setImmediate", "clearImmediate"] });
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const cfg = { agents: { entries: { main: {} } } };
  setRuntimeConfigSnapshot(cfg);
  const key = "agent:main:slow-prep";
  const projection = createSessionRowProjectionFixture({
    cfg,
    store: { [key]: { sessionId: key, updatedAt: 1 } },
  });
  let preparations = 0;
  projection.withPreparedExactRows = async (queries, consume) => {
    preparations++;
    now += 7;
    return readPreparedSessionRows(projection, () => true, queries, consume);
  };
  const published = vi.fn();
  try {
    const work = withPreparedSessionEventRow(projection, key, "main", published);
    await vi.runAllTimersAsync();
    await work;
    await drainSessionEventPublications(projection);
    expect(published).toHaveBeenCalledOnce();
    expect(preparations).toBe(1);
  } finally {
    projection.dispose();
    clock.mockRestore();
    vi.useRealTimers();
  }
});

it("coalesces N same-session lifecycle changes in a tick to 1 preparation and 1 broadcast", async () => {
  const cfg = { agents: { entries: { main: {} } } };
  setRuntimeConfigSnapshot(cfg);
  const sessionKey = "agent:main:coalesced";
  const projection = createSessionRowProjectionFixture({
    cfg,
    storePath: "/synthetic/lifecycle-coalesce.sqlite",
    store: { [sessionKey]: { sessionId: "coalesced-1", updatedAt: 1, label: "v0" } },
  });
  let preparations = 0;
  projection.withPreparedExactRows = async (queries, consume) => {
    preparations++;
    return readPreparedSessionRows(projection, () => true, queries, consume);
  };
  const broadcastToConnIds = vi.fn();
  const handler = createLifecycleEventBroadcastHandler({
    broadcastToConnIds,
    sessionEventSubscribers: { getAll: () => new Set(["viewer-1", "viewer-2"]) },
    getSessionRowProjection: () => projection,
  });
  onTestFinished(async () => {
    await drainSessionEventPublications(projection);
    projection.dispose();
  });

  const count = MAX_SESSION_ROW_FACTS_KEYS + 1;
  const work: Array<Promise<void>> = [];
  for (let i = 1; i <= count; i++) {
    projection.setEntry(sessionKey, {
      sessionId: "coalesced-1",
      updatedAt: i + 1,
      label: `v${i}`,
    });
    work.push(handler({ sessionKey, reason: "rename", label: `v${i}` }));
  }

  await Promise.all(work);
  await drainSessionEventPublications(projection);

  expect(preparations).toBe(1);
  expect(broadcastToConnIds).toHaveBeenCalledOnce();
  expect(broadcastToConnIds).toHaveBeenCalledWith(
    "sessions.changed",
    expect.objectContaining({
      sessionKey,
      reason: "rename",
      label: `v${count}`,
      session: expect.objectContaining({ label: `v${count}` }),
    }),
    new Set(["viewer-1", "viewer-2"]),
    expect.any(Object),
  );
});

it("keeps distinct lifecycle reasons separate and preserves arrival order across coalesced and uncoalesced events", async () => {
  const cfg = { agents: { entries: { main: {} } } };
  setRuntimeConfigSnapshot(cfg);
  const sessionKey = "agent:main:ordered";
  const projection = createSessionRowProjectionFixture({
    cfg,
    storePath: "/synthetic/lifecycle-order.sqlite",
    store: { [sessionKey]: { sessionId: "ordered-1", updatedAt: 1 } },
  });
  let preparations = 0;
  projection.withPreparedExactRows = async (queries, consume) => {
    preparations++;
    return readPreparedSessionRows(projection, () => true, queries, consume);
  };
  const broadcastToConnIds = vi.fn();
  const handler = createLifecycleEventBroadcastHandler({
    broadcastToConnIds,
    sessionEventSubscribers: { getAll: () => new Set(["viewer"]) },
    getSessionRowProjection: () => projection,
  });
  onTestFinished(async () => {
    await drainSessionEventPublications(projection);
    projection.dispose();
  });

  const first = "00000000-0000-4000-8000-000000000001";
  const second = "00000000-0000-4000-8000-000000000002";
  const queued = (id?: string) =>
    handler({ sessionKey, reason: "agent.input.queued", ...(id ? { inputIds: [id] } : {}) });
  await Promise.all([
    handler({ sessionKey, reason: "run-capacity" }),
    queued(first),
    queued(second),
    queued(first),
    handler({ sessionKey, reason: "agent.input.settled" }),
    queued(first),
    queued(),
    queued(second),
    handler({ sessionKey, reason: "background-processes" }),
    handler({ sessionKey, reason: "background-processes" }),
  ]);
  await drainSessionEventPublications(projection);

  expect(preparations).toBe(5);
  expect(
    broadcastToConnIds.mock.calls.map(([, payload]) => [
      payload.reason,
      payload.inputIds,
      payload.inputIdsIncomplete,
    ]),
  ).toEqual([
    ["run-capacity", undefined, undefined],
    ["agent.input.queued", [first, second], undefined],
    ["agent.input.settled", undefined, undefined],
    ["agent.input.queued", undefined, true],
    ["background-processes", undefined, undefined],
  ]);
});

it("isolates incognito session queries from durable session reads", async () => {
  const cfg = { agents: { entries: { main: {} } } };
  setRuntimeConfigSnapshot(cfg);
  const durableKey = "agent:main:durable";
  const incognitoKey = "agent:main:dashboard:incognito-secret-1";
  const projection = createSessionRowProjectionFixture({
    cfg,
    store: { [durableKey]: { sessionId: "durable-1", updatedAt: 1 } },
  });
  const queryBatches: string[][] = [];
  projection.withPreparedExactRows = async (queries, consume) => {
    const resolved = queries(cfg).map((query) => query.key);
    queryBatches.push(resolved);
    return readPreparedSessionRows(projection, () => true, queries, consume);
  };
  onTestFinished(async () => {
    await drainSessionEventPublications(projection);
    projection.dispose();
  });

  const delivered: string[] = [];
  await Promise.all([
    withPreparedSessionEventRow(projection, durableKey, "main", () => delivered.push("durable")),
    withPreparedSessionEventRow(projection, incognitoKey, "main", () =>
      delivered.push("incognito"),
    ),
  ]);
  await drainSessionEventPublications(projection);

  expect(delivered).toEqual(["durable", "incognito"]);
  expect(queryBatches).toEqual([[durableKey], [incognitoKey]]);
});

it("preserves FIFO order for non-coalesced same-session publications while unrelated sessions progress", async () => {
  const cfg = { agents: { entries: { main: {} } } };
  setRuntimeConfigSnapshot(cfg);
  const sessionKey = "agent:main:fifo-session";
  const otherKey = "agent:main:other-session";
  const projection = createSessionRowProjectionFixture({
    cfg,
    store: {
      [sessionKey]: { sessionId: "fifo-1", updatedAt: 1 },
      [otherKey]: { sessionId: "other-1", updatedAt: 1 },
    },
  });
  const held = createDeferredCore();
  let sameSessionCalls = 0;
  projection.withPreparedExactRows = async (queries, consume) => {
    if (queries(cfg)[0]?.key === sessionKey && ++sameSessionCalls === 1) {
      await held.promise;
    }
    return readPreparedSessionRows(projection, () => true, queries, consume);
  };
  onTestFinished(async () => {
    held.resolve();
    await drainSessionEventPublications(projection);
    projection.dispose();
  });

  const delivered: string[] = [];
  const s1 = withPreparedSessionEventRow(projection, sessionKey, "main", () =>
    delivered.push("s1"),
  );
  const o1 = withPreparedSessionEventRow(projection, otherKey, "main", () => delivered.push("o1"));
  const s2 = withPreparedSessionEventRow(projection, sessionKey, "main", () =>
    delivered.push("s2"),
  );
  const s3 = withPreparedSessionEventRow(projection, sessionKey, "main", () =>
    delivered.push("s3"),
  );

  await o1;
  expect(delivered).toEqual(["o1"]);
  held.resolve();
  await Promise.all([s1, s2, s3]);
  await drainSessionEventPublications(projection);

  expect(delivered).toEqual(["o1", "s1", "s2", "s3"]);
});

it("preserves per-session ordering and coalesces consecutive updates across interleaved sessions", async () => {
  const cfg = { agents: { entries: { main: {} } } };
  setRuntimeConfigSnapshot(cfg);
  const keyA = "agent:main:interleaved-a";
  const keyB = "agent:main:interleaved-b";
  const keyC = "agent:main:interleaved-c";
  const projection = createSessionRowProjectionFixture({
    cfg,
    storePath: "/synthetic/lifecycle-interleaved.sqlite",
    store: {
      [keyA]: { sessionId: "a-1", updatedAt: 1, label: "a0" },
      [keyB]: { sessionId: "b-1", updatedAt: 1, label: "b0" },
      [keyC]: { sessionId: "c-1", updatedAt: 1, label: "c0" },
    },
  });
  let preparations = 0;
  projection.withPreparedExactRows = async (queries, consume) => {
    preparations++;
    return readPreparedSessionRows(projection, () => true, queries, consume);
  };
  const broadcastToConnIds = vi.fn();
  const handler = createLifecycleEventBroadcastHandler({
    broadcastToConnIds,
    sessionEventSubscribers: { getAll: () => new Set(["viewer"]) },
    getSessionRowProjection: () => projection,
  });
  onTestFinished(async () => {
    await drainSessionEventPublications(projection);
    projection.dispose();
  });

  projection.setEntry(keyA, { sessionId: "a-1", updatedAt: 2, label: "a1" });
  const p1 = handler({ sessionKey: keyA, reason: "rename", label: "a1" });
  projection.setEntry(keyB, { sessionId: "b-1", updatedAt: 2, label: "b1" });
  const p2 = handler({ sessionKey: keyB, reason: "rename", label: "b1" });
  projection.setEntry(keyA, { sessionId: "a-1", updatedAt: 3, label: "a2" });
  const p3 = handler({ sessionKey: keyA, reason: "rename", label: "a2" });
  projection.setEntry(keyC, { sessionId: "c-1", updatedAt: 2, label: "c1" });
  const p4 = handler({ sessionKey: keyC, reason: "status" });
  const p5 = handler({ sessionKey: keyA, reason: "agent.input.settled" });
  projection.setEntry(keyB, { sessionId: "b-1", updatedAt: 3, label: "b2" });
  const p6 = handler({ sessionKey: keyB, reason: "rename", label: "b2" });
  projection.setEntry(keyA, { sessionId: "a-1", updatedAt: 4, label: "a3" });
  const p7 = handler({ sessionKey: keyA, reason: "rename", label: "a3" });
  projection.setEntry(keyC, { sessionId: "c-1", updatedAt: 3, label: "c2" });
  const p8 = handler({ sessionKey: keyC, reason: "status" });
  projection.setEntry(keyA, { sessionId: "a-1", updatedAt: 5, label: "a4" });
  const p9 = handler({ sessionKey: keyA, reason: "rename", label: "a4" });

  await Promise.all([p1, p2, p3, p4, p5, p6, p7, p8, p9]);
  await drainSessionEventPublications(projection);

  expect(preparations).toBe(5);
  const bySession = (key: string) =>
    broadcastToConnIds.mock.calls
      .filter(([, payload]) => payload.sessionKey === key)
      .map(([, payload]) => ({ reason: payload.reason, label: payload.label }));
  expect(bySession(keyA)).toEqual([
    { reason: "rename", label: "a2" },
    { reason: "agent.input.settled", label: "a4" },
    { reason: "rename", label: "a4" },
  ]);
  expect(bySession(keyB)).toEqual([{ reason: "rename", label: "b2" }]);
  expect(bySession(keyC)).toEqual([{ reason: "status", label: "c2" }]);
});

it("does not let a non-lifecycle event overtake a lifecycle-capacity-blocked event on the same session", async () => {
  const cfg = { agents: { entries: { main: {} } } };
  setRuntimeConfigSnapshot(cfg);
  const fillerKeys = Array.from(
    { length: MAX_SESSION_ROW_FACTS_KEYS },
    (_, i) => `agent:main:cap-filler-${i}`,
  );
  const blockedKey = "agent:main:cap-blocked";
  const unrelatedKey = "agent:main:cap-unrelated";
  const allKeys = [...fillerKeys, blockedKey, unrelatedKey];
  const projection = createSessionRowProjectionFixture({
    cfg,
    storePath: "/synthetic/lifecycle-cap-order.sqlite",
    store: Object.fromEntries(allKeys.map((key) => [key, { sessionId: key, updatedAt: 1 }])),
  });
  const release = createDeferredCore();
  const saturated = createDeferredCore();
  let inFlightFillers = 0;
  projection.withPreparedExactRows = async (queries, consume) => {
    const key = queries(cfg)[0]?.key;
    if (key && key.startsWith("agent:main:cap-filler-")) {
      inFlightFillers++;
      if (inFlightFillers === MAX_SESSION_ROW_FACTS_KEYS) {
        saturated.resolve();
      }
      await release.promise;
    }
    return readPreparedSessionRows(projection, () => true, queries, consume);
  };
  const order: string[] = [];
  const handler = createLifecycleEventBroadcastHandler({
    broadcastToConnIds: (_event, payload) => {
      if (
        payload &&
        typeof payload === "object" &&
        "sessionKey" in payload &&
        payload.sessionKey === blockedKey &&
        "reason" in payload &&
        typeof payload.reason === "string"
      ) {
        order.push(`lifecycle:${payload.reason}`);
      }
    },
    sessionEventSubscribers: { getAll: () => new Set(["viewer"]) },
    getSessionRowProjection: () => projection,
  });
  onTestFinished(async () => {
    release.resolve();
    await drainSessionEventPublications(projection);
    projection.dispose();
  });

  const fillers = fillerKeys.map((sessionKey) => handler({ sessionKey, reason: "workspace" }));
  await saturated.promise;
  const blockedLifecycle = handler({ sessionKey: blockedKey, reason: "run-capacity" });
  const sameSessionChat = withPreparedSessionEventRow(projection, blockedKey, "main", () => {
    order.push("chat");
  });
  const unrelatedChat = withPreparedSessionEventRow(projection, unrelatedKey, "main", () => {
    order.push("unrelated");
  });

  await unrelatedChat;
  expect(order).toEqual(["unrelated"]);

  release.resolve();
  await Promise.all([...fillers, blockedLifecycle, sameSessionChat]);
  await drainSessionEventPublications(projection);
  expect(order).toEqual(["unrelated", "lifecycle:run-capacity", "chat"]);
});

it("dispatches an idle session's uncoalesced publication immediately ahead of queued coalesced workspace updates", async () => {
  vi.useFakeTimers({ toFake: ["setImmediate", "clearImmediate"] });
  const cfg = { agents: { entries: { main: {} } } };
  setRuntimeConfigSnapshot(cfg);
  const workspaceKeys = Array.from({ length: 8 }, (_, i) => `agent:main:ws-queued-${i}`);
  const transcriptKey = "agent:main:transcript-idle";
  const allKeys = [...workspaceKeys, transcriptKey];
  const projection = createSessionRowProjectionFixture({
    cfg,
    storePath: "/synthetic/idle-fast-path.sqlite",
    store: Object.fromEntries(allKeys.map((key) => [key, { sessionId: key, updatedAt: 1 }])),
  });
  const published: string[] = [];
  const handler = createLifecycleEventBroadcastHandler({
    broadcastToConnIds: (_event, payload) => {
      if (
        payload &&
        typeof payload === "object" &&
        "sessionKey" in payload &&
        typeof payload.sessionKey === "string"
      ) {
        published.push(payload.sessionKey);
      }
    },
    sessionEventSubscribers: { getAll: () => new Set(["viewer"]) },
    getSessionRowProjection: () => projection,
  });
  onTestFinished(async () => {
    await vi.runAllTimersAsync();
    await drainSessionEventPublications(projection);
    projection.dispose();
    vi.useRealTimers();
  });

  const wsWork = workspaceKeys.map((sessionKey) => handler({ sessionKey, reason: "workspace" }));
  const transcriptWork = withPreparedSessionEventRow(projection, transcriptKey, "main", () => {
    published.push(transcriptKey);
  });

  await transcriptWork;
  expect(published).toEqual([transcriptKey]);

  await vi.runAllTimersAsync();
  await Promise.all(wsWork);
  await drainSessionEventPublications(projection);
  expect(published).toEqual([transcriptKey, ...workspaceKeys]);
});

it.each(["replacement", "reset"])(
  "drops an old lifecycle receipt after a yielded %s",
  async (kind) => {
    vi.useFakeTimers({ toFake: ["setImmediate", "clearImmediate"] });
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const changedKey = "agent:main:changed";
    const keys = ["agent:main:first", changedKey];
    const projection = createSessionRowProjectionFixture({
      cfg,
      storePath: "/synthetic/lifecycle-publication.sqlite",
      store: Object.fromEntries(keys.map((key) => [key, { sessionId: key, updatedAt: 1 }])),
    });
    const broadcastToConnIds = vi.fn(() => {
      now += 7;
    });
    const handler = createLifecycleEventBroadcastHandler({
      broadcastToConnIds,
      sessionEventSubscribers: { getAll: () => new Set(["viewer"]) },
      getSessionRowProjection: () => projection,
    });
    setImmediate(() => {
      projection.setEntry(changedKey, {
        sessionId: kind === "replacement" ? "replacement" : changedKey,
        lifecycleRevision: "new-lifecycle",
        updatedAt: 2,
      });
    });
    const publications = keys.map((sessionKey) => handler({ sessionKey, reason: "rename" }));
    onTestFinished(async () => {
      await vi.runAllTimersAsync();
      await Promise.allSettled(publications);
      await drainSessionEventPublications(projection);
      projection.dispose();
      vi.restoreAllMocks();
      vi.useRealTimers();
    });
    await vi.runAllTimersAsync();
    await Promise.all(publications);
    expect(broadcastToConnIds).toHaveBeenCalledOnce();
    expect(broadcastToConnIds).toHaveBeenCalledWith(
      "sessions.changed",
      expect.objectContaining({ sessionKey: keys[0], reason: "rename" }),
      new Set(["viewer"]),
      {
        dropIfSlow: true,
        sessionEventSubscriptionKeys: [keys[0]],
        prepareSessionProjection: expect.any(Function),
      },
    );
  },
);

const rowInvalidationReasons = [
  "agent.input.queued",
  "agent.input.settled",
  "background-processes",
  "run-capacity",
  "subagent-status",
];
it.each(rowInvalidationReasons)(
  "invalidates the roster when %s row preparation fails",
  async (reason) => {
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const sessionKey = "agent:main:run-status";
    const projection = createSessionRowProjectionFixture({
      cfg,
      store: { [sessionKey]: { sessionId: "run-status", updatedAt: 1 } },
    });
    onTestFinished(() => projection.dispose());
    const error = new Error("Synthetic row read failure");
    const prepare = vi.spyOn(projection, "withPreparedExactRows").mockRejectedValueOnce(error);
    const broadcastToConnIds = vi.fn();
    const handler = createLifecycleEventBroadcastHandler({
      broadcastToConnIds,
      sessionEventSubscribers: { getAll: () => new Set(["viewer"]) },
      getSessionRowProjection: () => projection,
    });
    const inputs =
      reason === "agent.input.queued" ? { inputIds: ["18df8303-6cb0-4ff3-b91e-7fdf6b897549"] } : {};
    await expect(handler({ sessionKey, reason, ...inputs })).rejects.toBe(error);
    expect(prepare).toHaveBeenCalledOnce();
    expect(broadcastToConnIds).toHaveBeenCalledExactlyOnceWith(
      "sessions.changed",
      { agentId: "main", sessionKey, reason, ...inputs, ts: expect.any(Number) },
      new Set(["viewer"]),
      {
        dropIfSlow: false,
        sessionEventSubscriptionKeys: [sessionKey],
        prepareSessionProjection: expect.any(Function),
      },
    );
  },
);

it("delivers a burst of workspace changes without exhausting row preparation", async () => {
  const cfg = { agents: { entries: { main: {} } } };
  setRuntimeConfigSnapshot(cfg);
  const availableRows = 2 * MAX_SESSION_ROW_FACTS_KEYS;
  const keys = Array.from({ length: availableRows + 2 }, (_, i) => `agent:main:workspace-${i}`);
  const readyKey = "agent:main:unrelated";
  const replacedKey = keys.at(-1)!;
  const failedKeys = new Set(keys.slice(0, MAX_SESSION_ROW_FACTS_KEYS));
  const projection = createSessionRowProjectionFixture({
    cfg,
    storePath: "/synthetic/lifecycle-publication.sqlite",
    store: Object.fromEntries(
      [...keys, readyKey].map((key) => [key, { sessionId: key, updatedAt: 1 }]),
    ),
  });
  const entered = createDeferredCore();
  const release = createDeferredCore();
  const failure = new Error("first workspace batch could not be read");
  let inFlight = 0;
  projection.withPreparedExactRows = async (queries, consume) => {
    const key = queries(cfg)[0]?.key;
    if (key !== readyKey) {
      if (inFlight >= availableRows) {
        throw new Error("no remaining row preparation capacity");
      }
      inFlight++;
      entered.resolve();
      try {
        await release.promise;
        if (key && failedKeys.has(key)) {
          throw failure;
        }
      } finally {
        inFlight--;
      }
    }
    return readPreparedSessionRows(projection, () => true, queries, consume);
  };
  const broadcastToConnIds = vi.fn();
  const handler = createLifecycleEventBroadcastHandler({
    broadcastToConnIds,
    sessionEventSubscribers: { getAll: () => new Set(["viewer"]) },
    getSessionRowProjection: () => projection,
  });
  const publications = Promise.allSettled(
    keys.map((sessionKey) => handler({ sessionKey, reason: "workspace" })),
  );
  onTestFinished(async () => {
    release.resolve();
    await publications;
    await drainSessionEventPublications(projection);
    projection.dispose();
  });
  await entered.promise;
  const ready = vi.fn();
  const unrelated = withPreparedSessionEventRow(projection, readyKey, "main", ready);
  await unrelated;
  expect(ready).toHaveBeenCalledOnce();
  projection.setEntry(replacedKey, { sessionId: "replacement", updatedAt: 2 });
  const drained = drainSessionEventPublications(projection).then(
    () => broadcastToConnIds.mock.calls.length,
  );
  release.resolve();
  const results = await publications;
  expect(results).toEqual(
    keys.map((key) =>
      failedKeys.has(key)
        ? { status: "rejected", reason: failure }
        : { status: "fulfilled", value: undefined },
    ),
  );
  const published = keys.filter((key) => !failedKeys.has(key) && key !== replacedKey);
  expect(await drained).toBe(published.length);
  expect(broadcastToConnIds.mock.calls).toEqual(
    expect.arrayContaining(
      published.map((key) => [
        "sessions.changed",
        expect.objectContaining({
          sessionKey: key,
          session: expect.objectContaining({ sessionId: key }),
        }),
        new Set(["viewer"]),
        expect.any(Object),
      ]),
    ),
  );
});

it("publishes lifecycle rows after their producer drains and before publication shutdown", async () => {
  const cfg = { agents: { entries: { main: {} } } };
  setRuntimeConfigSnapshot(cfg);
  const sessionKey = "agent:main:lifecycle-publication";
  const projection = createSessionRowProjectionFixture({
    cfg,
    storePath: "/synthetic/lifecycle-publication.sqlite",
    store: { [sessionKey]: { sessionId: "lifecycle-session", updatedAt: 1, label: "Collector A" } },
  });
  const entered = createDeferredCore();
  const release = createDeferredCore();
  projection.withPreparedExactRows = async (queries, consume) => {
    entered.resolve();
    await release.promise;
    return readPreparedSessionRows(projection, () => true, queries, consume);
  };
  const order: string[] = [];
  const broadcastToConnIds = vi.fn(() => order.push("publication"));
  const handler = createLifecycleEventBroadcastHandler({
    broadcastToConnIds,
    sessionEventSubscribers: { getAll: () => new Set(["viewer"]) },
    getSessionRowProjection: () => projection,
  });
  const producer = new AsyncWorkScope();
  const publication = producer.run(() => handler({ sessionKey, reason: "rename" }));
  onTestFinished(async () => {
    release.resolve();
    await Promise.allSettled([publication]);
    await producer.drain();
    await drainSessionEventPublications(projection);
    projection.dispose();
  });
  await entered.promise;
  const drain = drainSessionEventPublications(projection).then(() => order.push("drained"));
  await producer.drain();
  release.resolve();
  await Promise.all([publication, drain]);
  expect(broadcastToConnIds).toHaveBeenCalledExactlyOnceWith(
    "sessions.changed",
    expect.objectContaining({
      sessionKey,
      reason: "rename",
      session: expect.objectContaining({ sessionId: "lifecycle-session", label: "Collector A" }),
    }),
    new Set(["viewer"]),
    {
      dropIfSlow: true,
      sessionEventSubscriptionKeys: [sessionKey],
      prepareSessionProjection: expect.any(Function),
    },
  );
  expect(order).toEqual(["publication", "drained"]);
});

it("rejects asynchronous prepared consumers", async () => {
  const projection = createSessionRowProjectionFixture({ cfg: {}, store: {} });
  projection.withPreparedExactRows = async (queries, consume) =>
    readPreparedSessionRows(projection, () => true, queries, consume);
  onTestFinished(async () => {
    await drainSessionEventPublications(projection);
    projection.dispose();
    vi.restoreAllMocks();
  });
  const rows = sessionEventPublicationRows(projection);
  await expect(
    rows.withPreparedExactRows(
      () => [],
      async () => undefined,
    ),
  ).rejects.toThrow("Session row read consumers must remain synchronous");
});

it("keeps prepared exact rows and ancestors inside the synchronous publication", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const parentKey = "agent:main:event-parent";
    const childKey = "agent:main:event-child";
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: parentKey },
      { sessionId: "parent", updatedAt: 1, archivedAt: 1 },
    );
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: childKey },
      { sessionId: "child", updatedAt: 1, archivedAt: 1, spawnedBy: parentKey },
    );
    const release = retainSessionListForegroundWork();
    const projection = await createSessionRowProjection({ cfg });
    try {
      await projection.ensureMaterialized();
      expect(projection.materializedCount).toBe(0);
      let retained: SessionRowReadView | undefined;
      const publish = vi.fn((read?: SessionRowReadView) => {
        retained = read;
        const row = read?.describe({ key: childKey, agentId: "main" });
        expect(row?.entry.sessionId).toBe("child");
        expect(
          row && projection.ancestorRows(row, read)?.map((ancestor) => ancestor.entry.sessionId),
        ).toEqual(["parent"]);
      });
      await withPreparedSessionEventRow(projection, childKey, "main", publish);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(() => retained?.describe({ key: childKey, agentId: "main" })).toThrow(
        "no longer active",
      );
    } finally {
      projection.dispose();
      release();
    }
  });
});

it("resolves each requester once per ancestor walk during event publication", async () => {
  await withOpenClawTestState(
    {
      scenario: "minimal",
      env: { OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" },
    },
    async () => {
      const cfg = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const child = "agent:main:subagent:child";
      const parent = "agent:main:parent";
      const swarmParent = "agent:main:swarm";
      for (const sessionKey of [child, parent, swarmParent]) {
        replaceSessionEntrySync(
          { agentId: "main", sessionKey },
          { sessionId: sessionKey, updatedAt: 1 },
        );
      }
      persistRegistryFixture(
        new Map(
          Array.from({ length: 100 }, (_, index) => {
            const runId = `run-${index}`;
            return [
              runId,
              createSubagentStoreRunFixture({
                runId,
                childSessionKey: child,
                requesterSessionKey: parent,
                collect: true,
                swarmRequesterSessionKey: index % 2 ? parent : swarmParent,
              }),
            ];
          }),
        ),
      );
      const release = retainSessionListForegroundWork();
      const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
      const reference = vi.spyOn(records, "parentReference");
      try {
        await projection.ensureMaterialized();
        await withPreparedSessionEventRow(projection, child, "main", () => {});
        await drainSessionEventPublications(projection);
        reference.mockClear();
        const published = vi.fn();
        await withPreparedSessionEventRow(projection, child, "main", (_read, ancestors) => {
          published(ancestors?.map((row) => row.key));
        });
        expect(published).toHaveBeenCalledExactlyOnceWith([parent, swarmParent]);
        expect(reference).toHaveBeenCalledTimes(4);
        expect(reference.mock.calls.map(([, key]) => key)).toEqual([
          parent,
          swarmParent,
          parent,
          swarmParent,
        ]);
      } finally {
        reference.mockRestore();
        await drainSessionEventPublications(projection);
        projection.dispose();
        release();
      }
    },
  );
});
