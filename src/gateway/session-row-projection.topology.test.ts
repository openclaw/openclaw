import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { copyFile, link, rename } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { observeHostDataSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import * as combinedStoreRead from "../config/sessions/combined-store-gateway-read.js";
import { formatSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  deleteSessionEntryLifecycle,
  loadSessionEntry,
  replaceSessionEntrySync,
} from "../config/sessions/session-accessor.js";
import { recordSessionParticipant } from "../config/sessions/session-accessor.sqlite-participants.native.js";
import {
  addSessionMember,
  removeSessionMember,
} from "../config/sessions/session-sharing-store.native.js";
import { resolveSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target.js";
import { sessionStoreLane } from "../config/sessions/session-transcript-worker-resources.js";
import * as history from "../config/sessions/session-transcript-worker-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { retainSqliteDatabaseAdmissionForPath } from "../infra/sqlite-database-admission.js";
import { bindGatewayContextResolver } from "../plugins/runtime/gateway-context-binding.js";
import { registerRpcSource } from "../sessions/session-controller.rpc-sources.js";
import { emitSessionIdentityMutation } from "../sessions/session-lifecycle-events.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { createDeferredCore } from "../shared/deferred.js";
import { readOpenClawAgentDatabaseIdentity } from "../state/openclaw-agent-db-identity.js";
import { registerOpenClawAgentDatabase } from "../state/openclaw-agent-db-registry.js";
import {
  registerOpenClawAgentDatabaseAsyncResource,
  revokeAgentDatabaseResources,
} from "../state/openclaw-agent-db-resources.js";
import {
  openOpenClawAgentDatabase,
  resolveOpenClawAgentSqlitePath,
} from "../state/openclaw-agent-db.js";
import * as stateReads from "../state/openclaw-state-db-readonly.js";
import {
  closeOpenClawStateDatabaseByPathAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { chatHistoryHandlers } from "./server-methods/chat-history-handler.js";
import {
  requestContext,
  sessionReadHandlers,
} from "./server-methods/sessions-read-cache.test-support.js";
import { createTranscriptUpdateBroadcastHandler } from "./server-session-events.js";
import { createLifecycleEventBroadcastHandler } from "./server-session-lifecycle-events.js";
import { createBrowserStopOrder } from "./server/ws-connection/request-start.js";
import { retainSessionListForegroundWork } from "./session-projection-work.js";
import { bindSessionRowProjection } from "./session-row-projection-access.js";
import { createSessionRowProjection } from "./session-row-projection.js";
import {
  createTestProjection,
  seedRow,
  waitForRead,
} from "./session-row-projection.read-fixture.test-support.js";
import { withSessionRowProjectionState } from "./session-row-projection.test-support.js";
import { createRpcSourceForTest } from "./test-helpers.rpc-source.js";

afterEach(() => vi.restoreAllMocks());

function settleHeldRead(
  projection: { dispose(): void },
  release: { resolve(): void },
  pending: Promise<unknown>,
  afterDispose = () => {},
) {
  const settled = Promise.allSettled([pending]);
  return Object.assign(settled, {
    async [Symbol.asyncDispose]() {
      release.resolve();
      await settled;
      projection.dispose();
      afterDispose();
    },
  });
}

function holdStoreRead(afterRead = false) {
  const entered = createDeferredCore();
  const release = createDeferredCore();
  let held = false;
  const pause = async () => {
    if (!held) {
      held = true;
      entered.resolve();
      await release.promise;
    }
  };
  const read = history.withSessionHistoryWorkerDatabases;
  vi.spyOn(history, "withSessionHistoryWorkerDatabases").mockImplementation(
    (targets, consume, lane) =>
      read(
        targets,
        async (owners) => {
          if (!afterRead) {
            await pause();
            return consume(owners);
          }
          return consume(
            owners.map((owner) => ({
              ...owner,
              async readStoreProjection(input) {
                const result = await owner.readStoreProjection(input);
                await pause();
                return result;
              },
            })),
          );
        },
        lane,
      ),
  );
  return { entered, release };
}

it("projects cold rows without scheduling reads for missing parent stores", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const query = { agentId: "main", key: "agent:main:child" };
    seedRow(query, {
      sessionId: "child",
      updatedAt: 1,
      label: "Child",
      parentSessionKey: "agent:retired:parent",
    });
    const run = vi.spyOn(sessionStoreLane.pool, "run");
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    expect(projection.snapshot(query).row?.label).toBe("Child");
    expect(run.mock.calls.map(([, options]) => options?.diagnosticOperation)).not.toContain(
      "session-target-prepare",
    );
  }));

it("publishes archived membership from the entry even when its legacy category column differs", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const scope = { agentId: "main", sessionKey: "agent:main:legacy-archive" };
    replaceSessionEntrySync(scope, {
      sessionId: "legacy-archive",
      updatedAt: 1,
      archivedAt: 1,
      category: "legacy work",
    });
    const database = openOpenClawAgentDatabase(scope);
    database.db
      .prepare("UPDATE session_nodes SET category = NULL WHERE session_key = ?")
      .run(scope.sessionKey);
    addSessionMember(scope, {
      identityId: "archived-viewer",
      addedBy: "owner",
      addedAt: 2,
      access: "suggest",
    });
    recordSessionParticipant(scope, { identity: { type: "agent", id: "main" }, promptedAt: 2 });
    const repaired = { ...scope, sessionKey: "agent:main:repaired" };
    replaceSessionEntrySync(repaired, { sessionId: "old", updatedAt: 1, category: "former" });
    replaceSessionEntrySync(repaired, { sessionId: "repaired", updatedAt: 2, category: "work" });

    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    const query = { agentId: scope.agentId, key: scope.sessionKey };
    expect(projection.membershipPublished).toBe(true);
    expect(projection.sessionGroupTargets().get("legacy work")).toContainEqual({
      agentId: scope.agentId,
      sessionKey: scope.sessionKey,
    });
    expect(projection.sessionGroupTargets().has("former")).toBe(false);
    expect(projection.sessionGroupTargets().get("work")).toContainEqual({
      agentId: repaired.agentId,
      sessionKey: repaired.sessionKey,
    });
    expect(projection.readMembership(query)).toEqual(new Set(["archived-viewer"]));
    expect(projection.memberAccess(database.path, scope.sessionKey, "archived-viewer")).toBe(
      "suggest",
    );
    expect(projection.hasMembership(database.path, scope.sessionKey, "outside-viewer")).toBe(false);
  }));

