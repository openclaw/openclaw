import { channel } from "node:diagnostics_channel";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Value } from "typebox/value";
import { afterEach, expect, it, vi } from "vitest";
import { SessionsListParamsSchema } from "../../packages/gateway-protocol/src/schema/sessions-list.js";
import {
  buildSessionListParams,
  requestSessionListParams,
} from "../../ui/src/lib/sessions/session-requests.js";
import { buildSessionsListQuery } from "../../ui/src/pages/sessions/list-query.js";
import { createTestGatewayClient } from "../../ui/src/test-helpers/gateway-client.js";
import * as runtimeOwnership from "../agents/harness/session-runtime-ownership.js";
import { notifyPreparedModelRuntimePublication } from "../agents/prepared-model-runtime.publication-events.js";
import { replaceSessionEntrySync, loadSessionEntry } from "../config/sessions/session-accessor.js";
import { recordSessionParticipant } from "../config/sessions/session-accessor.sqlite-participants.native.js";
import {
  addSessionMember,
  removeSessionMember,
} from "../config/sessions/session-sharing-store.native.js";
import { SESSION_TOTAL_TOKENS_VERSION } from "../config/sessions/types.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
import * as harnessKeys from "../sessions/agent-harness-session-key.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { sessionToolListPages } from "../shared/session-tool-list-page.js";
import * as stateReads from "../state/openclaw-state-db-readonly.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareGatewayRecipientProfile } from "./expected-profile.js";
import { serializeGatewayFrame } from "./serialized-json.js";
import { listSessions, requestContext } from "./server-methods/sessions-read-cache.test-support.js";
import { createSessionGoalFixture } from "./session-goal.test-support.js";
import * as listFilters from "./session-list-filters.js";
import { retainSessionListForegroundWork } from "./session-projection-work.js";
import {
  bindSessionRowProjection,
  getSessionRowProjection,
} from "./session-row-projection-access.js";
import {
  createTestProjection,
  holdForeground,
  watchRowFacts,
} from "./session-row-projection.read-fixture.test-support.js";
import * as runtimeScope from "./session-runtime-scope.js";
import { roleClient, rolePolicyConfig } from "./session-sharing.test-utils.js";
import { listProjectedSessions } from "./session-utils-list.js";
import type { SessionsListResult } from "./session-utils.types.js";

afterEach(() => vi.restoreAllMocks());

function recordRowFactReads() {
  const reads: string[] = [];
  watchRowFacts((database) => (input) => {
    reads.push(...input.sessionKeys);
    return database.readRowFacts(input);
  });
  return reads;
}

function seedUnrelatedArchives(count: number, prefix: string) {
  for (let index = 0; index < count; index++) {
    const sessionId = `${prefix}-${index}`;
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: `agent:main:${sessionId}` },
      { sessionId, label: `Unrelated ${index}`, updatedAt: 1, archivedAt: 1, visibility: "shared" },
    );
  }
}

it("includes already-materialized titles in each compact Sessions page window", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const context = requestContext(rolePolicyConfig());
    const client = roleClient("view", "compact-reader");
    const hiddenOwner = ensureProfileForEmail("compact-hidden-owner@example.test").id;
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    prepareGatewayRecipientProfile(client);
    const key = "agent:main:archive-review";
    const title = "Review the community archive";
    const now = Date.now();
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: key },
      { sessionId: "archive-review", updatedAt: now, subject: title, visibility: "shared" },
    );
    const nextKey = "agent:main:other";
    const nextTitle = "Plan the archive rollout";
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: nextKey },
      { sessionId: "other", updatedAt: now - 1, subject: nextTitle, visibility: "shared" },
    );
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: "agent:main:hidden" },
      {
        sessionId: "hidden",
        updatedAt: now + 1,
        subject: "Private archive notes",
        visibility: "draft",
        createdActor: { type: "human", source: "profile", id: hiddenOwner },
      },
    );
    const query = buildSessionsListQuery("main", {
      includeGlobal: false,
      includeUnknown: false,
      statusFilter: "active",
      limit: "1",
    });
    const result = await listSessions({ context, client, request: buildSessionListParams(query) });
    expect(result).toMatchObject({ totalCount: 2, hasMore: true, nextOffset: 1 });
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({ key, derivedTitle: title });
    expect(result.sessions[0]?.displayName).toBeUndefined();
    expect(result.sessions[0]?.lastMessagePreview).toBeUndefined();
    const next = await listSessions({
      context,
      client,
      request: buildSessionListParams({ ...query, offset: result.nextOffset! }),
    });
    expect(next).toMatchObject({ totalCount: 2, hasMore: false, nextOffset: null });
    expect(next.sessions).toHaveLength(1);
    expect(next.sessions[0]).toMatchObject({ key: nextKey, derivedTitle: nextTitle });
    expect(next.sessions[0]?.lastMessagePreview).toBeUndefined();
  });
});

