import { isMainThread } from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { publishSubagentRunChanges } from "../agents/subagents/registry/subagent-registry-publication.js";
import { persistRegistryFixture } from "../agents/subagents/registry/subagent-registry-state.fixture.test-support.js";
import {
  clearSubagentRunsReadCacheForTest,
  getSubagentSessionListReadSnapshotIdentity,
  prepareSubagentSessionListReadCache,
} from "../agents/subagents/registry/subagent-registry-state.js";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import { loadSessionEntry, replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import { readPreparedSessionEntryChange } from "../config/sessions/session-accessor.sqlite-entry-cache-publication.js";
import { applySessionEntryExactReplacements } from "../config/sessions/session-accessor.sqlite-replacement-projection.js";
import { onSessionIdentityMutation } from "../sessions/session-lifecycle-events.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import * as stateReads from "../state/openclaw-state-db-readonly.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { sessionMutationHandlers } from "./server-methods/sessions-mutations.js";
import type { RespondFn } from "./server-methods/types.js";
import { makeGatewayClient } from "./server-request-context.test-support.js";
import * as projectionWork from "./session-projection-work.js";
import { bindSessionRowProjection } from "./session-row-projection-access.js";
import * as materialization from "./session-row-projection-materialize.js";
import { writeRow } from "./session-row-projection-read-fixtures.test-support.js";
import {
  createTestProjection,
  holdForeground,
  holdSubagentExecution,
  watchRowFacts as observeRowFacts,
} from "./session-row-projection.read-fixture.test-support.js";
import { listProjectedSessions } from "./session-utils-list.js";
import * as rowProjection from "./session-utils-projection.js";

afterEach(() => {
  vi.restoreAllMocks();
  subagentRuns.clear();
});

const cfg = { agents: { entries: { main: {} } } };
function withRegistryState(run: () => Promise<void>) {
  return withOpenClawTestState(
    { scenario: "minimal", env: { OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" } },
    run,
  );
}

it("joins a disposed projection after its database scope closes", async () => {
  await withRegistryState(async () => {
    setRuntimeConfigSnapshot(cfg);
    clearSubagentRunsReadCacheForTest();
    const maintenance = createOpenClawDatabaseMaintenanceScope();
    try {
      using projection = await maintenance.run(async () => {
        const value = await createTestProjection({ cfg, modelCatalog: [] });
        await value.ensureMaterialized();
        expect(value.needsMaterialization).toBe(false);
        return value;
      });
      await maintenance.close();
      projection.dispose();
      await projection.ensureMaterialized();
      expect(projection.needsMaterialization).toBe(false);
    } finally {
      await maintenance.close();
    }
  });
});

it("settles a registry revision after persisting an already absent run", async () => {
  await withRegistryState(async () => {
    setRuntimeConfigSnapshot(cfg);
    clearSubagentRunsReadCacheForTest();
    const target = { agentId: "main", sessionKey: "agent:main:registry-revision" };
    replaceSessionEntrySync(target, { sessionId: "registry-revision", updatedAt: 1 });
    const createDrain = projectionWork.createSessionProjectionDrain;
    let remainingRefreshes: number | undefined;
    vi.spyOn(projectionWork, "createSessionProjectionDrain").mockImplementation((owner) =>
      createDrain({
        ...owner,
        refresh: () => {
          // A regressed microtask loop would starve Vitest's own timeout.
          if (remainingRefreshes !== undefined && remainingRefreshes-- === 0) {
            throw new Error("Session projection did not settle the registry revision");
          }
          return owner.refresh();
        },
      }),
    );
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    using _ = holdForeground();
    await projection.ensureMaterialized();
    expect(projection.needsMaterialization).toBe(false);
    persistRegistryFixture(subagentRuns, ["already-absent-run"]);
    expect(projection.dirtyRowCount).toBe(0);
    remainingRefreshes = 10;
    await projection.ensureMaterialized();
    expect(projection.needsMaterialization).toBe(false);
    expect(
      projection.snapshot({ agentId: target.agentId, key: target.sessionKey }).row,
    ).toMatchObject({ sessionId: "registry-revision" });
  });
});

it.each([
  "existing",
  "new",
  "native replacement",
  "worker replacement",
  "native reset",
  "worker reset",
] as const)(
  "retains a %s archive publication while cold compact preparation is pending",
  async (kind) => {
    await withRegistryState(async () => {
      setRuntimeConfigSnapshot(cfg);
      clearSubagentRunsReadCacheForTest();
      const key = "agent:main:archive-during-recovery";
      const query = { agentId: "main", key };
      const target = { agentId: "main", sessionKey: key };
      const sessionId = "archive-during-recovery";
      const replacesIdentity = kind.endsWith("replacement");
      const resetsIdentity = kind.endsWith("reset");
      const changesIdentity = replacesIdentity || resetsIdentity;
      const previousSessionId = replacesIdentity ? "archive-before-replacement" : sessionId;
      const archivedEntry = {
        sessionId,
        archivedAt: expect.any(Number),
        ...(resetsIdentity ? { lifecycleRevision: "after-reset" } : {}),
      };
      const anchorKey = "agent:main:archive-recovery-anchor";
      writeRow(anchorKey, { sessionId: "archive-recovery-anchor" });
      if (kind !== "new") {
        writeRow(key, {
          sessionId: previousSessionId,
          ...(resetsIdentity ? { lifecycleRevision: "before-reset" } : {}),
        });
      }
      using _ = holdForeground();
      const context = createDirectChatContext({
        getRuntimeConfig: () => cfg,
        loadGatewayModelCatalog: async () => [],
      });
      const entered = createDeferredCore();
      const release = createDeferredCore();
      using projection = await createTestProjection({ cfg, context, modelCatalog: [] });
      let recovery: Promise<unknown> | undefined;
      try {
        bindSessionRowProjection(context, () => projection);
        await projection.ensureMaterialized();
        const captured = projection.capture(query);
        expect(captured?.entry?.sessionId).toBe(kind === "new" ? undefined : previousSessionId);
        const executeRead = stateReads.executeExistingOpenClawStateRead;
        vi.spyOn(stateReads, "executeExistingOpenClawStateRead").mockImplementation(
          async (...args) => {
            const result = await executeRead(...args);
            if (args[1].type === "subagents.sessionList") {
              entered.resolve();
              await release.promise;
            }
            return result;
          },
        );
        clearSubagentRunsReadCacheForTest();
        recovery = prepareSubagentSessionListReadCache().then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );
        await entered.promise;
        expect(getSubagentSessionListReadSnapshotIdentity()).toBeUndefined();
        if (kind === "existing") {
          const respond = vi.fn<RespondFn>();
          await sessionMutationHandlers["sessions.patch"]!({
            req: { type: "req", id: "archive-during-recovery", method: "sessions.patch" },
            params: { key, archived: true, expectedSessionId: sessionId },
            client: makeGatewayClient({
              connId: "archive-during-recovery-client",
              clientId: "openclaw-control-ui",
              mode: "webchat",
              scopes: ["operator.read", "operator.write"],
            }),
            isWebchatConnect: () => false,
            context,
            respond,
          });
          expect(respond).toHaveBeenCalledTimes(1);
          expect(respond.mock.calls[0]?.[0]).toBe(true);
        } else if (changesIdentity) {
          const entry = {
            sessionId,
            updatedAt: 2,
            archivedAt: 2,
            ...(resetsIdentity ? { lifecycleRevision: "after-reset" } : {}),
          };
          if (kind.startsWith("worker")) {
            expect(isMainThread).toBe(true);
            const publications: Array<ReturnType<typeof readPreparedSessionEntryChange>> = [];
            const stop = onSessionIdentityMutation((mutation) => {
              if ("current" in mutation && mutation.current.sessionKeys.includes(key)) {
                publications.push(readPreparedSessionEntryChange(mutation, key));
              }
            });
            try {
              await applySessionEntryExactReplacements({
                agentId: target.agentId,
                storePath: captured!.storeTarget.storePath,
                sessionKeys: [key],
                update: ([row]) => ({
                  result: undefined,
                  replacements: [{ sessionKey: key, entry: { ...row!.entry, ...entry } }],
                }),
              });
              expect(publications).toEqual([
                expect.objectContaining({
                  entry: expect.objectContaining(entry),
                  source: expect.objectContaining({ revision: expect.any(Number) }),
                }),
              ]);
            } finally {
              stop();
            }
          } else {
            replaceSessionEntrySync(target, entry);
          }
        } else {
          replaceSessionEntrySync(target, { sessionId, updatedAt: 2, archivedAt: 2 });
        }
        const archived = loadSessionEntry(target);
        expect(archived).toMatchObject(archivedEntry);
        expect(projection.sharingTarget(query)?.entry).toMatchObject({
          ...archivedEntry,
          archivedAt: archived?.archivedAt,
        });
        if (changesIdentity) {
          expect(captured).toBeDefined();
          expect(projection.isCurrent(captured!)).toBe(false);
          const pending = projection.capture(query);
          expect(pending?.entry).toBeUndefined();
          expect(pending?.storedEntry).toMatchObject({
            ...archivedEntry,
            archivedAt: archived?.archivedAt,
          });
          if (replacesIdentity) {
            expect(
              projection.findBySessionId({ agentId: "main", sessionId: previousSessionId }),
            ).toEqual([]);
          }
        }
        release.resolve();
        expect(await recovery).toEqual({ value: undefined });
        await projection.ensureMaterialized();
        if (changesIdentity) {
          expect(projection.isCurrent(captured!)).toBe(false);
          expect(projection.capture(query)?.entry).toMatchObject({
            ...archivedEntry,
            archivedAt: archived?.archivedAt,
          });
        }
        const active = await listProjectedSessions({ projection, opts: { archived: false } });
        const archives = await listProjectedSessions({ projection, opts: { archived: true } });
        expect(active.sessions.map((row) => row.key)).toEqual([anchorKey]);
        expect(archives.sessions).toEqual([
          expect.objectContaining({ key, sessionId, archivedAt: archived?.archivedAt }),
        ]);
      } finally {
        release.resolve();
        await recovery;
      }
    });
  },
);

it.each([
  { publication: "broad-ownership", archived: true },
  { publication: "clear", archived: false },
  { publication: "persistence", archived: false },
  { publication: "keyed-ownership", archived: false },
  { publication: "keyed-swarm", archived: false },
] as const)(
  "refreshes subagent facts before synchronous $publication observers (archived=$archived)",
  async ({ publication, archived }) => {
    await withRegistryState(async () => {
      const child = "agent:main:child",
        parent = "agent:main:parent",
        nextParent = "agent:main:next";
      const keys = [child, parent, nextParent, "agent:main:unrelated"];
      for (const key of keys) {
        writeRow(key, archived && key === child ? { archivedAt: 1 } : {});
      }
      const run = createSubagentRunRecord({
        runId: "run",
        childSessionKey: child,
        requesterSessionKey: parent,
        requesterAgentId: "main",
        swarmRequesterSessionKey: parent,
        groupId: "group",
        collect: true,
        requesterDisplayKey: "parent",
        task: "Synthetic task",
        createdAt: 1,
        execution: { status: "running", startedAt: 1 },
        delivery: { status: "not_required" },
      });
      using _ = holdSubagentExecution(run.runId, child);
      subagentRuns.set(run.runId, run);
      if (archived) {
        persistRegistryFixture(subagentRuns);
      }
      using projection = await createTestProjection({ cfg });
      await projection.ensureMaterialized();
      const reads = vi.spyOn(materialization, "readSessionRowEntry");
      const childLinks = vi.spyOn(rowProjection, "projectSessionRowChildLinks");
      const snapshot = (key = child) =>
        archived && key === child ? undefined : projection.snapshot({ agentId: "main", key }).row;
      keys.forEach((key) => snapshot(key));
      childLinks.mockClear();
      let observed: ReturnType<typeof snapshot> | undefined;
      let observedParents: string[][] | undefined;
      let observedDisclosure: object | undefined;
      using cleanup = new DisposableStack();
      cleanup.defer(
        sessionChanges.subscribe(() => {
          observedDisclosure = projection.disclosureRevision;
          observed = snapshot();
          observedParents = [parent, nextParent].map((parentSessionKey) =>
            projection.selectEntries({ parentSessionKey }).map((row) => row.key),
          );
        }),
      );
      expect(snapshot()?.controlOwnerSessionKey).toBe(archived ? undefined : parent);
      const initialDisclosure = projection.disclosureRevision;
      const moved = publication !== "clear";
      const swarmOnly = publication === "keyed-swarm";
      const owner = swarmOnly ? parent : nextParent;
      if (moved) {
        const replacement = {
          ...run,
          ...(swarmOnly
            ? { collectorCompletion: { status: "done" as const } }
            : { requesterSessionKey: nextParent, swarmRequesterSessionKey: nextParent }),
        };
        subagentRuns.set(run.runId, replacement);
        // Control reflects the current executor immediately; navigation waits for publication.
        expect(snapshot()?.controlOwnerSessionKey).toBe(archived ? undefined : owner);
        if (publication === "broad-ownership") {
          publishSubagentRunChanges();
        } else if (publication.startsWith("keyed")) {
          subagentRuns.commitOwnership(replacement);
        } else {
          persistRegistryFixture(subagentRuns, [run.runId]);
        }
      } else {
        subagentRuns.clear();
      }
      expect(observed?.key).toBe(archived ? undefined : child);
      expect(observed?.controlOwnerSessionKey).toBe(!archived && moved ? owner : undefined);
      expect(observedParents).toEqual(swarmOnly ? [[child], []] : [[], moved ? [child] : []]);
      if (archived) {
        expect(projection.capture({ agentId: "main", key: child })?.materialized).toBeUndefined();
      }
      await projection.ensureMaterialized();
      expect(snapshot(swarmOnly ? nextParent : parent)?.childSessions).toBeUndefined();
      expect(snapshot(owner)?.childSessions).toEqual(moved ? [child] : undefined);
      if (publication !== "persistence") {
        expect(snapshot(swarmOnly ? nextParent : parent)?.swarm).toBeUndefined();
        const swarm = snapshot(owner)?.swarm;
        if (moved) {
          expect(swarm?.groups).toEqual([
            expect.objectContaining({ groupId: "group", [swarmOnly ? "done" : "running"]: 1 }),
          ]);
        } else {
          expect(swarm).toBeUndefined();
        }
        expect(reads).not.toHaveBeenCalled();
      }
      keys.forEach((key) => snapshot(key));
      if (publication.startsWith("keyed")) {
        expect(childLinks).toHaveBeenCalledTimes(swarmOnly ? 0 : 2);
      }
      if (swarmOnly) {
        expect(initialDisclosure).toBeDefined();
        expect(observedDisclosure).toBe(initialDisclosure);
        const beforeEnd = projection.disclosureRevision;
        const retainedParents = observedParents;
        const ended = {
          ...subagentRuns.get(run.runId)!,
          execution: { status: "terminal" as const, endedAt: 2 },
        };
        subagentRuns.set(run.runId, ended);
        subagentRuns.commitOwnership(ended);
        expect(observed?.key).toBe(child);
        expect(observed?.controlOwnerSessionKey).toBeUndefined();
        expect(observedParents).toEqual(retainedParents);
        expect(observedDisclosure).toBeDefined();
        expect(observedDisclosure).not.toBe(beforeEnd);
      }
    });
  },
);

it("retires disclosure only when a store-only child touch changes its parent eligibility", async () => {
  await withRegistryState(async () => {
    const parentSessionKey = "agent:main:parent";
    const key = "agent:main:store-only-child";
    const now = Date.now();
    const old = now - 2 * 60 * 60 * 1_000;
    const touch = (updatedAt: number) =>
      writeRow(key, { parentSessionKey, createdAt: old, updatedAt });
    writeRow(parentSessionKey);
    touch(old);
    using projection = await createTestProjection({ cfg });
    await projection.ensureMaterialized();
    const stale = projection.disclosureRevision;
    touch(now - 1);
    const current = projection.disclosureRevision;
    expect(current).not.toBe(stale);
    touch(now);
    expect(projection.disclosureRevision).toBe(current);
  });
});

it("keeps current row facts when the subagent snapshot changes during a list", async () => {
  await withRegistryState(async () => {
    const scope = { agentId: "main", sessionKey: "agent:main:dashboard:registry-refresh" };
    const entry = { sessionId: "registry-refresh", updatedAt: 1, label: "Previous" };
    replaceSessionEntrySync(scope, entry);
    using _ = holdForeground();
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    await projection.ensureMaterialized();
    const reads: string[][] = [];
    observeRowFacts((owner) => async (input) => {
      const reply = await owner.readRowFacts(input);
      reads.push([...input.sessionKeys]);
      if (reads.length === 1) {
        const previous = getSubagentSessionListReadSnapshotIdentity();
        const run = createSubagentRunRecord({
          runId: "unrelated-refresh-run",
          childSessionKey: "agent:main:unrelated-child",
          requesterSessionKey: "agent:main:unrelated-parent",
          generation: 1,
          delivery: { status: "not_required" },
        });
        persistRegistryFixture(new Map([[run.runId, run]]));
        expect(getSubagentSessionListReadSnapshotIdentity()).not.toBe(previous);
      }
      return reply;
    });
    replaceSessionEntrySync(scope, { ...entry, updatedAt: 2, label: "Current" });
    sessionChanges.emit({ ...scope, factsInvalidated: true });
    const result = await listProjectedSessions({ projection, opts: { limit: 1 } });
    expect(result.sessions).toMatchObject([{ key: scope.sessionKey, label: "Current" }]);
    expect(reads).toEqual([[scope.sessionKey]]);
  });
});
