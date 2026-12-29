import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../test/helpers/promise.js";
import { seedCanonicalAcpSessionMeta } from "../acp/runtime/session-meta-fixture.test-support.js";
import { readAcpSessionMetaForEntries } from "../acp/runtime/session-meta-readonly.js";
import { upsertAcpSessionMeta } from "../acp/runtime/session-meta.js";
import { createEnteredGate, waitForGate } from "../agents/entered-gate.test-support.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { persistRegistryFixture } from "../agents/subagents/registry/subagent-registry-state.fixture.test-support.js";
import type { SubagentRunRecord } from "../agents/subagents/registry/subagent-registry.types.js";
import {
  assignSessionOwner,
  loadSessionEntry,
  replaceSessionEntrySync,
} from "../config/sessions/session-accessor.js";
import { updateSessionGroupCategoriesInWorker } from "../config/sessions/session-group-categories.js";
import {
  addSessionMember,
  removeSessionMember,
} from "../config/sessions/session-sharing-store.native.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { registerAgentRunCapacityWait } from "../infra/agent-run-capacity-wait.js";
import {
  clearAgentRunContext,
  getAgentRunLifecycleGeneration,
  registerAgentRunContext,
} from "../infra/agent-run-registry.js";
import {
  SqliteWorkerError,
  type SqliteWorkerOperations,
  type SqliteWorkerStore,
} from "../infra/sqlite-worker-contract.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { createDeferredCore } from "../shared/deferred.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../state/openclaw-agent-db-lifecycle.js";
import * as agentWorkers from "../state/openclaw-agent-worker-store.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { setDisplayName } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { restoreTimersAndMocks } from "../test-utils/mock-cleanup.js";
import { sessionByKeyReadHandlers } from "./server-methods/sessions-read-by-key.js";
import {
  identifiedClient,
  listSessions,
  requestContext,
} from "./server-methods/sessions-read-cache.test-support.js";
import { prepareGatewaySessionAccessAuthority } from "./session-access-authority.js";
import { withReadySessionRows } from "./session-row-prepared-read.js";
import { bindSessionRowProjection } from "./session-row-projection-access.js";
import {
  seedRow,
  watchRowFacts as observeRowFacts,
} from "./session-row-projection.read-fixture.test-support.js";
import {
  acpProjectionMeta,
  requestSessionRow,
  seedProjectionRow,
  withSessionRowProjectionState,
} from "./session-row-projection.test-support.js";
import { resolveSessionStoreKey } from "./session-store-key.js";
import { listProjectedSessions } from "./session-utils-list.js";

type Projection = Parameters<typeof listProjectedSessions>[0]["projection"];

function invalidateFacts(projection: Projection, query: { agentId: string; key: string }) {
  sessionChanges.emit({
    agentId: query.agentId,
    sessionKey: query.key,
    storePath: projection.capture(query)!.storeTarget.storePath,
    factsInvalidated: true,
  });
}

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
afterEach(restoreTimersAndMocks);

function holdRowFacts(once: boolean) {
  const entered = createDeferredCore();
  const release = createDeferredCore();
  observeRowFacts(
    (owner) => async (input) => {
      const reply = await owner.readRowFacts(input);
      entered.resolve();
      await release.promise;
      return reply;
    },
    once,
  );
  return { entered, release };
}

it("materializes updated rows across worker batches", async () => {
  await withSessionRowProjectionState(async (create) => {
    const entries = Array.from({ length: 65 }, (_, index) => ({
      query: {
        agentId: "main",
        key: `agent:main:row-facts-slice-${String(index).padStart(2, "0")}`,
      },
      entry: { sessionId: `row-facts-slice-${index}`, updatedAt: 1, label: `initial-${index}` },
    }));
    for (const { query, entry } of entries) {
      seedRow(query, entry);
    }
    const projection = await create({
      cfg: { agents: { entries: { main: {} } } },
      modelCatalog: [],
    });
    await projection.ensureMaterialized();
    for (const [index, { query, entry }] of entries.entries()) {
      seedRow(query, { ...entry, updatedAt: 2, label: `latest-${index}` });
      invalidateFacts(projection, query);
    }

    await projection.ensureMaterialized();
    expect(projection.dirtyRowCount).toBe(0);
    for (const [index, { query, entry }] of entries.entries()) {
      expect(projection.snapshot(query).row).toEqual(
        expect.objectContaining({ sessionId: entry.sessionId, label: `latest-${index}` }),
      );
    }
  }, true);
});