it("reads only the visible archive title page after a config refresh", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = rolePolicyConfig();
    const client = roleClient("view", "archive-reader");
    const restricted = roleClient("none", "archive-restricted");
    const owner = ensureProfileForEmail("owner@example.test").id;
    const participant = ensureProfileForEmail("participant@example.test").id;
    using cleanup = new DisposableStack();
    cleanup.defer((await prepareUserProfileCatalog()).release);
    prepareGatewayRecipientProfile(client);
    prepareGatewayRecipientProfile(restricted);
    const keys = Array.from({ length: 8 }, (_, index) => {
      const sessionKey = `agent:main:review-${index}`;
      replaceSessionEntrySync(
        { agentId: "main", sessionKey },
        {
          sessionId: `review-${index}`,
          label: `Investigation ${index}`,
          updatedAt: 100 - index,
          archivedAt: index === 7 ? undefined : 1,
          visibility: index === 0 ? "draft" : "shared",
          createdActor: { type: "human", source: "profile", id: owner },
        },
      );
      recordSessionParticipant(
        { agentId: "main", sessionKey },
        { identity: { type: "profile", id: participant }, promptedAt: 1 },
      );
      return sessionKey;
    });
    seedUnrelatedArchives(505, "archive-fill");
    cleanup.use(holdForeground());
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    await projection.ensureMaterialized();
    const context = bindSessionRowProjection(requestContext(cfg), () => projection);
    const reads = recordRowFactReads();
    const request = {
      source: "command-palette",
      rowMode: "compact",
      archived: true,
      searchTitlesOnly: true,
      search: "investigation",
      includePeople: true,
      limit: 3,
    } as const;
    sessionChanges.emit({ all: true, scope: "config" });
    expect(projection.configRefresh).toBe(true);
    expect(
      await listSessions({ context, client, request: { ...request, search: "absent" } }),
    ).toMatchObject({ sessions: [], totalCount: 0, people: [], owners: [] });
    expect(reads).toEqual([]);
    expect(projection.dirtyRowCount).toBe(0);
    sessionChanges.emit({ all: true, scope: "config" });
    const first = await listSessions({ context, client, request });
    expect(first).toMatchObject({
      totalCount: 6,
      nextOffset: 3,
      hasMore: true,
      owners: [{ id: owner }],
      people: expect.arrayContaining([
        expect.objectContaining({
          identity: { type: "profile", id: participant },
          sessionCount: 6,
        }),
      ]),
    });
    expect(first.sessions.map((row) => row.label)).toEqual([
      "Investigation 1",
      "Investigation 2",
      "Investigation 3",
    ]);
    expect(first.sessions.map((row) => row.key)).toEqual(keys.slice(1, 4));
    expect(reads.toSorted()).toEqual(keys.slice(1, 4));
    reads.length = 0;
    expect(await listSessions({ context, client: restricted, request })).toMatchObject({
      sessions: [],
      totalCount: 0,
      owners: [],
    });
    expect(reads).toEqual([]);
    const filter = vi.spyOn(listFilters, "filterSessionEntries");
    const shared = vi.spyOn(stateReads, "executeExistingOpenClawStateRead");
    const second = await listSessions({ context, client, request: { ...request, offset: 3 } });
    expect(second).toMatchObject({
      totalCount: 6,
      hasMore: false,
      nextOffset: null,
      owners: first.owners,
      people: first.people,
    });
    expect(second.sessions.map((row) => row.key)).toEqual(keys.slice(4, 7));
    expect(reads.toSorted()).toEqual(keys.slice(4, 7));
    expect.soft(filter).not.toHaveBeenCalled();
    expect(
      shared.mock.calls.filter(([, command]) => command.type === "sessionRows.sharedFacts"),
    ).toHaveLength(0);
    await projection.ensureMaterialized();
    expect(projection.dirtyRowCount).toBe(0);
    expect(projection.configRefresh).toBe(true);
    const later = await listSessions({
      context,
      client,
      request: { ...request, agentId: "main", offset: 3 },
    });
    expect(later.sessions.map((row) => row.key)).toEqual(keys.slice(4, 7));
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: keys[1]! },
      { ...loadSessionEntry({ agentId: "main", sessionKey: keys[1]! })!, visibility: "draft" },
    );
    const changed = await listSessions({ context, client, request });
    expect(changed.totalCount).toBe(5);
    expect(changed.sessions.map((row) => row.key)).toEqual(keys.slice(2, 5));
    const ordinary = await listSessions({
      context,
      client,
      request: { archived: false, rowMode: "compact", limit: 3 },
    });
    expect(ordinary.sessions.map((row) => row.key)).toEqual([keys[7]]);
    expect(await listSessions({ context, client: restricted, request })).toMatchObject({
      sessions: [],
      totalCount: 0,
    });
    await projection.ensureMaterialized();
    expect(projection.dirtyRowCount).toBe(0);
  });
});

