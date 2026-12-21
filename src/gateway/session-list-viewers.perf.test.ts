import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, vi } from "vitest";
import {
  bindEmbeddedSessionRowProjection,
  createEmbeddedCallGateway,
} from "../agents/tools/embedded-gateway-stub.js";
import { createSessionsSearchTool } from "../agents/tools/sessions-search-tool.js";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import {
  deleteSessionEntryLifecycle,
  persistSessionTranscriptTurn,
  replaceSessionEntry,
  replaceSessionEntrySync,
} from "../config/sessions/session-accessor.js";
import { memorySessionActorOwners } from "../config/sessions/session-actor-memory-owner.js";
import { addSessionMember, removeSessionMember } from "../config/sessions/session-sharing-store.js";
import { getSessionRowSelectionMetrics } from "../infra/gateway-work-metrics.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { createDeferredCore } from "../shared/deferred.js";
import * as visibility from "../shared/session-list-visibility.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.js";
import { setDisplayName } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import type { GatewayClient } from "./server-methods/types.js";
import { gatewayConnect, gatewayProfile } from "./server/client-fixtures.test-support.js";
import { profileActor, writeListEntry } from "./session-list-entry.test-support.js";
import { retainSessionListForegroundWork } from "./session-projection-work.js";
import { createSessionRowProjection } from "./session-row-projection.js";
import * as rowSelection from "./session-row-selection.js";
import { listProjectedSessions } from "./session-utils-list.js";
import { writeResidentEntries } from "./session-utils.perf.test-support.js";
import type { WorkerSessionPlacementProjection } from "./worker-environments/placement-read-projection.types.js";

function viewer(name: string): GatewayClient {
  const profileId = ensureProfileForEmail(`${name}@example.com`).id;
  return {
    connect: gatewayConnect(["operator.read", "operator.write"]),
    authenticatedUserProfile: gatewayProfile(profileId, profileId),
    preparedSessionProfile: { profileId, aliases: new Set([profileId]), role: null },
  };
}

function initialize(
  cfg: Parameters<typeof setRuntimeConfigSnapshot>[0] = { agents: { entries: { main: {} } } },
) {
  resetPluginRuntimeStateForTest();
  setActivePluginRegistry(createEmptyPluginRegistry());
  resetConfigRuntimeState();
  setRuntimeConfigSnapshot(cfg);
  return cfg;
}

function viewerPage(ids: string, order: string, activityOrder: string, roles: string) {
  const orderedIds = order.split(" ");
  return {
    ids: ids.split(" "),
    order: orderedIds,
    activityOrder: activityOrder.split(" "),
    roles: roles.split(" "),
    total: orderedIds.length,
  };
}

function expectPage(
  result: Awaited<ReturnType<typeof listProjectedSessions>>,
  ids: string[],
  total: number,
) {
  expect([sessionIds(result), result.totalCount]).toEqual([ids, total]);
}

function sessionIds(result: Awaited<ReturnType<typeof listProjectedSessions>>) {
  return result.sessions.map((row) => row.sessionId);
}

function patchEntry(
  store: Record<string, SessionEntry>,
  key: string,
  patch: Partial<SessionEntry>,
) {
  writeListEntry(key, { ...store[key]!, ...patch });
}