it("keeps exact-read plugin and tool state out of resident rows", async () => {
  await withSessionRowProjectionState(async (create) => {
    const query = { agentId: "main", key: "agent:main:exact-only-row-fields" };
    const scope = { agentId: query.agentId, sessionKey: query.key };
    const exactFields = {
      pluginDebugEntries: [{ pluginId: "fixture", lines: ["Stored diagnostic"] }],
      pluginExtensionSlotKeys: { fixture: { state: "fixture-namespace" } },
      toolUsageRankingSeed: { version: 1 as const, at: 1, orderedToolIds: ["read"] },
    };
    const entry = { sessionId: "exact-only-row-fields", updatedAt: 1, label: "Original" };
    seedRow(query, { ...entry, ...exactFields });
    const projection = await create({ cfg: {}, modelCatalog: [] });
    await projection.ensureMaterialized();

    function expectProjected(label: string) {
      const row = projection.capture(query);
      expect(row?.storedEntry).toMatchObject({ sessionId: entry.sessionId, label });
      expect(row?.storedEntry).not.toHaveProperty("pluginDebugEntries");
      expect(row?.storedEntry).not.toHaveProperty("pluginExtensionSlotKeys");
      expect(row?.storedEntry).not.toHaveProperty("toolUsageRankingSeed");
      expect(projection.snapshot(query).row).toMatchObject({ label });
      expect(loadSessionEntry(scope)).toMatchObject({ ...exactFields, label });
    }

    expectProjected("Original");
    seedRow(query, { ...entry, ...exactFields, updatedAt: 2, label: "Renamed" });
    await projection.ensureMaterialized();
    expectProjected("Renamed");
    invalidateFacts(projection, query);
    await projection.ensureMaterialized();
    expectProjected("Renamed");
  }, true);
});

it.each(["bulk", "exact"] as const)(
  "shares two dirty row reads with %s preparation first",
  async (first) => {
    await withSessionRowProjectionState(async (create) => {
      const rows = Array.from({ length: 2 }, (_, index) => ({
        query: { agentId: "main", key: `agent:main:shared-row-read-${index}` },
        entry: { sessionId: `shared-row-read-${index}`, updatedAt: 1, label: "Previous" },
      }));
      for (const { query, entry } of rows) {
        seedRow(query, entry);
      }
      const projection = await create({ cfg: {}, modelCatalog: [] });
      const enteredGate = createEnteredGate();
      const pending: Promise<unknown>[] = [];
      try {
        await projection.ensureMaterialized();
        observeRowFacts((owner) => async (input) => {
          const reply = await owner.readRowFacts(input);
          await enteredGate.hold();
          return reply;
        });
        for (const { query, entry } of rows) {
          seedRow(query, { ...entry, updatedAt: 2, label: "Committed" });
          invalidateFacts(projection, query);
        }
        const selected = rows[0]!;
        const describe = () =>
          withReadySessionRows(
            projection,
            () => [selected.query],
            (read) => read.describe(selected.query)?.entry,
          );
        const firstRead = first === "bulk" ? projection.ensureMaterialized() : describe();
        pending.push(firstRead);
        await enteredGate.entered;
        const secondRead = first === "bulk" ? describe() : projection.ensureMaterialized();
        pending.push(secondRead);
        enteredGate.release();
        const description = await (first === "bulk" ? secondRead : firstRead);
        expect(description).toMatchObject({
          sessionId: selected.entry.sessionId,
          label: "Committed",
        });
        await Promise.all(pending);
        for (const { query, entry } of rows) {
          expect(projection.snapshot(query).row).toMatchObject({
            sessionId: entry.sessionId,
            label: "Committed",
          });
        }
      } finally {
        enteredGate.release();
        await Promise.allSettled(pending);
      }
    }, true);
  },
);