it("rechecks membership and order for a narrow archive query after the projection drains", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { ...rolePolicyConfig(), agents: { entries: { main: {}, other: {} } } };
    const client = roleClient("invited", "archive-member");
    const viewer = ensureProfileForEmail("archive-member@example.test").id;
    const owner = ensureProfileForEmail("archive-owner@example.test").id;
    using cleanup = new DisposableStack();
    cleanup.defer((await prepareUserProfileCatalog()).release);
    prepareGatewayRecipientProfile(client);
    seedUnrelatedArchives(511, "outside");
    const targets = ["first", "second"].map((sessionId, index) => {
      const target = { agentId: "other", sessionKey: `agent:other:${sessionId}` };
      replaceSessionEntrySync(target, {
        sessionId,
        updatedAt: 10 - index,
        archivedAt: 1,
        label: `Investigation ${index}`,
        visibility: "shared",
        createdActor: { type: "human", source: "profile", id: owner },
      });
      addSessionMember(target, { identityId: viewer, addedBy: owner });
      return target;
    });
    cleanup.use(holdForeground());
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    await projection.ensureMaterialized();
    const context = bindSessionRowProjection(requestContext(cfg), () => projection);
    const list = (offset: number) =>
      listSessions({
        context,
        client,
        request: {
          agentId: "other",
          archived: true,
          rowMode: "compact",
          searchTitlesOnly: true,
          search: "investigation",
          offset,
          limit: 1,
        },
      });
    sessionChanges.emit({ all: true, scope: "config" });
    expect(projection.configRefresh).toBe(true);
    expect(await list(0)).toMatchObject({
      totalCount: 2,
      sessions: [{ key: targets[0]!.sessionKey }],
    });
    await projection.ensureMaterialized();
    const second = targets[1]!;
    const unrelated = "agent:main:outside-0";
    const reads = recordRowFactReads();
    await projection.withSelectionPreparation(async () => {
      sessionChanges.emit({ agentId: "main", sessionKey: unrelated, factsInvalidated: true });
      expect(projection.dirtyRowCount).toBeGreaterThan(0);
      expect(await list(1)).toMatchObject({
        totalCount: 2,
        sessions: [{ key: second.sessionKey }],
      });
      expect(reads).not.toContain(unrelated);
    });
    await projection.ensureMaterialized();
    expect(reads).toContain(unrelated);
    removeSessionMember(second, viewer);
    expect(await list(1)).toMatchObject({ totalCount: 1, sessions: [] });
    addSessionMember(second, { identityId: viewer, addedBy: owner });
    replaceSessionEntrySync(second, { ...loadSessionEntry(second)!, updatedAt: 20 });
    expect(await list(0)).toMatchObject({ totalCount: 2, sessions: [{ key: second.sessionKey }] });
    replaceSessionEntrySync(second, { ...loadSessionEntry(second)!, label: "Unrelated" });
    expect(await list(0)).toMatchObject({
      totalCount: 1,
      sessions: [{ key: targets[0]!.sessionKey }],
    });
    await projection.ensureMaterialized();
    expect(projection.dirtyRowCount).toBe(0);
  });
});

it.each(["ordinary list", "catalog publication", "second config publication"])(
  "keeps a config refresh metadata-only across an intervening %s",
  async (intervening) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      seedUnrelatedArchives(513, "intervening");
      using projection = await createTestProjection({ cfg: {}, modelCatalog: [] });
      await projection.ensureMaterialized();
      const reads = recordRowFactReads();
      await projection.withSelectionPreparation(async () => {
        sessionChanges.emit({ all: true, scope: "config" });
        if (intervening === "ordinary list") {
          const active = await listProjectedSessions({ projection, opts: { archived: false } });
          expect(active.sessions).toEqual([]);
        } else {
          sessionChanges.emit({
            all: true,
            scope: intervening === "catalog publication" ? "catalog" : "config",
          });
        }
        const result = await listProjectedSessions({
          projection,
          opts: { archived: true, searchTitlesOnly: true, search: "absent", limit: 3 },
        });
        expect(result.totalCount).toBe(0);
      });
      await projection.ensureMaterialized();
      expect(projection.dirtyRowCount).toBe(0);
      expect(reads).toHaveLength(0);
    });
  },
);