test("list search keeps resident assistant names without reading an all-archive order", async () => {
  await withStateDirEnv("openclaw-list-search-names-", async ({ stateDir }) => {
    const cfg = initialize({
      agents: { entries: { main: { identity: { name: "Sentinel" } } } },
    });
    const workspace = path.join(stateDir, "workspace-retired");
    await mkdir(workspace);
    await writeFile(path.join(workspace, "IDENTITY.md"), "- **Name:** Cartographer\n");
    writeResidentEntries({
      "agent:main:configured": { sessionId: "configured", updatedAt: 4 },
      "agent:retired:first": { sessionId: "first", updatedAt: 3 },
      "agent:retired:second": { sessionId: "second", updatedAt: 2 },
      "agent:retired:archived": { sessionId: "archived", updatedAt: 5, archivedAt: 6 },
    });
    const release = retainSessionListForegroundWork();
    const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
    const createSelection = rowSelection.createSessionRowSelection;
    let allArchiveRowsRead = 0;
    using _ = vi.spyOn(rowSelection, "createSessionRowSelection").mockImplementation((...args) => {
      const selection = createSelection(...args);
      const read = selection.read.bind(selection);
      selection.read = (...readArgs) => {
        const result = read(...readArgs);
        const entries = result.entries;
        result.entries = (archived) => {
          const rows = entries(archived);
          if (archived === "all") {
            allArchiveRowsRead += rows.length;
          }
          return rows;
        };
        return result;
      };
      return selection;
    });
    try {
      for (const [search, expected] of [
        ["cartog", ["first", "second"]],
        ["cartograph", ["first", "second"]],
        ["sentinel", ["configured"]],
      ] as const) {
        const result = await listProjectedSessions({ projection, opts: { search, limit: 2 } });
        expect(sessionIds(result), search).toEqual(expected);
      }
      expect(allArchiveRowsRead).toBe(0);
    } finally {
      projection.dispose();
      release();
    }
  });
});

