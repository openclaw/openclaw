import { performance } from "node:perf_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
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
  "lets I/O progress through a ready burst (publication cost %i ms)",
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
    projection.withPreparedExactRows = async (queries, consume) => {
      preparations++;
      if (queries(cfg)[0]?.key === keys[0]) {
        await held.promise;
      }
      return readPreparedSessionRows(projection, () => true, queries, consume);
    };
    const monitor = createMainThreadStallMonitor();
    const tasks = new Set<string | undefined>();
    const published: string[] = [];
    const labels = new Map<string, string | undefined>();
    let atIo = -1;
    setImmediate(() => {
      atIo = published.length;
      projection.setEntry(yieldedKey, {
        sessionId: yieldedKey,
        updatedAt: 2,
        label: "after yield",
      });
    });
    const work = keys.map((key) =>
      withPreparedSessionEventRow(projection, key, "main", () => {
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

it.each(["agent.input.settled", "background-processes", "run-capacity", "subagent-status"])(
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
    await expect(handler({ sessionKey, reason })).rejects.toBe(error);
    expect(prepare).toHaveBeenCalledOnce();
    expect(broadcastToConnIds).toHaveBeenCalledExactlyOnceWith(
      "sessions.changed",
      { agentId: "main", sessionKey, reason, ts: expect.any(Number) },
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
  await nextTurn();
  expect(ready).toHaveBeenCalledOnce();
  await unrelated;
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