it.each(["active", "pinned archive"])(
  "reindexes %s children after scoped config preparation",
  async (mode) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = rolePolicyConfig();
      cfg.agents = { entries: { main: {}, other: {} } };
      let current = cfg;
      const pinned = mode === "pinned archive";
      const key = pinned ? "agent:main:harness:row-native:linked" : "agent:main:dashboard:linked";
      const parent = "agent:main:main";
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: key },
        {
          sessionId: "linked",
          label: "Linked investigation",
          updatedAt: 1,
          spawnedBy: parent,
          spawnDepth: 1,
          ...(pinned
            ? { archivedAt: 1, modelSelectionLocked: true, agentHarnessId: "row-native" }
            : {}),
        },
      );
      using projection = await createTestProjection({
        cfg,
        getConfig: () => current,
        modelCatalog: [],
      });
      await projection.ensureMaterialized();
      const list = (spawnedBy: string) =>
        listProjectedSessions({
          projection,
          opts: { search: "investigation", spawnedBy, archived: pinned, searchTitlesOnly: pinned },
        });
      expect(await list(parent)).toMatchObject({ totalCount: 1, sessions: [{ key }] });
      const ownership = vi.spyOn(runtimeOwnership, "readSessionRuntimeOwnershipAsync");
      await projection.withSelectionPreparation(async () => {
        current = { ...cfg, session: { scope: "global" } };
        sessionChanges.emit({ all: true, scope: "config" });
        await projection.prepareSelection({ metadataOnly: true, scope: { agentId: "other" } });
        expect(projection.dirtyRowCount).toBeGreaterThan(0);
        expect(await list("global")).toMatchObject({ totalCount: 1, sessions: [{ key }] });
        expect(await list(parent)).toMatchObject({ totalCount: 0, sessions: [] });
        if (pinned) {
          expect(ownership).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: key }));
        }
      });
      await projection.ensureMaterialized();
      expect(projection.dirtyRowCount).toBe(0);
    });
  },
);

it.each(["absent", "investigation"])(
  "settles off-page pinned archives for the %s title query",
  async (search) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      seedUnrelatedArchives(200, "settlement");
      const pinnedKey = "agent:main:harness:row-native:off-page";
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: pinnedKey },
        {
          sessionId: "off-page",
          label: "Pinned unrelated",
          updatedAt: 1,
          archivedAt: 1,
          modelSelectionLocked: true,
          agentHarnessId: "row-native",
        },
      );
      const visibleKey = "agent:main:visible-investigation";
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: visibleKey },
        {
          sessionId: "visible-investigation",
          label: "Visible investigation",
          updatedAt: 2,
          archivedAt: 1,
        },
      );
      using projection = await createTestProjection({ cfg: {}, modelCatalog: [] });
      await projection.ensureMaterialized();
      const reads = recordRowFactReads();
      const ownership = vi.spyOn(runtimeOwnership, "readSessionRuntimeOwnershipAsync");
      await projection.withSelectionPreparation(async () => {
        sessionChanges.emit({ all: true, scope: "config" });
        const result = await listProjectedSessions({
          projection,
          opts: { archived: true, searchTitlesOnly: true, search, limit: 1 },
        });
        expect(result.sessions.map((row) => row.key)).toEqual(
          search === "absent" ? [] : [visibleKey],
        );
        expect(result.totalCount).toBe(search === "absent" ? 0 : 1);
        expect(ownership).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: pinnedKey }));
        expect(reads).toContain(pinnedKey);
        expect(reads.some((key) => key.startsWith("agent:main:settlement-"))).toBe(false);
        expect(projection.dirtyRowCount).toBe(0);
      });
      const completed = reads.length;
      await projection.ensureMaterialized();
      expect(reads).toHaveLength(completed);
    });
  },
);

it("does not prepare excluded pinned archives for active lists or key searches", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const pinnedKey = "agent:main:harness:row-native:excluded";
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: pinnedKey },
      {
        sessionId: "excluded",
        label: "Archived pinned session",
        updatedAt: 1,
        archivedAt: 1,
        modelSelectionLocked: true,
        agentHarnessId: "row-native",
      },
    );
    const activeKey = "agent:main:active";
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: activeKey },
      { sessionId: "active", label: "Active session", updatedAt: 2 },
    );
    using projection = await createTestProjection({ cfg: {}, modelCatalog: [] });
    await projection.ensureMaterialized();
    const reads = recordRowFactReads();
    const ownership = vi.spyOn(runtimeOwnership, "readSessionRuntimeOwnershipAsync");
    await projection.withSelectionPreparation(async () => {
      sessionChanges.emit({ all: true, scope: "config" });
      const result = await listProjectedSessions({ projection, opts: { archived: false } });
      expect(result.sessions.map((row) => row.key)).toEqual([activeKey]);
      expect(result.totalCount).toBe(1);
      const found = await listProjectedSessions({ projection, opts: { search: activeKey } });
      expect(found.sessions.map((row) => row.key)).toEqual([activeKey]);
      expect(reads).not.toContain(pinnedKey);
      expect(ownership).not.toHaveBeenCalled();
    });
    await projection.ensureMaterialized();
    expect(reads).toContain(pinnedKey);
    expect(projection.dirtyRowCount).toBe(0);
  });
});