it.for(["publication", "source", "dispose"] as const)(
  "fences cold store admission across a delayed worker reply: %s",
  (change, { signal }) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const cfg: OpenClawConfig = { agents: { entries: { main: {}, late: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
      const { entered, release } = holdStoreRead(true);
      const scope = { agentId: "late", sessionKey: "agent:late:admission" };
      replaceSessionEntrySync(scope, {
        sessionId: "admission",
        updatedAt: 1,
        label: "Original",
        category: "original",
      });
      addSessionMember(scope, { identityId: "previous-viewer", addedBy: "owner", addedAt: 1 });
      const reading = projection.prepareMembership();
      await using _ = settleHeldRead(projection, release, reading);

      await waitForRead(
        entered.promise,
        reading,
        signal,
        "Cold admission bypassed the worker read",
      );
      const query = { agentId: scope.agentId, key: scope.sessionKey };
      expect(projection.capture(query)).toBeUndefined();
      if (change === "publication") {
        replaceSessionEntrySync(scope, {
          sessionId: "admission",
          updatedAt: 2,
          label: "Current",
          category: "current",
        });
        removeSessionMember(scope, "previous-viewer");
        addSessionMember(scope, {
          identityId: "current-viewer",
          addedBy: "owner",
          addedAt: 2,
          access: "suggest",
        });
        replaceSessionEntrySync(
          { ...scope, sessionKey: "agent:late:created-during-admission" },
          { sessionId: "created-during-admission", updatedAt: 2 },
        );
      } else if (change === "source") {
        const pathname = resolveOpenClawAgentSqlitePath({ ...scope, env: state.env });
        const replacement = `${pathname}.replacement`;
        await copyFile(pathname, replacement);
        await rename(replacement, pathname);
      } else {
        projection.dispose();
      }
      release.resolve();
      if (change === "source") {
        await expect(reading).rejects.toThrow(/identity changed/);
        expect(projection.capture(query)).toBeUndefined();
      } else {
        await reading;
        if (change === "publication") {
          await projection.ensureMaterialized();
          expect(projection.snapshot(query).row?.label).toBe("Current");
          expect(projection.readMembership(query)).toEqual(new Set(["current-viewer"]));
          expect(projection.sessionGroupTargets().has("original")).toBe(false);
          expect(projection.sessionGroupTargets().get("current")).toContainEqual({
            agentId: scope.agentId,
            sessionKey: scope.sessionKey,
          });
          expect(
            projection.capture({ agentId: "late", key: "agent:late:created-during-admission" }),
          ).toBeDefined();
        } else {
          expect(projection.capture(query)).toBeUndefined();
        }
      }
    }),
);

it("reconciles a resident reset while a topology store snapshot awaits its worker", ({ signal }) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const database = openOpenClawAgentDatabase({ agentId: "main" });
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:topology-reset",
      storePath: database.path,
    };
    const entry = {
      sessionId: "topology-reset",
      lifecycleRevision: "original",
      updatedAt: 1,
      label: "Retained",
    };
    replaceSessionEntrySync(scope, entry);
    const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
    await projection.ensureMaterialized();
    const publishedEntry = { ...entry, updatedAt: 2, label: "Published metadata" };
    replaceSessionEntrySync(scope, publishedEntry);
    const identity = readOpenClawAgentDatabaseIdentity(database).identity;
    const { entered, release } = holdStoreRead();
    sessionChanges.emit({ all: true, scope: "stores" });
    const pending = projection.prepareMembership();
    await using _ = settleHeldRead(projection, release, pending);

    await waitForRead(entered.promise, pending, signal, "Topology bypassed its store worker");
    const query = { agentId: scope.agentId, key: scope.sessionKey };
    const captured = projection.capture(query);
    expect(captured?.entry).toMatchObject(publishedEntry);
    expect(captured?.publishedSource?.identity).toBe(identity);
    expect(projection.isCurrent(captured!)).toBe(true);
    emitSessionIdentityMutation({
      kind: "reset",
      agentId: scope.agentId,
      databaseIdentity: identity,
      previous: { sessionId: entry.sessionId, sessionKeys: [scope.sessionKey] },
      current: { sessionId: entry.sessionId, sessionKeys: [scope.sessionKey] },
    });
    const invalidated = projection.capture(query);
    expect(invalidated).toBeDefined();
    expect(invalidated?.generation).not.toBe(captured?.generation);
    expect([
      invalidated?.entry,
      invalidated?.storedEntry,
      invalidated?.retainedDatabaseFacts,
      invalidated?.pendingDatabaseFacts,
    ]).toEqual([undefined, undefined, undefined, undefined]);
    expect(projection.isCurrent(captured!)).toBe(false);
    release.resolve();
    await pending;
    await projection.ensureMaterialized();
    expect(projection.snapshot(query).row).toMatchObject({
      sessionId: entry.sessionId,
      label: publishedEntry.label,
    });
    expect(projection.isCurrent(captured!)).toBe(false);
  }));