it("refuses held row facts after configured-alias close", async ({ signal }) => {
  await withSessionRowProjectionState(async (create, state) => {
    const aliasDirectory = state.path("row-alias");
    fs.symlinkSync(state.root, aliasDirectory, process.platform === "win32" ? "junction" : "dir");
    const storePath = path.join(aliasDirectory, "sessions.sqlite");
    const query = { agentId: "main", key: "agent:main:shared-source-replacement" };
    seedProjectionRow(
      query.key,
      {
        sessionId: "shared-source",
        lifecycleRevision: "first",
      },
      query.agentId,
      storePath,
    );
    const databasePath = resolveOpenClawStateSqlitePath(state.env);
    seedCanonicalAcpSessionMeta({
      databasePath,
      env: state.env,
      sessionKey: query.key,
      lifecycleRevision: "first",
      meta: acpProjectionMeta("original", "shared-source"),
    });
    await closeOpenClawStateDatabaseAsync();
    const projection = await create({
      cfg: { agents: { entries: { main: {} } }, session: { store: storePath } },
    });
    let gate: ReturnType<typeof holdRowFacts> | undefined;
    let reading: Promise<void> | undefined;
    let closing: Promise<boolean> | undefined;
    try {
      await projection.ensureMaterialized();
      expect(projection.snapshot(query).row?.agentRuntime).toMatchObject({ id: "original" });
      const materialized = projection.materializedCount;
      await closeOpenClawAgentDatabaseByPathAsync(storePath, query.agentId);
      await closeOpenClawAgentDatabaseByPathAsync(fs.realpathSync(storePath), query.agentId);
      gate = holdRowFacts(true);
      sessionChanges.emit({ agentId: query.agentId, sessionKey: query.key });
      reading = projection.ensureMaterialized();
      await waitForGate(gate.entered.promise, reading, "Expected the held row read", signal);
      closing = closeOpenClawAgentDatabaseByPathAsync(storePath, query.agentId);
      await withinTest(closing, signal);
      const refused = expect(reading).rejects.toThrow("Session history database read was revoked");
      gate.release.resolve();
      await refused;
      expect(projection.materializedCount).toBe(materialized);
      await projection.ensureMaterialized();
      expect(projection.snapshot(query).row?.agentRuntime).toMatchObject({ id: "original" });
    } finally {
      gate?.release.resolve();
      await Promise.allSettled([reading, closing]);
    }
  }, true);
});

it("preserves a keyed replacement while an older worker reply is pending", async () => {
  await withSessionRowProjectionState(async (create) => {
    const query = { agentId: "main", key: "agent:main:worker-replacement" };
    const entry = { sessionId: "original", updatedAt: 1 };
    seedRow(query, entry);
    let gate: ReturnType<typeof holdRowFacts> | undefined;
    let reading: Promise<void> | undefined;
    let describing: Promise<void> | undefined;
    const cfg = { agents: { entries: { main: {} } } };
    const projection = await create({ cfg });
    try {
      await projection.ensureMaterialized();
      const original = projection.capture(query);
      expect(original).toBeDefined();
      gate = holdRowFacts(true);
      sessionChanges.emit({ agentId: query.agentId, sessionKey: query.key });
      reading = projection.ensureMaterialized();
      await gate.entered.promise;
      seedRow(query, { ...entry, sessionId: "replacement" });
      expect(projection.isCurrent(original!)).toBe(false);
      const respond = vi.fn();
      describing = Promise.resolve(
        requestSessionRow(
          sessionByKeyReadHandlers["sessions.describe"]!,
          bindSessionRowProjection(requestContext(cfg), () => projection),
          "sessions.describe",
          query,
          respond,
          null,
          "worker-replacement",
        ),
      );
      gate.release.resolve();
      await Promise.all([reading, describing]);
      expect(respond).toHaveBeenCalledExactlyOnceWith(
        true,
        expect.objectContaining({ session: expect.objectContaining({ sessionId: "replacement" }) }),
      );
      const replacement = projection.describe(query);
      expect(replacement?.entry.sessionId).toBe("replacement");
      expect(projection.isCurrent(replacement!)).toBe(true);
      expect(projection.snapshot(query).row?.sessionId).toBe("replacement");
    } finally {
      gate?.release.resolve();
      await Promise.allSettled([reading, describing]);
    }
  }, true);
});