it("reports pending work while the loaded catalog refreshes after config invalidation", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const work = channel("openclaw.session.projection");
    const sample = channel("openclaw.session.projection.sample");
    const events: unknown[] = [];
    const collect = (event: unknown) => events.push(event);
    work.subscribe(collect);
    using cleanup = new DisposableStack();
    cleanup.defer(() => work.unsubscribe(collect));
    const replacement = createDeferredCore();
    const renewal = createDeferredCore<[]>();
    let refresh = false;
    using projection = await createTestProjection({
      cfg: {},
      modelCatalog: [],
      getModelCatalog: async () => (refresh ? renewal.promise : []),
    });
    await projection.ensureMaterialized();
    await nextTurn();
    refresh = true;
    try {
      notifyPreparedModelRuntimePublication({
        phase: "invalidated",
        replacement: replacement.promise,
      });
      sessionChanges.emit({ all: true, scope: "config" });
      await projection.ensureMaterialized();
      expect(projection.needsMaterialization).toBe(false);
      sample.publish(undefined);
      expect(events.at(-1)).toMatchObject({ pending: true, dirty: 0 });
      replacement.resolve();
      await nextTurn();
      await projection.ensureMaterialized();
      expect(projection.needsMaterialization).toBe(false);
      sample.publish(undefined);
      expect(events.at(-1)).toMatchObject({ pending: true, dirty: 0 });
    } finally {
      replacement.resolve();
      renewal.resolve([]);
      await nextTurn();
      await projection.ensureMaterialized();
    }
    sample.publish(undefined);
    expect(events.at(-1)).toMatchObject({ pending: false, dirty: 0 });
  });
});

it.each([200, 511, 512, 513])(
  "skips unrelated reads and dirty work for %i independent archives but honors forced refresh",
  async (count) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      seedUnrelatedArchives(count, "boundary");
      using _ = holdForeground();
      using projection = await createTestProjection({ cfg: {}, modelCatalog: [] });
      await projection.ensureMaterialized();
      const reads = recordRowFactReads();
      const classify = vi.spyOn(harnessKeys, "resolveSessionPinnedHarnessId");
      sessionChanges.emit({ all: true, scope: "config" });
      expect(classify.mock.calls).toHaveLength(0);
      classify.mockRestore();
      const queued = projection.dirtyRowCount;
      const result = await listProjectedSessions({
        projection,
        opts: {
          archived: true,
          searchTitlesOnly: true,
          search: "absent",
          limit: 3,
        },
      });
      expect(result.sessions).toEqual([]);
      expect(result.totalCount).toBe(0);
      await projection.ensureMaterialized();
      expect(reads).toHaveLength(0);
      expect(queued).toBe(0);
      expect(projection.dirtyRowCount).toBe(0);
      const target = { agentId: "main", sessionKey: "agent:main:boundary-0" };
      replaceSessionEntrySync(target, {
        ...loadSessionEntry(target)!,
        label: "New title",
        updatedAt: 2,
      });
      sessionChanges.emit({ all: true, scope: "config" });
      const changed = await listProjectedSessions({
        projection,
        opts: { archived: true, searchTitlesOnly: true, search: "new title", limit: 3 },
      });
      expect(changed.sessions.map((row) => row.key)).toEqual([target.sessionKey]);
      await projection.ensureMaterialized();
      expect(reads.every((key) => key === target.sessionKey)).toBe(true);
      reads.length = 0;
      sessionChanges.emit({ all: true, scope: "config", factsInvalidated: true });
      await projection.ensureMaterialized();
      expect(new Set(reads).size).toBe(count);
      expect(projection.dirtyRowCount).toBe(0);
      reads.length = 0;
      sessionChanges.emit({ all: true, scope: "config" });
      await projection.ensureMaterialized();
      expect(reads).toHaveLength(0);
    });
  },
);

it("rechecks archive visibility and cancellation after a title page read", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = rolePolicyConfig();
    let current = cfg;
    const client = roleClient("view", "archive-reader");
    const owner = ensureProfileForEmail("owner@example.test").id;
    using cleanup = new DisposableStack();
    cleanup.defer((await prepareUserProfileCatalog()).release);
    prepareGatewayRecipientProfile(client);
    const key = "agent:main:review";
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: key },
      {
        sessionId: "review",
        label: "Investigation",
        updatedAt: 100,
        archivedAt: 1,
        visibility: "shared",
        createdActor: { type: "human", source: "profile", id: owner },
      },
    );
    seedUnrelatedArchives(512, "interleaved-archive");
    cleanup.use(holdForeground());
    using projection = await createTestProjection({
      cfg,
      getConfig: () => current,
      modelCatalog: [],
    });
    await projection.ensureMaterialized();
    const onResult = vi.fn();
    const list = () =>
      listProjectedSessions({
        projection,
        client,
        onResult,
        opts: {
          source: "command-palette",
          rowMode: "compact",
          archived: true,
          searchTitlesOnly: true,
          search: "investigation",
          limit: 3,
          includePeople: true,
        },
      });
    let interrupt: (() => void) | undefined;
    watchRowFacts((database) => async (input) => {
      const result = await database.readRowFacts(input);
      const run = interrupt;
      interrupt = undefined;
      run?.();
      return result;
    });
    const refresh = () => sessionChanges.emit({ all: true, scope: "config" });
    refresh();
    expect(projection.configRefresh).toBe(true);
    interrupt = () => {
      current = rolePolicyConfig();
      current.gateway!.roles!.definitions!.view = current.gateway!.roles!.definitions!.none!;
      refresh();
    };
    expect(await list()).toMatchObject({ sessions: [], owners: [], totalCount: 0 });
    expect(interrupt).toBeUndefined();
    await projection.ensureMaterialized();
    current = cfg;
    refresh();
    onResult.mockClear();
    const scope = new AsyncWorkScope();
    const reason = new Error("canceled archive lookup");
    interrupt = () => scope.beginClose(reason);
    await expect(scope.run(list)).rejects.toBe(reason);
    await scope.drain();
    expect(onResult).not.toHaveBeenCalled();
    await projection.ensureMaterialized();
    expect(await list()).toMatchObject({ sessions: [{ key }], totalCount: 1 });
    expect(projection.dirtyRowCount).toBe(0);
  });
});