function holdTopologyRead() {
  const entered = createDeferredCore();
  const release = createDeferredCore();
  const originalRead = stateReads.executeExistingOpenClawStateRead;
  let held = false;
  vi.spyOn(stateReads, "executeExistingOpenClawStateRead").mockImplementation(async (...args) => {
    const reply = await originalRead(...args);
    if (args[1].type === "agentDatabaseDeletion.snapshot" && !held) {
      held = true;
      entered.resolve();
      await release.promise;
    }
    return reply;
  });
  return { entered, release };
}

it("publishes topology and membership reads while row publications continue", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    for (let index = 0; index < 30; index++) {
      seedRow(`agent:main:seed-${index}`, { sessionId: `seed-${index}`, updatedAt: 1 });
    }
    const delay = () => sleep(25);
    const prepareStores = combinedStoreRead.prepareCombinedSessionStoreForGatewayAsync;
    vi.spyOn(combinedStoreRead, "prepareCombinedSessionStoreForGatewayAsync").mockImplementation(
      async (...args) => {
        await delay();
        return prepareStores(...args);
      },
    );
    const read = history.withSessionHistoryWorkerDatabases;
    vi.spyOn(history, "withSessionHistoryWorkerDatabases").mockImplementation(
      (targets, consume, lane) =>
        read(
          targets,
          (owners) =>
            consume(
              owners.map((owner) => ({
                ...owner,
                async readMembershipFacts(input) {
                  await delay();
                  return owner.readMembershipFacts(input);
                },
              })),
            ),
          lane,
        ),
    );
    let writes = 0;
    const write = () => {
      writes++;
      seedRow("agent:main:seed-0", { sessionId: "seed-0", updatedAt: 1, label: `tick-${writes}` });
      if (writes === 3) {
        seedRow("agent:main:created-during-read", { sessionId: "created", updatedAt: 2 });
      }
    };
    const writer = setInterval(write, 5);
    const withinBound = async <T>(pending: Promise<T>) => {
      const deadline = new AbortController();
      try {
        return await Promise.race([
          pending.then((value) => ({ writesAfter: writes, value })),
          sleep(5_000, undefined, { signal: deadline.signal }).then(() => {
            throw new Error("projection read livelocked");
          }),
        ]);
      } finally {
        deadline.abort();
      }
    };
    let projection: Awaited<ReturnType<typeof createSessionRowProjection>> | undefined;
    try {
      projection = (await withinBound(createSessionRowProjection({ cfg, modelCatalog: [] }))).value;
      const active = projection;
      const context = bindSessionRowProjection(requestContext(cfg), () => active);
      const listed = vi.fn();
      const writesBefore = writes;
      sessionChanges.emit({ all: true, scope: "stores" });
      const prepared = await withinBound(
        Promise.all([
          active.prepareSelection(),
          active.prepareMembership(),
          sessionReadHandlers["sessions.list"]!({
            req: { type: "req", id: "livelock", method: "sessions.list" },
            params: {},
            context,
            client: null,
            isWebchatConnect: () => false,
            respond: listed,
          }),
        ]),
      );
      expect(prepared.writesAfter).toBeGreaterThan(writesBefore);
      expect(listed).toHaveBeenCalledWith(true, expect.objectContaining({ count: 31 }));
    } finally {
      clearInterval(writer);
    }
    try {
      await projection.ensureMaterialized();
      expect(projection.snapshot({ agentId: "main", key: "agent:main:seed-0" }).row?.label).toBe(
        `tick-${writes}`,
      );
      expect(
        projection.capture({ agentId: "main", key: "agent:main:created-during-read" }),
      ).toBeDefined();
    } finally {
      projection.dispose();
    }
  }));