it.each([false, true])(
  "keeps an unrelated exact read while publishing a committed category after reply loss (structural pending: %s)",
  async (structuralPending) => {
    await withSessionRowProjectionState(async (create) => {
      const cfg = { agents: { entries: { main: {} } } } satisfies OpenClawConfig;
      const owner = ensureProfileForEmail("category-owner@example.test");
      const a = { agentId: "main", key: "agent:main:category-unrelated" };
      const b = { agentId: "main", key: "agent:main:category-changed" };
      const c = { agentId: "main", key: "agent:main:category-structural" };
      for (const query of structuralPending ? [a, b, c] : [a, b]) {
        seedRow(query, {
          sessionId: query.key,
          updatedAt: 1,
          label: query === a ? "Unrelated row" : "Changed row",
          ...(query === b ? { category: "Work" } : {}),
          createdActor: { type: "human", source: "profile", id: owner.id },
        });
      }
      const projection = await create({ cfg, modelCatalog: [] });
      const capturedA = createDeferredCore();
      const repeatedA = createDeferredCore();
      const releaseA = createDeferredCore();
      const releaseStructural = createDeferredCore();
      const pending: Promise<unknown>[] = [];
      let authority:
        | Awaited<ReturnType<typeof prepareGatewaySessionAccessAuthority>>["authority"]
        | undefined;
      let resource: ReturnType<NonNullable<typeof authority>["retainSession"]> | undefined;
      try {
        await projection.ensureMaterialized();
        const context = bindSessionRowProjection(requestContext(cfg), () => projection);
        authority = (
          await prepareGatewaySessionAccessAuthority({
            policy: { mode: "write" },
            requestParams: { agentId: b.agentId, sessionKey: b.key },
            client: identifiedClient(owner.id),
            context,
            ownSessionOnly: true,
          })
        ).authority;
        resource = authority.retainSession();
        const generation = projection.capture(b)?.generation;
        expect(generation).toBeDefined();
        if (structuralPending) {
          sessionChanges.emit({ sessionKey: c.key, factsInvalidated: true });
          expect(projection.capture(c)?.unresolvedDatabaseFacts).toBe(true);
        }
        const reads: string[][] = [];
        observeRowFacts((database) => async (input) => {
          reads.push([...input.sessionKeys]);
          const reply = await database.readRowFacts(input);
          if (input.sessionKeys.includes(a.key)) {
            if (reads.filter((keys) => keys.includes(a.key)).length === 1) {
              capturedA.resolve();
              await releaseA.promise;
            } else {
              repeatedA.resolve();
            }
          }
          if (structuralPending && input.sessionKeys.includes(c.key)) {
            await releaseStructural.promise;
          }
          return reply;
        });
        const describe = (query: typeof a) =>
          withReadySessionRows(
            projection,
            () =>
              query === a && !structuralPending
                ? projection.selectEntries({ sessionIdOrKey: a.key }).map((row) => ({
                    agentId: row.agentId,
                    key: row.key,
                    storePath: row.storeTarget.storePath,
                  }))
                : [query],
            (read) => read.describe(query)?.entry,
          );
        sessionChanges.emit({ agentId: a.agentId, sessionKey: a.key });
        const readingA = describe(a);
        pending.push(readingA);
        await awaitGateBeforeSettlement(
          capturedA.promise,
          readingA,
          "Exact read bypassed its held database facts",
        );

        const failure = new SqliteWorkerError(
          "category reply lost after commit",
          "outcome-unknown",
        );
        const original = agentWorkers.openOpenClawAgentSqliteWorkerStore;
        let applies = 0;
        vi.spyOn(agentWorkers, "openOpenClawAgentSqliteWorkerStore").mockImplementation(
          async <Operations extends SqliteWorkerOperations>(
            ...args: Parameters<typeof original>
          ) => {
            const worker = await original<Operations>(...args);
            return {
              ...worker,
              run<T>(
                consume: (operation: Pick<SqliteWorkerStore<Operations>, "execute">) => Promise<T>,
                assertCurrent: () => void,
              ) {
                return worker.run(
                  (operation) =>
                    consume({
                      async execute(command, options) {
                        const result = await operation.execute(command, options);
                        if (command.type === "category.apply") {
                          applies++;
                          throw failure;
                        }
                        return result;
                      },
                    }),
                  assertCurrent,
                );
              },
            };
          },
        );
        const changing = updateSessionGroupCategoriesInWorker({
          scope: { agentId: b.agentId, sessionKey: b.key },
          from: "Work",
        });
        pending.push(changing);
        await expect(changing).resolves.toBe(1);
        if (structuralPending) {
          expect(projection.capture(c)?.unresolvedDatabaseFacts).toBe(true);
        }
        const readingB = describe(b);
        pending.push(readingB);
        const changed = await readingB;
        expect(changed).toMatchObject({ sessionId: b.key, label: "Changed row" });
        expect(changed?.category).toBeUndefined();
        expect(reads.filter((keys) => keys.includes(b.key))).toEqual([]);
        expect(projection.sharingTargetState(b).status).toBe("ready");
        expect(() => resource!.assertCurrent()).not.toThrow();
        if (structuralPending) {
          expect(projection.capture(c)?.unresolvedDatabaseFacts).toBe(true);
        }
        expect(resource.signal.aborted).toBe(false);

        releaseA.resolve();
        const boundary = await Promise.race([
          readingA.then(() => "response"),
          repeatedA.promise.then(() => "unrelated row read again"),
        ]);
        expect.soft(boundary).toBe("response");
        releaseStructural.resolve();
        expect(await readingA).toMatchObject({ sessionId: a.key, label: "Unrelated row" });
        await projection.prepareMembership();
        expect(projection.sharingTargetState(b)).toMatchObject({ status: "ready" });
        expect(projection.capture(b)?.generation).toBe(generation);
        expect(() => resource!.assertCurrent()).not.toThrow();
        expect(resource.signal.aborted).toBe(false);
        expect(applies).toBe(1);
        expect.soft(reads.filter((keys) => keys.includes(a.key))).toEqual([[a.key]]);
      } finally {
        releaseA.resolve();
        releaseStructural.resolve();
        await Promise.allSettled(pending);
        resource?.release();
        authority?.release();
        await projection.ensureMaterialized().catch(() => undefined);
      }
    }, true);
  },
);