it("reuses archived title selections only for the same viewer and query", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const context = requestContext(rolePolicyConfig());
    const client = roleClient("view", "archive-reader");
    const restricted = roleClient("none", "archive-restricted");
    const owner = ensureProfileForEmail("archive-owner@example.test").id;
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    prepareGatewayRecipientProfile(client);
    prepareGatewayRecipientProfile(restricted);
    const first = { agentId: "main", sessionKey: "agent:main:first" };
    const second = { agentId: "main", sessionKey: "agent:main:second" };
    const entry = {
      updatedAt: now,
      archivedAt: now,
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: owner },
    } as const;
    replaceSessionEntrySync(first, { ...entry, sessionId: "first", label: "Archive review" });
    replaceSessionEntrySync(second, {
      ...entry,
      sessionId: "second",
      updatedAt: now - 1,
      label: "Release notes",
    });
    const request = {
      source: "command-palette",
      rowMode: "compact",
      archived: true,
      searchTitlesOnly: true,
      search: "review",
      limit: 3,
    } as const;
    const list = () => listSessions({ context, client, request });
    const filter = vi.spyOn(listFilters, "filterSessionEntries");
    const warm = await list();
    expect(warm).toMatchObject({ totalCount: 1, sessions: [{ key: first.sessionKey }] });
    expect(filter).toHaveBeenCalled();
    expect(await listSessions({ context, client: restricted, request })).toMatchObject({
      sessions: [],
      totalCount: 0,
      owners: [],
    });
    expect(
      await listSessions({ context, client, request: { ...request, search: "notes" } }),
    ).toMatchObject({
      sessions: [{ key: second.sessionKey }],
      totalCount: 1,
    });
    const ordinary = () => listSessions({ context, client, request: { archived: true } });
    const all = await ordinary();
    let search = "";
    for (const letter of "investigation") {
      search += letter;
      await listSessions({ context, client, request: { ...request, search } });
    }
    filter.mockClear();
    expect(await ordinary()).toEqual(all);
    expect(filter).not.toHaveBeenCalled();
    expect(await list()).toEqual(warm);
    expect(filter).not.toHaveBeenCalled();
    const toolPage = { ...request, agentId: "main" };
    sessionToolListPages.add(toolPage);
    await listSessions({ context, client, request: toolPage });
    expect(filter.mock.calls.at(-1)?.[0]).toMatchObject({ pageOnly: true });
    replaceSessionEntrySync(second, { ...loadSessionEntry(second)!, label: "Review notes" });
    expect(await list()).toMatchObject({
      sessions: [{ key: first.sessionKey }, { key: second.sessionKey }],
      totalCount: 2,
      owners: warm.owners,
    });
    replaceSessionEntrySync(first, { ...loadSessionEntry(first)!, visibility: "draft" });
    expect(await list()).toMatchObject({ sessions: [{ key: second.sessionKey }], totalCount: 1 });
    const recent = () =>
      listSessions({ context, client, request: { ...request, activeMinutes: 1 } });
    expect((await recent()).totalCount).toBe(1);
    clock.mockReturnValue(now + 60_001);
    expect((await recent()).totalCount).toBe(0);
  });
});