test("profile reads reuse roster facets and select only associated rows after metadata churn", async () => {
  await withStateDirEnv("openclaw-list-profile-work-", async () => {
    const cfg = initialize();
    const reader = viewer("reader");
    const selected = viewer("selected").authenticatedUserProfile!.profileId;
    const other = viewer("unrelated");
    const unrelated = other.authenticatedUserProfile!.profileId;
    const now = 1_800_000_000_000;
    using _ = vi.spyOn(Date, "now").mockReturnValue(now);
    let random = 3034;
    const next = (size: number) => {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
      return (random >>> 8) % size;
    };
    const store: Record<string, SessionEntry> = Object.fromEntries(
      Array.from(Array(1024).keys(), (index) => {
        const sessionId = `activity-${index}`;
        const updatedAt = now - next(20) * 60_000;
        return [
          `agent:main:${sessionId}`,
          {
            sessionId,
            updatedAt,
            lastActivityAt: updatedAt,
            label: next(3) === 0 ? "match" : "elsewhere",
            archivedAt: next(5) < 3 ? updatedAt : undefined,
            visibility: next(5) === 0 ? "draft" : "shared",
            createdActor: profileActor(next(12) === 0 ? selected : unrelated),
          },
        ];
      }),
    );
    writeResidentEntries(store);
    const release = retainSessionListForegroundWork();
    const create = rowSelection.createSessionRowSelection;
    let indexed = false;
    let rosterRows = 0;
    let candidateRows = 0;
    let referenceRows = 0;
    using selectionSpy = vi
      .spyOn(rowSelection, "createSessionRowSelection")
      .mockImplementation((...args) => {
        const scope = create(...args);
        const read = scope.read.bind(scope);
        scope.read = (...readArgs) => {
          const selection = read(...readArgs);
          const entries = selection.entries;
          const index = selection.profileIndex;
          return {
            ...selection,
            entries(archived) {
              const pairs = entries(archived);
              rosterRows += pairs.length;
              return pairs;
            },
            profileIndex:
              indexed && index
                ? {
                    activityFacetRevision: index.activityFacetRevision,
                    *references(...referenceArgs) {
                      for (const pair of index.references(...referenceArgs)) {
                        referenceRows++;
                        yield pair;
                      }
                    },
                    *entries(profileId) {
                      for (const pair of index.entries(profileId)) {
                        candidateRows++;
                        yield pair;
                      }
                    },
                  }
                : undefined,
          };
        };
        return scope;
      });
    const before = await createSessionRowProjection({ cfg, modelCatalog: [] });
    const after = await createSessionRowProjection({ cfg, modelCatalog: [] });
    const opts = {
      source: "activity",
      archived: "all",
      rowMode: "compact",
      involvingProfileId: selected,
      includePeople: true,
      activeMinutes: 15,
      limit: 12,
      sortBy: "activity",
    } as const;
    const common = { client: reader, opts };
    const digest = ({ sessions, ...result }: Awaited<ReturnType<typeof listProjectedSessions>>) =>
      createHash("sha256")
        .update(JSON.stringify({ ...result, sessions: sessions.map(({ sessionId }) => sessionId) }))
        .digest("hex");
    try {
      for (const query of [
        opts,
        { ...opts, archived: true, limit: 8, offset: 3 } as const,
        { ...opts, archived: false, activeMinutes: 7, search: "match" } as const,
        { ...opts, involvingProfileId: selected.replaceAll("-", "").slice(0, 12) },
      ]) {
        indexed = false;
        const baseline = await listProjectedSessions({
          projection: before,
          client: reader,
          opts: query,
        });
        const baselineVisits = rosterRows;
        expect(baseline.totalCount).toBeGreaterThan(0);
        expect(baseline.sessions.every((row) => row.visibility !== "draft")).toBe(true);
        indexed = true;
        candidateRows = 0;
        referenceRows = 0;
        const current = await listProjectedSessions({
          projection: after,
          client: reader,
          opts: query,
        });
        expect(digest(current)).toBe(digest(baseline));
        if (!("search" in query)) {
          expect(rosterRows - baselineVisits).toBe(0);
        }
        expect(candidateRows).toBeLessThan(256);
        expect(referenceRows).toBeLessThanOrEqual(1);
      }
      const partitionMisses = () =>
        getSessionRowSelectionMetrics().partitions.reduce((sum, part) => sum + part.misses, 0);
      const anotherProfile = { ...opts, involvingProfileId: unrelated };
      const beforeSwitch = partitionMisses();
      const readOther = (client: GatewayClient) =>
        listProjectedSessions({ projection: after, client, opts: anotherProfile });
      const switched = await readOther(reader);
      expect(switched.involvingProfileId).toBe(unrelated);
      expect(partitionMisses()).toBe(beforeSwitch);
      assert(switched.totalCount !== undefined);
      expect((await readOther(other)).totalCount).toBeGreaterThan(switched.totalCount);
      expect(digest(await readOther(reader))).toBe(digest(switched));
      const misses = partitionMisses();
      const selectionBuilds = selectionSpy.mock.calls.length;
      patchEntry(store, "agent:main:activity-20", { label: "Renamed" });
      candidateRows = 0;
      await listProjectedSessions({ projection: after, ...common });
      expect(partitionMisses()).toBe(misses);
      expect(selectionSpy).toHaveBeenCalledTimes(selectionBuilds);
      expect(candidateRows).toBe(0);

      const changed = "agent:main:activity-new";
      const newEntry = {
        sessionId: "activity-new",
        createdActor: profileActor(selected),
        visibility: "shared",
        updatedAt: now + 1,
        lastActivityAt: now + 1,
      } satisfies SessionEntry;
      writeListEntry(changed, newEntry);
      indexed = false;
      const expected = await listProjectedSessions({ projection: before, ...common });
      expect(expected.sessions[0]?.key).toBe(changed);
      indexed = true;
      rosterRows = 0;
      candidateRows = 0;
      const current = await listProjectedSessions({ projection: after, ...common });
      expect(digest(current)).toBe(digest(expected));
      expect(rosterRows).toBe(0);
      expect(candidateRows).toBeLessThan(256);

      writeListEntry(changed, { ...newEntry, visibility: "draft" });
      const revoked = await listProjectedSessions({ projection: after, ...common });
      expect(revoked.sessions.some(({ key }) => key === changed)).toBe(false);
      assert(current.totalCount !== undefined);
      expect(revoked.totalCount).toBe(current.totalCount - 1);
    } finally {
      before.dispose();
      after.dispose();
      release();
    }
  });
});