it("serves sessions.list while every worker read is slower than one row's writes", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    for (let index = 0; index < 5; index++) {
      seedRow(`agent:main:seed-${index}`, { sessionId: `seed-${index}`, updatedAt: 1 });
    }
    const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
    await projection.ensureMaterialized();
    const delay = () => sleep(25);
    const prepareStores = combinedStoreRead.prepareCombinedSessionStoreForGatewayAsync;
    vi.spyOn(combinedStoreRead, "prepareCombinedSessionStoreForGatewayAsync").mockImplementation(
      async (...args) => {
        await delay();
        return prepareStores(...args);
      },
    );
    const read = history.withSessionHistoryWorkerDatabases;
    vi.spyOn(history, "withSessionHistoryWorkerDatabases").mockImplementation(
      (targets, consume, lane) =>
        read(
          targets,
          (owners) =>
            consume(
              owners.map((owner) => ({
                ...owner,
                async readMembershipFacts(input) {
                  await delay();
                  return owner.readMembershipFacts(input);
                },
                async readRowFacts(input) {
                  await delay();
                  return owner.readRowFacts(input);
                },
              })),
            ),
          lane,
        ),
    );
    let writes = 0;
    const writer = setInterval(() => {
      writes++;
      seedRow("agent:main:seed-0", { sessionId: "seed-0", updatedAt: 1, label: `tick-${writes}` });
    }, 5);
    const context = bindSessionRowProjection(requestContext(cfg), () => projection);
    const list = async (id: string) => {
      const respond = vi.fn();
      await sessionReadHandlers["sessions.list"]!({
        req: { type: "req", id, method: "sessions.list" },
        params: {},
        context,
        client: null,
        isWebchatConnect: () => false,
        respond,
      });
      return respond.mock.calls[0] as [
        boolean,
        { sessions: Array<{ key: string; label?: string }> },
      ];
    };
    try {
      await sleep(30);
      sessionChanges.emit({ all: true, scope: "stores" });
      const deadline = new AbortController();
      const writesBefore = writes;
      const listed = await Promise.race([
        list("busy"),
        sleep(5_000, undefined, { signal: deadline.signal }).then(() => {
          throw new Error("sessions.list waited for a changing row to settle");
        }),
      ]).finally(() => deadline.abort());
      expect(writes).toBeGreaterThan(writesBefore);
      expect(listed[0]).toBe(true);
      expect(listed[1].sessions).toHaveLength(5);
    } finally {
      clearInterval(writer);
    }
    try {
      const [ok, result] = await list("after");
      expect(ok).toBe(true);
      expect(result.sessions.find((row) => row.key === "agent:main:seed-0")?.label).toBe(
        `tick-${writes}`,
      );
    } finally {
      projection.dispose();
    }
  }));

it("refuses sessions.list retryably when a new store's first read never completes", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    let cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const projection = await createSessionRowProjection({
      cfg,
      getConfig: () => cfg,
      modelCatalog: [],
    });
    const entered = createDeferredCore();
    const read = history.withSessionHistoryWorkerDatabases;
    vi.spyOn(history, "withSessionHistoryWorkerDatabases").mockImplementation(
      (targets, consume, lane) =>
        read(
          targets,
          (owners) =>
            consume(
              owners.map((owner) => ({
                ...owner,
                readMembershipFacts() {
                  entered.resolve();
                  return new Promise<never>(() => {});
                },
              })),
            ),
          lane,
        ),
    );
    const storePath = path.join(state.root, "cold.sqlite");
    cfg = { ...cfg, session: { store: storePath } };
    setRuntimeConfigSnapshot(cfg);
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: "agent:main:cold", storePath },
      { sessionId: "cold", updatedAt: 1 },
    );
    sessionChanges.emit({ all: true, scope: "config" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const respond = vi.fn();
      const listed = Promise.resolve(
        sessionReadHandlers["sessions.list"]!({
          req: { type: "req", id: "cold", method: "sessions.list" },
          params: {},
          context: bindSessionRowProjection(requestContext(cfg), () => projection),
          client: null,
          isWebchatConnect: () => false,
          respond,
        }),
      );
      const outcome = listed.then(
        () => undefined,
        (error: unknown) => error,
      );
      await entered.promise;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await outcome).toMatchObject({ code: "UNAVAILABLE", retryable: true });
      expect(respond).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      projection.dispose();
    }
  }));

it("publishes an initially unseen retired-agent event from its default store", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = {
      agents: { entries: { main: {} } },
      session: { store: path.join(state.root, "configured", "{agentId}", "sessions.json") },
    };
    setRuntimeConfigSnapshot(cfg);
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    const query = { agentId: "retired", key: "agent:retired:original" };
    const storePath = resolveSessionStorePathCore(undefined, {
      agentId: query.agentId,
      env: state.env,
    });
    replaceSessionEntrySync(
      { agentId: query.agentId, sessionKey: query.key, storePath },
      { sessionId: "retired-original", updatedAt: 1 },
    );
    sessionChanges.emit({ all: true, scope: "stores" });
    expect(projection.capture(query)).toBeUndefined();
    const broadcastToConnIds = vi.fn();
    await createLifecycleEventBroadcastHandler({
      broadcastToConnIds,
      sessionEventSubscribers: { getAll: () => new Set(["subscriber"]) },
      getSessionRowProjection: () => projection,
    })({ agentId: query.agentId, sessionKey: query.key, reason: "reactivated" });
    expect(projection.selectEntries(query).map((row) => row.entry.sessionId)).toEqual([
      "retired-original",
    ]);
    expect(broadcastToConnIds).toHaveBeenCalledWith(
      "sessions.changed",
      expect.objectContaining({
        sessionKey: query.key,
        reason: "updated",
        session: expect.objectContaining({ sessionId: "retired-original" }),
      }),
      new Set(["subscriber"]),
      expect.anything(),
    );
  }));