it("reuses free-text search partitions until a row or live-fact term changes", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const context = requestContext(rolePolicyConfig());
    const client = roleClient("view", "search-reader");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    prepareGatewayRecipientProfile(client);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const scopes = Array.from({ length: 6 }, (_entry, index) => ({
      agentId: "main",
      sessionKey: `agent:main:item-${index}`,
    }));
    for (const [index, scope] of scopes.entries()) {
      replaceSessionEntrySync(scope, {
        sessionId: index === 1 ? " item-1 " : `item-${index}`,
        updatedAt: now - index,
        label: `Review ${index}`,
        visibility: "shared",
      });
    }
    const request = { rowMode: "compact", search: "review", limit: 2 } as const;
    const list = () => listSessions({ context, client, request });
    const filter = vi.spyOn(listFilters, "filterSessionEntries");
    const warm = await list();
    expect(warm).toMatchObject({ totalCount: 6, hasMore: true });
    expect(warm.sessions.map((row) => row.key)).toEqual([
      scopes[0]!.sessionKey,
      scopes[1]!.sessionKey,
    ]);
    expect(filter).toHaveBeenCalled();
    filter.mockClear();
    expect(await list()).toEqual(warm);
    expect(filter).not.toHaveBeenCalled();
    replaceSessionEntrySync(scopes[0]!, { ...loadSessionEntry(scopes[0]!)!, label: "Plan 0" });
    const changed = await list();
    expect(changed).toMatchObject({ totalCount: 5 });
    expect(changed.sessions.map((row) => row.key)).toEqual([
      scopes[1]!.sessionKey,
      scopes[2]!.sessionKey,
    ]);
    expect(filter).toHaveBeenCalled();
    const running = { ...request, search: "running" };
    await listSessions({ context, client, request: running });
    filter.mockClear();
    const capture = vi.spyOn(runtimeScope, "captureRuntimeSessionTarget");
    const result = await listSessions({ context, client, request: running });
    expect(result.totalCount).toBe(0);
    expect(filter).toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    registerAgentRunContext("search-run", {
      agentId: "main",
      sessionId: "item-1",
      projectSessionActive: true,
    });
    try {
      const active = await listSessions({ context, client, request: running });
      expect(active.sessions.map((row) => row.key)).toEqual([scopes[1]!.sessionKey]);
      const idle = await listSessions({ context, client, request: { ...request, search: "idle" } });
      expect(idle.totalCount).toBe(5);
    } finally {
      clearAgentRunContext("search-run");
    }
  });
});

it("evaluates the model search vocabulary only when a search needs it", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const context = requestContext(rolePolicyConfig());
    const client = roleClient("view", "vocabulary-reader");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    prepareGatewayRecipientProfile(client);
    const now = Date.now();
    // Keys hash across the 64 live partitions, so the miss walks many of them.
    for (let index = 0; index < 40; index++) {
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: `agent:main:vocabulary-${index}` },
        {
          sessionId: `vocabulary-${index}`,
          updatedAt: now - index,
          label: `Review ${index}`,
          visibility: "shared",
        },
      );
    }
    await listSessions({ context, client, request: { rowMode: "compact", limit: 5 } });
    const vocabulary = vi.spyOn(getSessionRowProjection(context)!, "modelSearchMayMatch");
    const miss = await listSessions({
      context,
      client,
      request: { rowMode: "compact", search: "zzzz-no-such-session", limit: 5 },
    });
    expect(miss).toMatchObject({ totalCount: 0, sessions: [] });
    expect(vocabulary).toHaveBeenCalledTimes(1);

    // An active-only search bypasses the selection cache, and with no active session it has no
    // candidate that needs model facts, so it never builds the vocabulary.
    vocabulary.mockClear();
    const idle = await listSessions({
      context,
      client,
      request: { rowMode: "compact", search: "review", activeOnly: true, limit: 5 },
    });
    expect(idle).toMatchObject({ totalCount: 0, sessions: [] });
    expect(vocabulary).not.toHaveBeenCalled();

    // A label narrows the read to rows that match on their stored title; an unknown label narrows
    // it to none. Neither needs model facts.
    for (const label of ["Review 0", "No such label"]) {
      const narrowed = await listSessions({
        context,
        client,
        request: { rowMode: "compact", search: "review", label, limit: 5 },
      });
      expect(narrowed.sessions).toHaveLength(label === "Review 0" ? 1 : 0);
    }
    expect(vocabulary).not.toHaveBeenCalled();
  });
});

it("returns the same command-palette search results as an unlabeled request", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const context = requestContext(rolePolicyConfig());
    const client = roleClient("view", "palette-reader");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    prepareGatewayRecipientProfile(client);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    for (let index = 0; index < 8; index++) {
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: `agent:main:palette-${index}` },
        {
          sessionId: `palette-${index}`,
          updatedAt: now - index,
          label: index === 6 ? "Unrelated" : `Palette run ${index}`,
          visibility: "shared",
        },
      );
    }
    // `source` is a diagnostic label: a run-state search and a row-only search answer the same.
    for (const search of ["run", "palette"]) {
      const request = { rowMode: "compact", search, limit: 2 } as const;
      const exact = await listSessions({ context, client, request, acceptsSerializedJson: true });
      const palette = await listSessions({
        context,
        client,
        request: { ...request, source: "command-palette" },
        acceptsSerializedJson: true,
      });
      expect(exact.hasMore).toBe(true);
      expect(palette).toEqual(exact);
    }
  });
});