test("reuses invited pages until committed membership changes their visible roster", async () => {
  await withStateDirEnv("openclaw-list-invited-", async () => {
    const scopes = ["operator.read", "operator.write"] as const;
    const cfg = initialize({
      agents: { entries: { main: {}, work: {} } },
      gateway: {
        roles: {
          default: "guest",
          definitions: {
            guest: { agents: "*", scopes: [...scopes], sessions: { others: "invited" } },
          },
        },
      },
    });
    const guest = viewer("guest");
    const other = viewer("other");
    const guestId = guest.authenticatedUserProfile!.profileId;
    const otherId = other.authenticatedUserProfile!.profileId;
    const granted = { agentId: "work", sessionKey: "agent:work:granted", sessionId: "granted" };
    const later = { agentId: "main", sessionKey: "agent:main:later", sessionId: "later" };
    writeResidentEntries({
      ...Object.fromEntries(
        Array.from({ length: 256 }, (_, i) => [
          `agent:main:uninvited-${i}`,
          {
            sessionId: `uninvited-${i}`,
            label: "fixture",
            updatedAt: 100 + i,
            createdActor: profileActor(otherId),
          },
        ]),
      ),
      [granted.sessionKey]: {
        sessionId: granted.sessionId,
        label: "fixture",
        updatedAt: 5,
        createdActor: profileActor(otherId),
      },
      [later.sessionKey]: {
        sessionId: later.sessionId,
        updatedAt: 4,
        createdActor: profileActor("another-owner"),
      },
      "agent:main:own": {
        sessionId: "own",
        label: "fixture",
        updatedAt: 3,
        createdActor: profileActor(guestId),
      },
    });
    await addSessionMember(granted, { identityId: guestId, addedBy: otherId });
    const release = retainSessionListForegroundWork();
    const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
    using checkMembership = vi.spyOn(projection, "hasMembership");
    const read = (offset = 0, limit = 1, client = guest, search?: string) =>
      listProjectedSessions({
        projection,
        client,
        opts: {
          limit,
          ownerFirst: true,
          offset,
          ...(search ? { search, searchTitlesOnly: true } : {}),
        },
      });
    try {
      await projection.ensureMaterialized();
      const warm = await read();
      expectPage(warm, ["own", "granted"], 2);
      expect(warm).toMatchObject({ hasMore: true, nextOffset: 1 });
      const owners = warm.owners;
      checkMembership.mockClear();
      expectPage(
        await read(0, 2, { ...guest, connId: "guest-second-connection" }),
        ["own", "granted"],
        2,
      );
      expectPage(await read(1), ["own"], 2);
      expect(checkMembership).not.toHaveBeenCalled();
      checkMembership.mockClear();
      expectPage(await read(), ["own", "granted"], 2);
      expect(checkMembership).not.toHaveBeenCalled();
      expectPage(await read(0, 1, guest, "fixture"), ["own", "granted"], 2);
      checkMembership.mockClear();
      expectPage(await read(0, 2, guest, "fixture"), ["own", "granted"], 2);
      expect(checkMembership).toHaveBeenCalled();

      await addSessionMember(later, { identityId: guestId, addedBy: otherId });
      checkMembership.mockClear();
      const extended = await read(1);
      expectPage(extended, ["later"], 3);
      expect(extended).toMatchObject({ hasMore: true, nextOffset: 2 });
      expect(checkMembership.mock.calls.length).toBeLessThan(32);

      await removeSessionMember(granted, guestId);
      const revoked = await read();
      expectPage(revoked, ["own", "later"], 2);
      expect(revoked.owners).not.toEqual(owners);
      expectPage(await read(1), ["own"], 2);
    } finally {
      projection.dispose();
      release();
    }
  });
});