it.each([
  "profile display",
  "run publication",
  "capacity transition",
  "collector publication",
  "membership revocation",
  "runtime stored facts",
  "captured sibling row",
] as const)("consumes current list facts across an awaited worker reply: %s", async (change) => {
  await withSessionRowProjectionState(async (create) => {
    const cfg = { agents: { entries: { main: {} } } };
    const changesOwner = change === "runtime stored facts";
    const changesSibling = change === "captured sibling row";
    const requiresFreshRead = change === "membership revocation" || changesOwner;
    const scope = { agentId: "main", sessionKey: "agent:main:worker-fact-freshness" };
    const owner = ensureProfileForEmail("projection-owner@example.test");
    const viewer = ensureProfileForEmail("projection-viewer@example.test");
    setDisplayName(owner.id, "Initial owner");
    const entry = {
      sessionId: "worker-fact-freshness",
      updatedAt: 1,
      label: "Previous stored label",
      visibility: "read-only" as const,
      createdActor: { type: "human" as const, source: "profile" as const, id: owner.id },
    };
    replaceSessionEntrySync(scope, entry);
    const unrelated = { agentId: "main", sessionKey: "agent:main:worker-fact-unrelated" };
    if (changesSibling) {
      replaceSessionEntrySync(unrelated, { sessionId: "unrelated", updatedAt: 0 });
    }
    addSessionMember(scope, { identityId: viewer.id, addedBy: owner.id, addedAt: 1 });
    const projection = await create({ cfg, modelCatalog: [] });
    const context = bindSessionRowProjection(requestContext(cfg), () => projection);
    const client = identifiedClient(viewer.id);
    const request = { agentId: "main", limit: 1 };
    const runId = "worker-fact-freshness-run";
    const firstGate = createEnteredGate();
    const repeatedGate = createEnteredGate();
    let reading: ReturnType<typeof listSessions> | undefined;
    let releaseCapacity: (() => void) | undefined;
    let collector: SubagentRunRecord | undefined;
    try {
      await projection.ensureMaterialized();
      expect((await listSessions({ client, context, request })).sessions).toEqual([
        expect.objectContaining({
          key: scope.sessionKey,
          label: entry.label,
          sharingRole: "member",
          createdActor: expect.objectContaining({ label: "Initial owner" }),
          owner: expect.objectContaining({ actor: expect.objectContaining({ id: owner.id }) }),
        }),
      ]);
      let first = true;
      observeRowFacts((database) => async (input) => {
        const reply = await database.readRowFacts(input);
        if (first) {
          if (change === "captured sibling row") {
            expect(input.sessionKeys).toContain(unrelated.sessionKey);
          }
          first = false;
          await firstGate.hold();
        } else if (input.sessionKeys.includes(scope.sessionKey)) {
          await repeatedGate.hold();
        }
        return reply;
      });
      replaceSessionEntrySync(scope, { ...entry, updatedAt: 2, label: "Fresh stored label" });
      invalidateFacts(projection, { agentId: scope.agentId, key: scope.sessionKey });
      if (change === "captured sibling row") {
        replaceSessionEntrySync(unrelated, {
          sessionId: "unrelated",
          updatedAt: 0,
          label: "Previous sibling",
        });
        invalidateFacts(projection, { agentId: unrelated.agentId, key: unrelated.sessionKey });
      }
      reading = listSessions({ client, context, request });
      await firstGate.waitForEntry(reading, "List bypassed pending dirty row facts");
      if (changesSibling) {
        replaceSessionEntrySync(unrelated, {
          sessionId: "unrelated",
          updatedAt: 0,
          label: "Current sibling",
        });
      } else if (change === "profile display") {
        setDisplayName(owner.id, "Current owner");
      } else if (change === "run publication" || change === "capacity transition") {
        registerAgentRunContext(runId, {
          agentId: scope.agentId,
          sessionKey: scope.sessionKey,
          sessionId: entry.sessionId,
          projectSessionActive: true,
        });
        if (change === "capacity transition") {
          releaseCapacity = registerAgentRunCapacityWait(runId, getAgentRunLifecycleGeneration());
          expect(releaseCapacity).toBeDefined();
        }
      } else if (change === "collector publication") {
        collector = {
          runId,
          childSessionKey: "agent:main:subagent:worker-fact-child",
          requesterSessionKey: scope.sessionKey,
          requesterDisplayKey: scope.sessionKey,
          requesterAgentId: scope.agentId,
          swarmRequesterSessionKey: scope.sessionKey,
          groupId: "worker-fact-group",
          collect: true,
          task: "Synthetic projection proof",
          cleanup: "keep",
          createdAt: 1,
          execution: { status: "running", startedAt: 1 },
          completion: { required: false },
          delivery: { status: "not_required" },
        };
        subagentRuns.set(runId, collector);
        subagentRuns.commitOwnership(collector);
        persistRegistryFixture(subagentRuns, [runId]);
      } else if (changesOwner) {
        const emit = sessionChanges.emit.bind(sessionChanges);
        let publicationObserved = false;
        vi.spyOn(sessionChanges, "emit").mockImplementation((publication, database) => {
          if (
            "sessionKey" in publication &&
            publication.sessionKey === scope.sessionKey &&
            publication.facts?.kind === "owner"
          ) {
            publicationObserved = true;
            publication.scope = "runtime";
          }
          emit(publication, database);
        });
        expect(
          assignSessionOwner(scope, {
            owner: { type: "agent", id: "main" },
            assignedBy: { type: "system", id: "test" },
            assignedAt: 3,
          }),
        ).not.toBeNull();
        expect(publicationObserved).toBe(true);
      } else {
        expect(removeSessionMember(scope, viewer.id)).not.toBeNull();
      }
      if (requiresFreshRead) {
        repeatedGate.release();
      }
      firstGate.release();
      if (!requiresFreshRead) {
        const boundary = await Promise.race([
          reading.then(() => "response"),
          repeatedGate.entered.then(() => "unchanged database facts read again"),
        ]);
        expect(boundary).toBe("response");
      }
      const result = await reading;
      if (changesSibling) {
        const sibling = { agentId: unrelated.agentId, key: unrelated.sessionKey };
        expect(projection.capture(sibling)?.storedEntry?.label).toBe("Current sibling");
        expect(
          await withReadySessionRows(
            projection,
            () => [sibling],
            () => projection.snapshot(sibling).row?.label,
          ),
        ).toBe("Current sibling");
      }
      expect(result.sessions).toEqual([
        expect.objectContaining({
          key: scope.sessionKey,
          sessionId: entry.sessionId,
          label: "Fresh stored label",
          sharingRole: change === "membership revocation" ? "viewer" : "member",
          createdActor: expect.objectContaining({
            label: change === "profile display" ? "Current owner" : "Initial owner",
          }),
          ...(changesOwner
            ? {
                owner: expect.objectContaining({
                  actor: expect.objectContaining({ type: "agent", id: "main" }),
                  assignedAt: 3,
                }),
              }
            : {}),
          ...(change === "run publication" ? { hasActiveRun: true, status: "running" } : {}),
          ...(change === "capacity transition" ? { hasActiveRun: true, status: "queued" } : {}),
          ...(change === "collector publication"
            ? {
                swarm: expect.objectContaining({
                  groups: [expect.objectContaining({ groupId: "worker-fact-group", running: 1 })],
                }),
              }
            : {}),
        }),
      ]);
    } finally {
      firstGate.release();
      repeatedGate.release();
      await Promise.allSettled(reading ? [reading] : []);
      projection.dispose();
      releaseCapacity?.();
      clearAgentRunContext(runId);
      if (collector && subagentRuns.get(runId) === collector) {
        subagentRuns.delete(runId);
        persistRegistryFixture(subagentRuns, [runId]);
      }
    }
  }, true);
});