it("admits a committed update without host SQL while a marker awaits prepared membership", ({
  signal,
}) =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = { agents: { entries: { main: {}, late: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const known = { agentId: "main", sessionKey: "agent:main:known" };
    const knownEntry = { sessionId: "known", lifecycleRevision: "known-original", updatedAt: 1 };
    replaceSessionEntrySync(known, knownEntry);
    const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
    await projection.ensureMaterialized();
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const prepareMembership = projection.prepareMembership.bind(projection);
    vi.spyOn(projection, "prepareMembership").mockImplementation(async () => {
      await prepareMembership();
      entered.resolve();
      await release.promise;
    });
    const markerScope = {
      agentId: "late",
      sessionKey: "agent:late:marker",
      sessionId: "marker",
      storePath: resolveSessionStorePathCore(undefined, { agentId: "late", env: state.env }),
    };
    replaceSessionEntrySync(markerScope, { sessionId: markerScope.sessionId, updatedAt: 1 });
    sessionChanges.emit({ all: true, scope: "stores" });
    expect(projection.findBySessionId(markerScope)).toEqual([]);
    const broadcastToConnIds = vi.fn();
    const handler = createTranscriptUpdateBroadcastHandler({
      broadcastToConnIds,
      sessionEventSubscribers: { getAll: () => new Set(["subscriber"]) },
      sessionMessageSubscribers: { get: () => new Set<string>() },
      getSessionRowProjection: () => projection,
    });
    const marker = handler({
      sessionFile: formatSqliteSessionFileMarker(markerScope),
      message: { role: "assistant", content: "marker" },
      messageSeq: 1,
    });
    const tasks = [marker];
    const settled = Promise.allSettled(tasks);
    try {
      await waitForRead(entered.promise, marker, signal, "Marker membership did not prepare");
      expect(projection.needsMembershipPreparation()).toBe(false);
      sessionChanges.emit({ all: true, scope: "catalog" });
      expect(projection.dirtyRowCount).toBeGreaterThan(0);
      const sql = observeHostDataSql();
      try {
        tasks.push(
          handler({
            target: {
              ...known,
              sessionId: knownEntry.sessionId,
              storePath: resolveSessionStorePathCore(undefined, {
                agentId: known.agentId,
                env: state.env,
              }),
            },
            lifecycleRevision: knownEntry.lifecycleRevision,
            message: { role: "assistant", content: "committed" },
            messageSeq: 1,
          }),
        );
        expect(sql.queries).toEqual([]);
      } finally {
        sql.restore();
      }
      release.resolve();
      await Promise.all(tasks);
      expect(broadcastToConnIds.mock.calls).toHaveLength(2);
      expect(
        broadcastToConnIds.mock.calls
          .filter(([name]) => name === "session.message")
          .map(([, payload]) => payload.sessionKey),
      ).toEqual(["agent:main:known"]);
      const markerNotice = broadcastToConnIds.mock.calls.find(
        ([name, payload]) =>
          name === "sessions.changed" && payload.sessionKey === "agent:late:marker",
      );
      expect(markerNotice?.[1]).toMatchObject({ sessionId: "marker", phase: "message" });
      expect(markerNotice?.[1]).not.toHaveProperty("message");
      expect(markerNotice?.[3]).toMatchObject({ prepareSessionProjection: expect.any(Function) });
    } finally {
      release.resolve();
      await Promise.allSettled(tasks);
      await settled;
      projection.dispose();
    }
  }));

it.for([
  { kind: "lifecycle", change: "same-id-reset" },
  { kind: "lifecycle", change: "delete" },
  { kind: "lifecycle", change: "dispose" },
  { kind: "marker", change: "same-id-reset" },
  { kind: "marker", change: "dispose" },
  { kind: "marker", change: "alias-reset" },
] as const)(
  "refreshes current facts without retargeting unknown $kind payloads across $change",
  ({ kind, change }, { signal }) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      let cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const projection = await createSessionRowProjection({
        cfg,
        getConfig: () => cfg,
        modelCatalog: [],
      });
      const { entered, release } = holdTopologyRead();
      const storePath = path.join(state.root, "deferred-events.sqlite");
      cfg = { ...cfg, session: { store: storePath } };
      setRuntimeConfigSnapshot(cfg);
      const query = { agentId: "main", key: "agent:main:deferred-event" };
      const scope = { agentId: query.agentId, sessionKey: query.key, storePath };
      const entry = {
        sessionId: "event-original",
        lifecycleRevision: "original",
        updatedAt: 1,
        label: "Current row",
      };
      replaceSessionEntrySync(scope, entry);
      let alias: string | undefined;
      if (change === "alias-reset") {
        const target = resolveSqliteTargetFromSessionStorePath(storePath, {
          agentId: query.agentId,
        });
        const aliasDirectory = path.join(state.root, "source-alias");
        symlinkSync(
          path.dirname(target.path),
          aliasDirectory,
          process.platform === "win32" ? "junction" : "dir",
        );
        alias = path.join(aliasDirectory, path.basename(target.path));
        openOpenClawAgentDatabase({ agentId: query.agentId, path: alias });
      }
      sessionChanges.emit({ all: true, scope: "config" });
      expect(projection.capture(query)).toBeUndefined();
      const broadcastToConnIds = vi.fn();
      const params = {
        broadcastToConnIds,
        sessionEventSubscribers: { getAll: () => new Set(["subscriber"]) },
        sessionMessageSubscribers: { get: () => new Set<string>() },
        getSessionRowProjection: () => projection,
      };
      const pending =
        kind === "lifecycle"
          ? createLifecycleEventBroadcastHandler(params)({
              sessionKey: query.key,
              agentId: query.agentId,
              reason: "swarm-note",
              swarmGroupId: "old-swarm",
              kind: "log",
              text: "Original private note",
              label: "Old event label",
              displayName: "Old event display",
              parentSessionKey: "agent:main:old-parent",
            })
          : createTranscriptUpdateBroadcastHandler(params)({
              sessionFile: formatSqliteSessionFileMarker({ ...scope, sessionId: entry.sessionId }),
              message: { role: "assistant", content: [{ type: "text", text: "Original event" }] },
              messageSeq: 1,
            });
      await using settled = settleHeldRead(projection, release, pending);

      await waitForRead(entered.promise, pending, signal, "Event did not await original topology");
      if (change === "same-id-reset") {
        const next = {
          ...entry,
          sessionId: entry.sessionId,
          lifecycleRevision: "replacement",
          updatedAt: 2,
          label: "Replacement row",
        };
        replaceSessionEntrySync(scope, next);
        expect(loadSessionEntry(scope)).toMatchObject(next);
      } else if (change === "delete") {
        await deleteSessionEntryLifecycle({
          agentId: query.agentId,
          storePath,
          archiveTranscript: false,
          target: { canonicalKey: query.key, storeKeys: [query.key] },
        });
        expect(loadSessionEntry(scope)).toBeUndefined();
      } else if (change === "dispose") {
        projection.dispose();
      } else if (change === "alias-reset") {
        expect(alias).toBeDefined();
        replaceSessionEntrySync(
          { ...scope, storePath: alias },
          {
            ...entry,
            lifecycleRevision: "alias-reset",
            updatedAt: 2,
            label: "Replacement row",
          },
        );
      }
      release.resolve();
      if (change === "dispose" || change === "delete") {
        await settled;
        expect(broadcastToConnIds).not.toHaveBeenCalled();
      } else {
        await pending;
        expect(broadcastToConnIds).toHaveBeenCalledExactlyOnceWith(
          "sessions.changed",
          expect.objectContaining({
            sessionKey: query.key,
            sessionId: "event-original",
            label: "Replacement row",
            session: expect.objectContaining({
              lifecycleRevision: change === "alias-reset" ? "alias-reset" : "replacement",
            }),
            ...(kind === "lifecycle" ? { reason: "updated" } : { phase: "message" }),
          }),
          new Set(["subscriber"]),
          expect.objectContaining({ prepareSessionProjection: expect.any(Function) }),
        );
        const payload = broadcastToConnIds.mock.calls[0]?.[1];
        expect(payload).not.toHaveProperty("message");
        expect(JSON.stringify(payload)).not.toContain('"swarmGroupId":');
        expect(payload).not.toHaveProperty("text");
        expect(payload.displayName).not.toBe("Old event display");
        expect(payload.parentSessionKey).not.toBe("agent:main:old-parent");
      }
    }),
);