it("re-matches goal usage search text when token usage changes without activity", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const context = requestContext(rolePolicyConfig());
    const client = roleClient("view", "goal-reader");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    prepareGatewayRecipientProfile(client);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const scope = { agentId: "main", sessionKey: "agent:main:goal-usage" };
    const write = (totalTokens: number) =>
      replaceSessionEntrySync(scope, {
        sessionId: "goal-usage",
        updatedAt: now,
        label: "Goal usage",
        visibility: "shared",
        totalTokens,
        totalTokensFresh: true,
        totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
        goal: createSessionGoalFixture("goal-usage", "Ship the roster", { tokenStart: 100 }),
      });
    const count = async (search: string) =>
      (await listSessions({ context, client, request: { rowMode: "compact", search, limit: 5 } }))
        .totalCount;
    write(300);
    expect(await count("200 used")).toBe(1);
    expect(await count("300 used")).toBe(0);
    write(400);
    expect(await count("200 used")).toBe(0);
    expect(await count("300 used")).toBe(1);
  });
});

it("refreshes origin titles and presents current usage on retained title matches", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const context = requestContext(rolePolicyConfig());
    const client = roleClient("view", "origin-reader");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    prepareGatewayRecipientProfile(client);
    const scope = { agentId: "main", sessionKey: "agent:main:telegram:direct:123" };
    const now = Date.now();
    const update = (label: string, totalTokens: number) =>
      replaceSessionEntrySync(scope, {
        sessionId: "direct",
        updatedAt: now,
        archivedAt: now,
        visibility: "shared",
        delivery: {
          kind: "external",
          context: { channel: "telegram", accountId: "fixture", to: "123" },
          route: {
            channel: "telegram",
            accountId: "fixture",
            target: { to: "123", chatType: "direct" },
          },
          origin: { provider: "telegram", accountId: "fixture", to: "123", label },
        },
        totalTokens,
        totalTokensFresh: true,
        totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
      });
    const list = () =>
      listSessions({
        context,
        client,
        request: { archived: true, searchTitlesOnly: true, search: "triage" },
      });
    update("Discussion", 100);
    expect((await list()).sessions).toEqual([]);
    update("Triage", 100);
    expect((await list()).sessions).toMatchObject([{ key: scope.sessionKey, totalTokens: 100 }]);
    update("Triage", 200);
    expect((await list()).sessions).toMatchObject([{ key: scope.sessionKey, totalTokens: 200 }]);
    update("Discussion", 200);
    expect((await list()).sessions).toEqual([]);
  });
});

it("reuses compact child rows through the real list handler and client decoder", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const context = requestContext(rolePolicyConfig());
    const client = roleClient("view", "compact-reader");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    prepareGatewayRecipientProfile(client);
    const parent = "agent:main:compact-parent";
    for (let index = 0; index < 18; index++) {
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: `agent:main:subagent:compact-${index}` },
        {
          sessionId: `compact-${index}`,
          label: `Child ${index}`,
          updatedAt: now - index,
          spawnedBy: parent,
          visibility: "shared",
        },
      );
    }
    const query = { rowMode: "compact", spawnedBy: parent, limit: 200 } as const;
    const wire: SessionsListResult[] = [];
    const bytes: number[] = [];
    const request = vi.fn(async (_method: string, params?: unknown) => {
      const result = await listSessions({
        context,
        client,
        acceptsSerializedJson: true,
        request: Value.Decode(SessionsListParamsSchema, params),
      });
      const encoded = serializeGatewayFrame({
        type: "res",
        id: "compact",
        ok: true,
        payload: result,
      });
      const wireText = encoded.toString();
      bytes.push(Buffer.byteLength(wireText));
      const decoded = JSON.parse(wireText).payload as SessionsListResult;
      wire.push(decoded);
      return decoded;
    });
    const browser = createTestGatewayClient(request);
    const release = retainSessionListForegroundWork();
    try {
      const legacy = await request("sessions.list", query);
      expect(legacy.sessions).toHaveLength(18);
      expect(legacy.rowsRevision).toBeUndefined();
      const first = await requestSessionListParams(browser, query, () => true);
      expect(first?.sessions).toEqual(legacy.sessions);
      expect(first?.rowsRevision).toEqual(expect.any(String));
      const repeat = await requestSessionListParams(browser, query, () => true);
      expect(repeat?.sessions).toEqual(first?.sessions);
      expect(wire.at(-1)).toMatchObject({ rowsUnchanged: true, sessions: [] });
      const scope = { agentId: "main", sessionKey: "agent:main:subagent:compact-5" };
      replaceSessionEntrySync(scope, { ...loadSessionEntry(scope)!, label: "Renamed child" });
      const changed = await requestSessionListParams(browser, query, () => true);
      expect(wire.at(-1)?.sessions).toHaveLength(1);
      expect(wire.at(-1)?.rowsDelta?.baseRevision).toBe(first?.rowsRevision);
      expect(changed?.sessions.find((row) => row.key === scope.sessionKey)?.label).toBe(
        "Renamed child",
      );
      const full = await request("sessions.list", query);
      expect(changed?.sessions).toEqual(full.sessions);
      expect(bytes[2]!).toBeLessThan(bytes[0]! / 3);
      expect(bytes[3]!).toBeLessThan(bytes[4]! / 3);
    } finally {
      release();
    }
  });
});