it("keeps the stored main address and ACP runtime after mainKey changes", async () => {
  await withSessionRowProjectionState(async (create, state) => {
    const cfgBefore = {
      agents: { ownership: "explicit", entries: { main: {} } },
      session: { mainKey: "main" },
    } satisfies OpenClawConfig;
    const target = { agentId: "main", sessionKey: "agent:main:main" };
    const entry = {
      sessionId: "stored-main",
      lifecycleRevision: "stored-main-first",
      updatedAt: 1,
    };
    await state.writeConfig(cfgBefore);
    state.applyEnv();
    replaceSessionEntrySync(target, entry);
    const meta = acpProjectionMeta("fixture-backend", "stored-main-runtime", 2, {
      agent: "fixture-harness",
    });
    expect(
      await upsertAcpSessionMeta({
        ...target,
        cfg: cfgBefore,
        env: state.env,
        now: () => 2,
        mutate: () => meta,
      }),
    ).toMatchObject({ sessionId: entry.sessionId, acp: meta });
    const stored = loadSessionEntry(target);
    if (!stored) {
      throw new Error("Expected the ACP writer to retain its session entry");
    }
    expect(stored.acp).toBeUndefined();
    const cfgAfter = { ...cfgBefore, session: { mainKey: "work" } };
    await state.writeConfig(cfgAfter);
    state.applyEnv();
    expect(loadSessionEntry(target)).toEqual(stored);
    expect(
      await readAcpSessionMetaForEntries({
        cfg: cfgAfter,
        env: state.env,
        entries: [{ ...target, entry: stored }],
      }),
    ).toEqual([meta]);
    expect(resolveSessionStoreKey({ cfg: cfgAfter, ...target })).toBe("agent:main:work");

    const projection = await create({ cfg: cfgAfter, modelCatalog: [] });
    await projection.ensureMaterialized();
    expect(
      projection.describe({ agentId: target.agentId, key: target.sessionKey })?.materialized.source
        .thinkingProjection.acpMeta,
    ).toEqual(meta);
    const result = await listProjectedSessions({ projection, opts: { agentId: "main" } });
    expect(result.sessions).toEqual([
      expect.objectContaining({
        key: target.sessionKey,
        sessionId: entry.sessionId,
        runtimeSelectionLocked: true,
      }),
    ]);
  }, true);
});