test("preserves viewer pages across publications while bounding shared predicate work", async () => {
  await withStateDirEnv("openclaw-list-viewer-golden-", async () => {
    const cfg = initialize({
      agents: { entries: { main: {} }, defaults: { thinkingDefault: "off" as const } },
    });
    const clients = ["alice", "bob", "admin"].map(viewer);
    clients[2]!.connect.scopes = ["operator.admin"];
    const entry = (sessionId: string, owner: number, updatedAt: number): SessionEntry => ({
      sessionId,
      updatedAt,
      lastInteractionAt: 20 - updatedAt,
      createdActor: profileActor(clients[owner]!.authenticatedUserProfile!.profileId),
    });
    const store = {
      "agent:main:a": {
        ...entry("a", 0, 1),
        heartbeatIsolatedBaseSessionKey: "agent:main:heartbeat",
        label: "Operator lane",
      },
      "agent:main:b": { ...entry("b", 0, 9), visibility: "draft" as const },
      "agent:main:c": entry("c", 1, 8),
      "agent:main:d": { ...entry("d", 1, 10), archivedAt: 1 },
      "agent:main:f": entry("f", 2, 7),
    };
    writeResidentEntries(store);
    const release = retainSessionListForegroundWork();
    const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
    using predicate = vi.spyOn(visibility, "isSystemCreatedSessionRow");
    using selectEntries = vi.spyOn(projection, "selectEntries");
    const opts = { limit: 2, ownerFirst: true, excludeSystem: true };
    const read = (
      client: GatewayClient | undefined,
      overrides: Parameters<typeof listProjectedSessions>[0]["opts"] = {},
    ) => listProjectedSessions({ projection, client, opts: { ...opts, ...overrides } });
    const golden = [
      [
        viewerPage("b a c", "b c f a", "a f c b", "owner owner viewer"),
        viewerPage("c f", "c f a", "a f c", "owner viewer"),
        viewerPage("f b c", "b c f a", "a f c b", "admin admin admin"),
      ],
      [
        viewerPage("b d", "d b", "b d", "owner viewer"),
        viewerPage("d b", "d b", "b d", "owner viewer"),
        viewerPage("f d", "f d b", "b d f", "admin admin"),
      ],
    ];
    try {
      await projection.ensureMaterialized();
      for (const row of projection.selectEntries()) {
        if (row.entry?.archivedAt === undefined) {
          projection.describe(row);
        }
      }
      for (let revision = 0; revision < 2; revision++) {
        await projection.ensureMaterialized();
        await read(clients[0]);
        predicate.mockClear();
        selectEntries.mockClear();
        for (const [index, client] of clients.entries()) {
          const expected = golden[revision]![index]!;
          using projectOwner = vi.spyOn(projection.state.rowContext.identityProjection!, "owner");
          const result = await read(client);
          expect(projectOwner.mock.calls.length).toBeLessThanOrEqual(expected.total);
          expectPage(result, expected.ids, expected.total);
          expect(result).toMatchObject({
            count: expected.ids.length,
            hasMore: expected.total > 2,
            nextOffset: expected.total > 2 ? 2 : null,
          });
          expect(result.sessions.map((row) => row.sharingRole)).toEqual(expected.roles);
          for (const [limit, offset] of [
            [1, 1],
            [2, 1],
            [1, 2],
          ] as const) {
            const next = await read(client, { limit, offset });
            expectPage(next, expected.order.slice(offset, offset + limit), expected.total);
          }
          const activity = await read(client, {
            ownerFirst: false,
            sortBy: "activity",
            includeActivitySummary: false,
          });
          expectPage(activity, expected.activityOrder.slice(0, opts.limit), expected.total);
          const people = await read(client, {
            ownerFirst: false,
            sortBy: "updatedAt",
            includePeople: true,
          });
          expect(sessionIds(people)).toEqual(expected.order.slice(0, opts.limit));
          expect(people.peopleSessionCount).toBe(expected.total);
          expect(people.people?.reduce((count, person) => count + person.sessionCount, 0)).toBe(
            expected.total,
          );
        }
        expect(
          sessionIds(await read(clients[0], { ownerFirst: false, search: "agent:main:b" })),
        ).toEqual(["b"]);
        {
          using clock = vi.spyOn(Date, "now").mockReturnValue(60_000);
          const recent = () => read(clients[0], { activeMinutes: 1 });
          expect((await recent()).totalCount).toBe(golden[revision]![0]!.total);
          clock.mockReturnValue(120_000);
          expect((await recent()).sessions).toEqual([]);
        }
        expect(selectEntries.mock.calls.length).toBe(0);
        expect(predicate).not.toHaveBeenCalled();
        const archivedIds = revision === 0 ? ["d"] : [];
        const readArchive = () => read(clients[0], { ownerFirst: false, archived: true });
        expectPage(await readArchive(), archivedIds, archivedIds.length);
        predicate.mockClear();
        expect(sessionIds(await readArchive())).toEqual(archivedIds);
        expect(predicate).not.toHaveBeenCalled();
        expect(sessionIds(await read(clients[0]))).toEqual(golden[revision]![0]!.ids);
        expect(predicate).not.toHaveBeenCalled();
        if (revision === 0) {
          patchEntry(store, "agent:main:a", { label: undefined, archivedAt: 2 });
          patchEntry(store, "agent:main:b", { visibility: "shared" });
          await deleteSessionEntryLifecycle({
            agentId: "main",
            storePath: resolveOpenClawAgentSqlitePath({ agentId: "main" }),
            archiveTranscript: false,
            target: { canonicalKey: "agent:main:c", storeKeys: ["agent:main:c"] },
          });
          writeListEntry("agent:main:d", entry("d", 1, 11));
          writeListEntry("agent:main:f", { ...entry("f", 2, 12), visibility: "draft" });
        }
      }
    } finally {
      projection.dispose();
      release();
    }
  });
});