it.for(["dispose", "source", "owner close"] as const)(
  "does not publish a topology snapshot after its %s changes while reading",
  (change, { signal }) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const cfg: OpenClawConfig = {
        agents: { entries: { main: { identity: { name: "Original" } } } },
      };
      const query = { agentId: "main", key: "agent:main:topology" };
      seedRow(query, { sessionId: "topology", updatedAt: 1 });
      const releaseForeground = retainSessionListForegroundWork();
      const projection = await createSessionRowProjection({
        cfg,
        getConfig: () => cfg,
        modelCatalog: [],
      });
      const verifiedDatabase =
        change === "owner close" ? openOpenClawStateDatabase({ env: state.env }) : undefined;
      const { entered, release } = holdTopologyRead();
      const captured = projection.capture(query);
      sessionChanges.emit({ all: true, scope: "stores" });
      const pending = projection.prepareMembership();
      await using settled = settleHeldRead(projection, release, pending, releaseForeground);

      await waitForRead(
        entered.promise,
        pending,
        signal,
        "Topology snapshot did not reach its owner",
      );
      expect(projection.capture(query)).toBe(captured);
      if (change === "dispose") {
        projection.dispose();
      } else if (change === "owner close") {
        await closeOpenClawStateDatabaseByPathAsync(verifiedDatabase!.path);
        expect(verifiedDatabase!.db.isOpen).toBe(false);
      } else {
        const database = openOpenClawStateDatabase({ env: state.env });
        await closeOpenClawStateDatabaseByPathAsync(database.path);
        const replacement = `${database.path}.replacement`;
        await copyFile(database.path, replacement);
        await rename(replacement, database.path);
        openOpenClawStateDatabase({ env: state.env });
      }
      release.resolve();
      if (change === "source" || change === "owner close") {
        expect(await settled).toEqual([{ status: "rejected", reason: expect.any(Error) }]);
        if (change === "owner close") {
          await expect(projection.prepareMembership()).resolves.toBeUndefined();
          await projection.prepareSelection();
          expect(projection.selectEntries(query).map((row) => row.entry.sessionId)).toEqual([
            "topology",
          ]);
        } else {
          await expect(projection.prepareMembership()).rejects.toThrow();
          const successor = await createSessionRowProjection({ cfg, modelCatalog: [] });
          try {
            await successor.prepareMembership();
            await successor.prepareSelection();
            expect(successor.selectEntries(query).map((row) => row.entry.sessionId)).toEqual([
              "topology",
            ]);
          } finally {
            successor.dispose();
          }
        }
      } else {
        expect(await settled).toEqual([{ status: "fulfilled", value: undefined }]);
        expect(projection.capture(query)).toBeUndefined();
        expect(projection.selectEntries()).toEqual([]);
      }
    }),
);