test("refreshes cached lists after placement readiness and refuses disposed responses", async () => {
  await withStateDirEnv("openclaw-list-placement-readiness-", async () => {
    const cfg = initialize();
    const alice = viewer("alice");
    const bob = ensureProfileForEmail("bob@placement.example");
    alice.connect.scopes = ["operator.admin"];
    const initialNow = 1_800_000_000_000;
    using clock = vi.spyOn(Date, "now").mockReturnValue(initialNow);
    const entry = (sessionId: string): SessionEntry => ({
      sessionId,
      updatedAt: sessionId === "aged" ? initialNow : initialNow + 2,
      archivedAt: 1,
      visibility: sessionId === "admin-only" ? "draft" : "shared",
      createdActor: profileActor(bob.id),
    });
    const store = Object.fromEntries(
      ["admin-only", "publication", "aged", "stable"].map((id) => [`agent:main:${id}`, entry(id)]),
    );
    writeResidentEntries(store);
    const empty: WorkerSessionPlacementProjection = {
      placements: new Map(),
      moves: new Map(),
      pendingResults: new Map(),
      workspaceJournalOwnerSessionIds: new Set(),
      environments: new Map(),
      workspaceResultReconcilingSessionIds: new Set(),
      workspaceRecoveryPendingSessionIds: new Set(),
    };
    let entered = createDeferredCore();
    let paused = createDeferredCore<WorkerSessionPlacementProjection>();
    let hold = true;
    const readProjection = vi.fn(async () => {
      if (hold) {
        entered.resolve();
        return paused.promise;
      }
      return empty;
    });
    const release = retainSessionListForegroundWork();
    const projection = await createSessionRowProjection({
      cfg,
      modelCatalog: [],
      placementFactsReader: { readProjection },
    });
    using selected = vi.spyOn(projection, "selectEntries");
    const read = () =>
      listProjectedSessions({
        projection,
        client: alice,
        opts: { archived: true, activeMinutes: 1 },
      });
    let pending: ReturnType<typeof listProjectedSessions> | undefined;
    try {
      expect((await listProjectedSessions({ projection, opts: {} })).sessions).toEqual([]);
      selected.mockClear();
      pending = read();
      await entered.promise;
      alice.connect.scopes = ["operator.read"];
      clock.mockReturnValue(initialNow + 60_001);
      writeListEntry("agent:main:publication", {
        ...entry("publication"),
        updatedAt: Date.now(),
        visibility: "draft",
      });
      hold = false;
      paused.resolve(empty);
      const result = await pending;
      expect(sessionIds(result)).toEqual(["stable"]);
      expect(result.sessions[0]?.sharingRole).toBe("viewer");
      await read();
      selected.mockClear();
      readProjection.mockClear();
      expect(sessionIds(await read())).toEqual(["stable"]);
      expect(selected).not.toHaveBeenCalled();
      expect(readProjection).not.toHaveBeenCalled();

      alice.connect.scopes = ["operator.admin"];
      entered = createDeferredCore();
      paused = createDeferredCore<WorkerSessionPlacementProjection>();
      hold = true;
      sessionChanges.emit({ all: true, scope: "worker-placements" });
      const onResult = vi.fn();
      pending = listProjectedSessions({
        projection,
        client: alice,
        opts: { archived: true },
        onResult,
      });
      const rejected = expect(pending).rejects.toThrow("no longer active");
      await entered.promise;
      projection.dispose();
      paused.resolve(empty);
      await rejected;
      expect(onResult).not.toHaveBeenCalled();
      expect(projection.selectEntries()).toEqual([]);
    } finally {
      const settled = pending?.catch(() => {});
      hold = false;
      projection.dispose();
      paused.resolve(empty);
      await settled;
      release();
    }
  });
});

test.each([true, false])("shares unchanged list selection (wire=%s)", async (wire) => {
  await withStateDirEnv("openclaw-list-selection-repeat-", async () => {
    const cfg = initialize();
    const alice = viewer("alice");
    const bob = viewer("bob");
    const now = 1_800_000_000_000;
    using clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const store = Object.fromEntries(
      Array.from({ length: 128 }, (_, index) => [
        `agent:main:selection-${index}`,
        {
          sessionId: `s${index}`,
          updatedAt: now + index,
          visibility: "shared" as const,
          createdActor: profileActor(
            (index === 127 ? bob : alice).authenticatedUserProfile!.profileId,
          ),
        },
      ]),
    );
    writeResidentEntries(store);
    const release = retainSessionListForegroundWork();
    const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
    const read = (rowMode: "compact" | "sidebar", client = alice, limit = 2) =>
      listProjectedSessions({
        projection,
        client,
        acceptsSerializedJson: wire,
        opts: { limit, activeMinutes: 1, rowMode },
      });
    try {
      expect(sessionIds(await read("compact"))).toEqual(["s127", "s126"]);
      const people = () =>
        listProjectedSessions({
          projection,
          client: alice,
          acceptsSerializedJson: true,
          opts: { limit: 2, includePeople: true },
        });
      const beforeUsage = await people();
      patchEntry(store, "agent:main:selection-0", { inputTokens: 123 });
      await read("compact", bob);
      expect((await people()).people).toEqual(beforeUsage.people);
      patchEntry(store, "agent:main:selection-0", { updatedAt: now + 200, visibility: "draft" });
      expectPage(await read("compact"), ["s0", "s127"], 128);
      expectPage(await read("compact", bob), ["s127", "s126"], 127);
      clock.mockReturnValue(now + 60_128);
      patchEntry(store, "agent:main:selection-1", { updatedAt: Date.now() });
      expectPage(await read("compact"), ["s1", "s0"], 2);
      setDisplayName(alice.authenticatedUserProfile!.profileId, "Renamed Alice");
      patchEntry(store, "agent:main:selection-127", { updatedAt: Date.now() });
      const renamed = await read("compact");
      expect(renamed.totalCount).toBe(3);
      expect(
        renamed.owners?.find((actor) => actor.id === alice.authenticatedUserProfile!.profileId)
          ?.label,
      ).toBe("Renamed Alice");
      expect(
        (await people()).people?.find(
          (person) => person.identity.id === alice.authenticatedUserProfile!.profileId,
        )?.label,
      ).toBe("Renamed Alice");
    } finally {
      projection.dispose();
      release();
    }
  });
});