it.for(["chat.startup", "sessions.resolve"] as const)(
  "revalidates request authority after %s topology readiness",
  (method, { signal }) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = { agents: { entries: { main: {} } } };
      const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
      const context = bindSessionRowProjection(requestContext(cfg), () => projection);
      const { entered, release } = holdTopologyRead();
      const releaseForeground = retainSessionListForegroundWork();
      sessionChanges.emit({ all: true, scope: "stores" });
      const respond = vi.fn();
      const revoked = new Error("Original request authority ended");
      let active = true;
      const handler =
        method === "chat.startup" ? chatHistoryHandlers[method]! : sessionReadHandlers[method]!;
      const pending = Promise.resolve(
        handler({
          req: { type: "req", id: "topology-authority", method },
          params:
            method === "chat.startup"
              ? { shortId: "87654321", agentId: "main" }
              : { key: "agent:main:missing" },
          client: null,
          context,
          respond,
          isWebchatConnect: () => false,
          sessionMutationAuthorization: {
            assertCurrent() {
              if (!active) {
                throw revoked;
              }
            },
            assertTargetCurrent() {},
          },
        }),
      );
      await using settled = settleHeldRead(projection, release, pending, releaseForeground);

      await waitForRead(
        entered.promise,
        pending,
        signal,
        "Request did not await topology readiness",
      );
      active = false;
      release.resolve();
      expect(await settled).toEqual([{ status: "rejected", reason: revoked }]);
      expect(respond).not.toHaveBeenCalled();
    }),
);

it("asks to retry while another agent's database closes, then opens both agents' chats", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg: OpenClawConfig = { agents: { entries: { main: {}, helper: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const keys = ["agent:main:notes", "agent:helper:main"];
    seedRow(keys[0]!, { sessionId: "notes", updatedAt: 1 });
    seedRow({ agentId: "helper", key: keys[1]! }, { sessionId: "new", updatedAt: 1 });
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    const context = bindSessionRowProjection(requestContext(cfg), () => projection);
    const helper = {
      agentId: "helper",
      path: resolveOpenClawAgentSqlitePath({ agentId: "helper" }),
    };
    const closed = createDeferredCore();
    const unregister = registerOpenClawAgentDatabaseAsyncResource({
      ...helper,
      revoke() {},
      close: () => closed.promise,
    });
    const closing = Promise.all(revokeAgentDatabaseResources(helper));
    const respond = vi.fn();
    const resolve = async (key: string) =>
      await sessionReadHandlers["sessions.resolve"]!({
        req: { type: "req", id: "closing-sibling", method: "sessions.resolve" },
        params: { key },
        client: null,
        context,
        respond,
        isWebchatConnect: () => false,
      });
    try {
      sessionChanges.emit({ all: true, scope: "stores" });
      await expect(resolve(keys[0]!)).rejects.toMatchObject({ retryable: true });
      expect(respond).not.toHaveBeenCalled();
      closed.resolve();
      await closing;
      for (const key of keys) {
        await resolve(key);
        expect(respond).toHaveBeenLastCalledWith(
          true,
          expect.objectContaining({ ok: true, key }),
          undefined,
        );
      }
    } finally {
      closed.resolve();
      await closing;
      unregister();
    }
  }));

it("keeps sentinel children in their physical store after a primary update", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg = {
      agents: { entries: { main: {} } },
      session: { scope: "global" as const },
    };
    const primary = resolveOpenClawAgentSqlitePath({ agentId: "main" });
    const secondary = state.statePath("secondary.sqlite");
    for (const storePath of [primary, secondary]) {
      replaceSessionEntrySync(
        { agentId: "main", storePath, sessionKey: "global" },
        { sessionId: storePath === primary ? "primary" : "secondary", updatedAt: Date.now() },
      );
      registerOpenClawAgentDatabase({ agentId: "main", path: storePath });
    }
    using projection = await createTestProjection({ cfg });
    const query = { agentId: "main", key: "global" };
    const snapshot = (storePath?: string) => projection.snapshot({ ...query, storePath }).row;
    await projection.ensureMaterialized();
    const selected = projection.describe(query)!;
    replaceSessionEntrySync(
      { ...selected.storeTarget, sessionKey: "global" },
      { ...selected.entry, label: "updated" },
    );
    await projection.ensureMaterialized();
    expect(snapshot()).toMatchObject({ sessionId: selected.entry.sessionId, label: "updated" });
    const childKey = "agent:main:qualified-child";
    replaceSessionEntrySync(
      { ...selected.storeTarget, sessionKey: childKey },
      {
        sessionId: "qualified-child",
        updatedAt: Date.now(),
        parentSessionKey: "global",
      },
    );
    await projection.ensureMaterialized();
    expect(snapshot(selected.storeTarget.storePath)?.childSessions).toEqual([childKey]);
    const otherPath = selected.storeTarget.storePath === primary ? secondary : primary;
    expect(snapshot(otherPath)?.childSessions).toBeUndefined();
  }));

it("reads an agentDir row through another spelling of its database file (#201423)", () =>
  withSessionRowProjectionState(async (create, state) => {
    const agentDir = state.statePath("agents", "Worker", "agent");
    mkdirSync(agentDir, { recursive: true });
    if (!existsSync(state.statePath("agents", "worker"))) {
      symlinkSync(
        path.dirname(agentDir),
        state.statePath("agents", "worker"),
        process.platform === "win32" ? "junction" : "dir",
      );
    }
    const cfg: OpenClawConfig = { agents: { entries: { main: {}, worker: { agentDir } } } };
    setRuntimeConfigSnapshot(cfg);
    const query = {
      agentId: "worker",
      key: "agent:worker:subagent:child",
      storePath: resolveSessionStorePathCore(undefined, { agentId: "worker", env: state.env }),
    };
    replaceSessionEntrySync(
      { agentId: query.agentId, sessionKey: query.key, storePath: query.storePath },
      { sessionId: "child-id", updatedAt: 1 },
    );
    registerOpenClawAgentDatabase({
      agentId: "worker",
      path: path.join(agentDir, "openclaw-agent.sqlite"),
    });
    const projection = await create({ cfg, modelCatalog: [] });
    await projection.ensureMaterialized();
    expect(projection.readCapabilityEntry(query)?.entry?.sessionId).toBe("child-id");
  }));

it.each(["sessions.json", "history.json"])(
  "orders custom global queues by their selected database: %s",
  (basename) =>
    withSessionRowProjectionState(async (create, state, cleanup) => {
      const cfg: OpenClawConfig = {
        agents: { entries: { main: {}, work: {} } },
        session: { scope: "global", store: `stores/{agentId}/${basename}` },
      };
      const retain = (pathname: string) => {
        const admission = retainSqliteDatabaseAdmissionForPath(pathname);
        if (!admission) {
          throw new Error("Expected a retained session database");
        }
        cleanup.defer(admission.release);
        return admission.identity;
      };
      const seed = (agentId: string) => {
        const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId });
        replaceSessionEntrySync(
          { agentId, sessionKey: "global", storePath },
          { sessionId: agentId, updatedAt: 1 },
        );
        const selected = resolveSqliteTargetFromSessionStorePath(storePath, { agentId }).path;
        return retain(selected);
      };
      const main = seed("main");
      const work = seed("work");
      expect(work.key).not.toBe(main.key);
      expect(work.canonicalPath).toMatch(/\.work\.sqlite$/);
      const projection = await create({ cfg, modelCatalog: [] });
      const gateway = () => context;
      const context = bindSessionRowProjection(requestContext(cfg), () => projection);
      const runId = "selected-work";
      const source = createRpcSourceForTest(
        {},
        {
          runId,
          agentId: "work",
          sessionKey: "global",
          storeScope: resolveSessionStorePathCore(cfg.session?.store, { agentId: "work" }),
          storePath: work.canonicalPath,
        },
      );
      bindGatewayContextResolver(source.input, gateway);
      registerRpcSource(runId, source);
      const waits = (
        config: OpenClawConfig,
        stopping: Record<string, unknown>,
        clearing = "main",
      ) => {
        const order = createBrowserStopOrder();
        const receive = (params: Record<string, unknown>) =>
          order(100, { method: "sessions.abort", params }, true, () => config, gateway);
        const clear = receive({ key: "global", agentId: clearing, clearQueued: true });
        clear?.onStart?.();
        const stop = receive(stopping);
        expect(stop).not.toBeNull();
        return stop?.waiting?.() ?? false;
      };
      const key = { key: "global", agentId: "work" };
      expect(waits(cfg, key)).toBe(false);
      expect(waits({ ...cfg }, key)).toBe(true);
      expect(waits(cfg, { runId })).toBe(false);
      expect(waits(cfg, { ...key, runId })).toBe(false);
      expect(waits(cfg, { agentId: "work", runId })).toBe(false);
      expect(waits(cfg, { key: "agent:work:main", runId }, "work")).toBe(true);
      expect(waits(cfg, { agentId: "main", runId })).toBe(true);
      expect(waits(cfg, { ...key, runId: "missing" })).toBe(true);
      for (const shared of [false, true]) {
        const name = shared ? "shared.sqlite" : "separate.sqlite";
        const config = { ...cfg, session: { ...cfg.session, store: `stores/{agentId}/${name}` } };
        for (const [agentId, owner] of [
          ["main", main],
          ["work", shared ? main : work],
        ] as const) {
          const locator = state.statePath("stores", agentId, name);
          await link(owner.canonicalPath, locator);
          expect(retain(locator).key).toBe(owner.key);
        }
        expect(waits(config, key)).toBe(shared);
      }
    }),
);