test("indexed recall preserves pinned visibility without inventory paging", async () => {
  await withStateDirEnv("openclaw-search-selection-", async () => {
    const cfg = initialize({ agents: { entries: { main: {}, work: {} } } });
    const requester = "agent:main:dashboard:requester";
    const archived = "agent:main:dashboard:archived";
    const child = "agent:main:subagent:child";
    const foreign = "agent:work:dashboard:foreign";
    const foreignChild = "agent:work:subagent:child";
    writeResidentEntries({
      [requester]: { sessionId: "requester", updatedAt: 6 },
      [archived]: { sessionId: "archived", updatedAt: 5, archivedAt: 10 },
      [child]: { sessionId: "child", updatedAt: 4, spawnedBy: requester },
      [foreign]: { sessionId: "foreign", updatedAt: 3 },
      [foreignChild]: { sessionId: "foreign-child", updatedAt: 2, spawnedBy: requester },
    });
    for (const agentId of ["main", "work"]) {
      replaceSessionEntrySync(
        { agentId, sessionKey: "global" },
        {
          sessionId: `${agentId}-global`,
          updatedAt: 1,
          archivedAt: 10,
        },
      );
    }
    await replaceSessionEntry(
      { agentId: "main", sessionKey: "agent:main:dashboard:incognito-hidden" },
      { sessionId: "private", updatedAt: 7, incognito: true, archivedAt: 10 },
    );
    for (const [agentId, sessionKey, sessionId] of [
      ["main", requester, "requester"],
      ["main", archived, "archived"],
      ["main", child, "child"],
      ["work", foreign, "foreign"],
      ["work", foreignChild, "foreign-child"],
      ["main", "global", "main-global"],
      ["work", "global", "work-global"],
      ["main", "agent:main:dashboard:incognito-hidden", "private"],
    ] as const) {
      await persistSessionTranscriptTurn(
        { agentId, sessionKey, sessionId },
        {
          cwd: "/fixture",
          updateMode: "none",
          messages: [{ message: { role: "user", content: "synthetic" }, now: Date.now() }],
        },
      );
    }
    const release = retainSessionListForegroundWork();
    const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
    const unbind = bindEmbeddedSessionRowProjection(Promise.resolve(projection));
    const gateway = createEmbeddedCallGateway();
    const own = [requester, archived, child, "global"];
    try {
      for (const scope of ["all", "self", "tree", "agent"] as const) {
        for (const enabled of [true, false]) {
          for (const sandboxed of [false, true]) {
            const tool = createSessionsSearchTool({
              config: {
                ...cfg,
                tools: { sessions: { visibility: scope }, agentToAgent: { enabled } },
                agents: {
                  ...cfg.agents,
                  defaults: { sandbox: { sessionToolsVisibility: "spawned" } },
                },
              },
              agentId: "main",
              agentSessionKey: requester,
              sandboxed,
              callGateway: async (request) => {
                expect(request.method).not.toBe("sessions.list");
                return gateway(request);
              },
            });
            const result = await tool.execute("visibility", { query: "synthetic", limit: 25 });
            const expected = sandboxed
              ? [requester, child, foreignChild]
              : scope === "self"
                ? [requester]
                : scope === "tree"
                  ? [requester, child, foreignChild]
                  : scope === "agent"
                    ? own
                    : [...own, foreignChild, ...(enabled ? [foreign] : [])];
            const keys = (result.details as { results: { sessionKey: string }[] }).results.map(
              (hit) => hit.sessionKey,
            );
            expect(keys.toSorted(), `${scope}/${enabled}/${sandboxed}`).toEqual(
              expected.toSorted(),
            );
          }
        }
      }
    } finally {
      unbind();
      projection.dispose();
      release();
      memorySessionActorOwners.reset();
    }
  });
});
