import { expect, it, vi } from "vitest";
import type { SessionsListParams } from "../../packages/gateway-protocol/src/index.js";
import * as pinPolicy from "../config/sessions/session-pin-policy.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";
import * as sessionKeys from "../routing/session-key.js";
import { createSessionIdentityProjection } from "./session-identity-projection.js";
import { getSessionListBaseMiss } from "./session-list-diagnostics.js";
import * as listFilters from "./session-list-filters.js";
import type { SessionListFilteredEntries } from "./session-list-filters.js";
import { SessionListViewCache, type SessionListPartitionStore } from "./session-list-view-cache.js";
import { shareSidebarSessionRows } from "./session-row-presentation.js";
import {
  create as createRow,
  identity,
  selectionRow,
  type EntryRow,
} from "./session-row-projection-record.js";
import { createSessionRowSelection } from "./session-row-selection.js";
import { selectSessionEntries } from "./session-utils-list.js";
import { buildSessionListRowMetadataContext } from "./session-utils-projection.js";
import type { GatewaySessionRow } from "./session-utils.types.js";

const now = 1_800_000_000_000;
const storePath = "/synthetic/retained.sqlite";
const outsidePath = "/synthetic/outside.sqlite";
const cfg = { agents: { entries: { main: {}, ops: {} } } };
const agents = new Set(["main", "ops"]);

function fixture() {
  const context = buildSessionListRowMetadataContext({ now });
  context.identityProjection = createSessionIdentityProjection();
  for (const id of ["ada", "bob"]) {
    context.userProfileIdentityById.set(id, {
      kind: "resolved",
      profileId: id,
      label: id,
      avatarUrl: "/synthetic/avatar",
    });
  }
  const create = () =>
    createSessionRowSelection(
      cfg,
      {
        agentId: undefined,
        path: storePath,
        paths: new Map([[storePath, 0]]),
        configuredAgentIds: agents,
        ownerAgentIds: agents,
      },
      false,
      () => context,
    );
  const selection = create();
  const rows = new Map<string, EntryRow>();
  const remove = (key: string) => {
    const previous = rows.get(key);
    if (previous) {
      selection.change({
        kind: "row",
        id: identity(previous),
        key,
        agentId: previous.agentId,
        storePath: previous.storeTarget.storePath,
        row: undefined,
      });
      rows.delete(key);
    }
  };
  const put = (
    key: string,
    entry: SessionEntry,
    options?: { hasBoard?: boolean; path?: string },
  ) => {
    const previous = rows.get(key);
    const agentId = key.startsWith("agent:ops:") ? "ops" : "main";
    const nextPath = options?.path ?? previous?.storeTarget.storePath ?? storePath;
    const row: EntryRow = {
      ...createRow({ key, agentId, storeTarget: { agentId, storePath: nextPath } }, entry),
      selectionSnapshot: previous?.selectionSnapshot,
      entry,
      hasBoard: options?.hasBoard ?? previous?.hasBoard ?? false,
      generation:
        previous &&
        previous.storeTarget.storePath === nextPath &&
        previous.entry.sessionId === entry.sessionId &&
        previous.entry.lifecycleRevision === entry.lifecycleRevision
          ? previous.generation
          : Symbol("generation"),
    };
    if (previous && identity(previous) !== identity(row)) {
      remove(key);
    }
    rows.set(key, row);
    selection.change({
      kind: "row",
      id: identity(row),
      key,
      agentId,
      storePath: row.storeTarget.storePath,
      row: selectionRow(row),
      scope: "session-entry",
    });
  };
  const select = (
    owner: ReturnType<typeof create>,
    opts: SessionsListParams,
    retained?: SessionListPartitionStore,
  ) => {
    const selected = owner.read(opts.sortBy ?? "updatedAt");
    return selectSessionEntries({
      cfg,
      opts,
      now,
      entries: selected.entries,
      entriesSorted: true,
      partitions: selected.partitions,
      retained,
      getTarget: selected.get,
      modelSearchMayMatch: () => false,
      configuredAgentIds: selected.configuredAgentIds,
      getRowContext: () => context,
      userProfileIdentityById: context.userProfileIdentityById,
      involvementKeys: selected.involvementKeys,
      involvingActorId: opts.involvingMe ? "ada" : undefined,
      ownerFirstActorId: opts.ownerFirst ? "ada" : undefined,
      entryFilter: (_key, _entry, target) =>
        opts.hasBoard === undefined || target.hasBoard === opts.hasBoard,
    });
  };
  return {
    selection,
    rows,
    put,
    remove,
    select,
    fresh() {
      const result = create();
      for (const row of rows.values()) {
        result.add(selectionRow(row)!);
      }
      return result;
    },
  };
}

it("orders a cold projected page without rechecking pin eligibility", () => {
  const state = fixture();
  const rows = Array.from({ length: 3_000 }, (_, index) => {
    const key = `agent:main:dashboard:fixture-${index}`;
    const pin = index % 11 === 0 ? index + 1 : 0;
    const updatedAt = now + ((index * 617) % 3_007);
    state.put(key, { sessionId: key, updatedAt, pinnedAt: pin || undefined });
    return { key, pin, updatedAt };
  });
  const expected = rows.toSorted((a, b) => b.pin - a.pin || b.updatedAt - a.updatedAt);
  using eligibility = vi.spyOn(pinPolicy, "isPinnableSessionEntry");
  const page = state.select(state.selection, { limit: 100 });
  expect(page.entries.map(([key]) => key)).toEqual(expected.slice(0, 100).map(({ key }) => key));
  expect(page.totalCount).toBe(rows.length);
  expect(eligibility.mock.calls.length).toBe(0);
});

it("retains filtered partitions while publishing current usage and bookkeeping metadata", () => {
  const state = fixture();
  const key = "agent:main:metadata";
  const entry = { sessionId: "metadata", updatedAt: now, lastInteractionAt: now };
  state.put(key, entry);
  const retained = new Map<object, SessionListFilteredEntries>();
  const opts = { archived: "all", limit: 2 } satisfies SessionsListParams;
  state.select(state.selection, opts, retained);
  const revisions = () => state.selection.read().partitions!.map((part) => part.revision);
  const before = new Set(revisions());
  const next: SessionEntry = {
    ...entry,
    activeWriterRunId: "writer-2",
    inputTokens: 100,
    outputTokens: 20,
    cacheRead: 5,
    cacheWrite: 10,
    estimatedCostUsd: 0.001,
    contextTokens: 200,
    contextTokensSource: "runtime",
    totalTokens: 120,
    totalTokensFresh: true,
    usageReport: { state: "available" },
    activitySummary: {
      version: 1,
      text: "Synthetic activity",
      updatedAt: now + 1,
      sessionId: entry.sessionId,
      generation: null,
      maxSeq: null,
      leafEntryId: null,
      coveredMessages: 0,
      totalMessages: 0,
      omittedContent: false,
    },
    pendingFinalDelivery: { kind: "transport-only", createdAt: now },
    idleSummary: {
      source: {
        agentId: "main",
        sessionId: entry.sessionId,
        sessionKey: key,
        storePath,
        generation: "transcript-generation",
        entryId: "answer-1",
        rawSeq: 1,
        effectiveParentId: null,
        activeMessagePosition: 1,
      },
      route: { provider: "openai", model: "test-model" },
      expiresAt: now + 1,
      endedAt: now,
      result: { summary: "Held summary", firstKeptEntryId: "answer-1", tokensBefore: 150_000 },
    },
    sessionDiffBaseline: { version: 1, sessionId: entry.sessionId, root: "/synthetic", files: [] },
    sessionDiffBaselineCapture: { version: 1, captureId: "capture-2", status: "pending" },
  };
  for (const published of [next, entry]) {
    state.put(key, published);
    expect(revisions().every((revision) => before.has(revision))).toBe(true);
    expect(state.select(state.selection, opts, retained).entries).toEqual([[key, published]]);
  }
  state.put(key, { ...entry, updatedAt: now + 1 });
  expect(revisions().every((revision) => before.has(revision))).toBe(false);
  expect(state.select(state.selection, opts, retained)).toEqual(state.select(state.fresh(), opts));
});

it("keeps sidebar baselines when fixed query partitions advance through many revisions", () => {
  const state = fixture();
  for (let index = 0; index < 10_000; index++) {
    state.put(`agent:main:retention-${index}`, {
      sessionId: String(index),
      updatedAt: now + index,
      archivedAt: index % 2 ? 0 : undefined,
    });
  }
  const cache = new SessionListViewCache();
  const sidebar = [{ key: "retained-sidebar", kind: "direct" as const, updatedAt: now }];
  cache.setRows(cache.get("sidebar"), sidebar, true);
  const queries = [100, 150, 200, 250].map((limit) => ({ limit, archived: "all" as const }));
  const read = (opts: (typeof queries)[number]) => {
    const view = cache.get(String(opts.limit));
    view.selection = state.select(state.selection, opts, cache.partitions(view));
    cache.update(view);
    return view;
  };
  try {
    const initialBytes = queries.map((opts) => read(opts).bytes);
    const partitions = state.selection.read().partitions!.filter((part) => part.entries.size);
    const keys = partitions.map((partition) => partition.entries.keys().next().value!);
    const oldRevisions: object[] = [];
    for (let round = 0; round < 32; round++) {
      for (const [index, key] of keys.entries()) {
        oldRevisions.push(partitions[index]!.revision);
        state.put(key, { ...state.rows.get(key)!.entry, updatedAt: now + 10_000 + round });
      }
      queries.forEach(read);
    }
    expect(cache.get("sidebar").rows).toBe(sidebar);
    expect(queries.map((opts) => read(opts).bytes)).toEqual(initialBytes);
    for (const opts of queries) {
      const view = read(opts);
      expect(view.selection).toEqual(state.select(state.fresh(), opts));
      expect(oldRevisions.some((revision) => cache.partitions(view).has(revision))).toBe(false);
    }
    const emptied = partitions[0]!;
    const retired = emptied.revision;
    for (const key of emptied.entries.keys()) {
      state.remove(key);
    }
    for (const opts of queries) {
      const view = read(opts);
      expect(cache.partitions(view).has(retired)).toBe(false);
      expect(view.selection).toEqual(state.select(state.fresh(), opts));
    }
  } finally {
    cache.clear();
  }
});

it("keeps concurrent audience baselines under a daytime roster's selection pressure", () => {
  const state = fixture();
  for (let index = 0; index < 60_000; index++) {
    state.put(`agent:main:${index % 5 ? "subagent:" : ""}day-${index}`, {
      sessionId: String(index),
      updatedAt: now + index,
      lastInteractionAt: now + index,
      createdActor: { type: "human", source: "profile", id: index % 2 ? "ada" : "bob" },
      ...(index % 5 ? { parentSessionKey: "agent:main:day-0" } : {}),
      ...(index % 7 === 0 ? { archivedAt: now - 1000 } : {}),
    });
  }
  const queries = new Map<string, SessionsListParams>();
  for (let connection = 0; connection < 70; connection++) {
    for (const sortBy of ["updatedAt", "lastInteractionAt", "activity"] as const) {
      queries.set(`${connection % 22}:${sortBy}`, { sortBy, archived: "all", limit: 200 });
    }
    queries.set(`${connection % 22}:counts`, {
      limit: 1,
      includeOwnerSessionCounts: true,
      excludeSubagents: true,
      excludeCron: true,
      excludeSystem: true,
      excludeDock: true,
    });
  }
  const cache = new SessionListViewCache();
  const controls = new Map<string, SessionListViewCache>();
  const baselines = new Map<string, string>();
  const presented = new WeakMap<SessionEntry, GatewaySessionRow>();
  let unknownBases = 0;
  const differentReplies: string[] = [];
  try {
    for (let round = 0; round < 2; round++) {
      if (round) {
        const key = "agent:main:subagent:day-59999";
        state.put(key, { ...state.rows.get(key)!.entry, updatedAt: now + 60_000 });
      }
      for (const [key, opts] of queries) {
        const selection = cache.get(`selection:${key}`);
        selection.selection = state.select(state.selection, opts, cache.partitions(selection));
        cache.update(selection);
        if (opts.includeOwnerSessionCounts) {
          expect(selection.selection.ownerSessionCounts?.length).toBe(2);
          continue;
        }
        const rows = selection.selection.entries.map(([rowKey, entry]) => {
          let row = presented.get(entry);
          if (!row) {
            row = Object.freeze({ key: rowKey, kind: "direct", updatedAt: entry.updatedAt });
            presented.set(entry, row);
          }
          return row;
        });
        const view = cache.get(`rows:${key}`);
        cache.setRows(view, rows, true);
        const control = controls.get(key) ?? new SessionListViewCache();
        controls.set(key, control);
        const witness = control.get(key);
        control.setRows(witness, rows, true);
        const baseline = baselines.get(key);
        const actual = shareSidebarSessionRows(rows, baseline, view.rowHistory);
        const expected = shareSidebarSessionRows(rows, baseline, witness.rowHistory);
        if (round) {
          unknownBases += Number(getSessionListBaseMiss(actual) === "unknown-base");
          if (JSON.stringify(actual) !== JSON.stringify(expected)) {
            differentReplies.push(key);
          }
          expect(expected.rowsDelta?.order).toHaveLength(200);
          expect(expected.sessions).toHaveLength(1);
        }
        baselines.set(key, `delta:${actual.rowsRevision}`);
      }
    }
    expect(unknownBases).toBe(0);
    expect(differentReplies).toEqual([]);
  } finally {
    cache.clear();
    controls.forEach((control) => control.clear());
  }
});

it("streams owner counts through archive partitions and trusts admitted agent identities", () => {
  const state = fixture();
  for (let index = 0; index < 1024; index++) {
    state.put(`agent:main:stream-${index}`, {
      sessionId: String(index),
      updatedAt: index,
      archivedAt: index % 2 ? 0 : undefined,
    });
  }
  state.put("agent:ops:other-agent", { sessionId: "other-agent", updatedAt: now });
  const partitions = state.selection.read().partitions!;
  const largestPartition = Math.max(...partitions.map((part) => part.entries.size));
  let archived: boolean | "all" = false;
  let read = 0;
  const spies = partitions.flatMap((part) => {
    const visit = (entry: SessionEntry) => {
      expect(entry.archivedAt !== undefined).toBe(part.archived);
      expect(archived === "all" || part.archived === archived).toBe(true);
      read++;
    };
    const each = part.entries.forEach.bind(part.entries);
    const direct = vi.spyOn(part.entries, "forEach").mockImplementation((callback) => {
      each((pair, key, map) => {
        visit(pair[1]);
        callback(pair, key, map);
      });
    });
    const values = part.entries.values.bind(part.entries);
    const iterated = vi.spyOn(part.entries, "values").mockImplementation(function* () {
      for (const pair of values()) {
        visit(pair[1]);
        yield pair;
      }
      return undefined;
    });
    return [direct, iterated];
  });
  let filtered = 0;
  const filter = listFilters.filterSessionEntries;
  using normalized = vi.spyOn(sessionKeys, "normalizeAgentIdSelectorStrict");
  using lenient = vi.spyOn(sessionKeys, "normalizeAgentId");
  using _ = vi.spyOn(listFilters, "filterSessionEntries").mockImplementation((params) => {
    expect(read).toBe(filtered);
    const result = filter(params);
    expect(read - filtered).toBeLessThanOrEqual(largestPartition);
    filtered = read;
    return result;
  });
  try {
    for (archived of [false, true, "all"] as const) {
      read = filtered = 0;
      const result = state.select(
        state.selection,
        { archived, limit: 10, agentId: " MAIN ", includeOwnerSessionCounts: true },
        new Map(),
      );
      expect(result.totalCount).toBe(archived === "all" ? 1024 : 512);
      expect(read).toBe(result.totalCount + Number(archived !== true));
      expect(new Set(normalized.mock.calls.map(([id]) => id))).toEqual(new Set([" MAIN "]));
      expect(lenient.mock.calls.map(([id]) => id)).not.toContain("main");
      expect(lenient.mock.calls.map(([id]) => id)).not.toContain("ops");
      expect(result.entries.map(([, entry]) => entry.sessionId)).toEqual(
        Array.from({ length: 10 }, (_value, index) =>
          String(1023 - Number(archived === false) - index * (archived === "all" ? 1 : 2)),
        ),
      );
    }
  } finally {
    spies.forEach((spy) => spy.mockRestore());
  }
});

it("builds archive partitions only for readers that request them", () => {
  const state = fixture();
  const readArchive = vi.fn(() => undefined);
  for (const key of ["agent:main:one", "agent:main:two", "agent:main:three"]) {
    state.put(key, {
      sessionId: key,
      updatedAt: now,
      get archivedAt() {
        return readArchive();
      },
    });
  }
  readArchive.mockClear();

  const selected = state.selection.read();
  expect(selected.get("agent:main:two")?.entry.sessionId).toBe("agent:main:two");
  expect(readArchive).not.toHaveBeenCalled();
  expect(selected.partitions?.reduce((count, part) => count + part.entries.size, 0)).toBe(3);
  expect(readArchive).toHaveBeenCalledTimes(3);
});

it("returns ordered pages and owner counts from retained partitions", () => {
  const state = fixture();
  const count = 10_800;
  for (let index = 0; index < count; index++) {
    state.put(`agent:main:page-${index}`, {
      sessionId: String(index),
      updatedAt: now + index,
      pinnedAt: now + index,
      createdActor: { type: "human", source: "profile", id: index % 2 ? "bob" : "ada" },
    });
  }
  for (const opts of [
    { limit: 200, offset: 7 },
    { limit: 200, ownerFirst: true },
  ]) {
    const cache = new SessionListViewCache();
    const view = cache.get("page");
    const retained = cache.partitions(cache.partitionOwner(view, "partitions"));
    state.select(state.selection, { ...opts, limit: 1, offset: 0 }, retained);
    const result = state.select(state.selection, opts, retained);
    const shared = Array.from({ length: opts.limit }, (_, i) => count - 1 - (opts.offset ?? 0) - i);
    const owned = opts.ownerFirst ? Array.from({ length: 60 }, (_, i) => count - 2 - i * 2) : [];
    expect(result.entries.map(([, entry]) => entry.sessionId)).toEqual(
      [...owned, ...shared.filter((index) => !owned.includes(index))].map(String),
    );
    expect(result).toMatchObject({
      totalCount: count,
      ownerCount: owned.length,
      hasMore: true,
      nextOffset: (opts.offset ?? 0) + opts.limit,
    });
    expect(result.ownerFacet.map((owner) => owner.id)).toEqual(["ada", "bob"]);
    cache.clear();
  }
  for (const [limit, refilters] of [
    [100, 0],
    [1, 1],
  ] as const) {
    const cache = new SessionListViewCache();
    const retained = cache.partitions(cache.partitionOwner(cache.get("page"), "partitions"));
    state.select(state.selection, { limit }, retained);
    const filter = vi.spyOn(listFilters, "filterSessionEntries");
    const opts = { limit, offset: limit };
    const next = state.select(state.selection, opts, retained);
    expect(filter).toHaveBeenCalledTimes(refilters);
    filter.mockRestore();
    expect(next).toEqual(state.select(state.fresh(), opts));
    cache.clear();
  }
});

it.for([0x12e7, 0x4b91])("matches fresh selection after seeded write sequences (%i)", (seed) => {
  const state = fixture();
  let randomState = seed;
  const random = (limit: number) => {
    randomState = (Math.imul(randomState, 1_664_525) + 1_013_904_223) >>> 0;
    return (randomState >>> 8) % limit;
  };
  const keys = Array.from({ length: 96 }, (_, index) =>
    index === 0
      ? "global"
      : index === 1
        ? "unknown"
        : index === 2
          ? "agent:main:cron:fixture"
          : `agent:${index % 3 === 0 ? "ops" : "main"}:row-${index}`,
  );
  const initial = (key: string, index: number): SessionEntry => ({
    sessionId: `${key}-session`,
    updatedAt: now - index * 60_000,
    createdAt: now - index * 60_000,
    lastInteractionAt: index % 4 ? now - index * 60_000 : undefined,
    label: index % 2 ? "alpha" : "beta",
    category: index % 2 ? "work" : "personal",
    projectId: index % 2 ? "one" : "two",
    spawnedWorkspaceDir: index % 2 ? "/one" : "/two",
    boardFace: index % 2 ? "chat" : "dashboard",
    createdActor: { type: "human", source: "profile", id: index % 2 ? "ada" : "bob" },
    participants: [{ identity: { type: "profile", id: index % 2 ? "ada" : "bob" } }],
  });
  for (const [index, key] of keys.entries()) {
    state.put(key, initial(key, index));
  }
  const queries: SessionsListParams[] = [
    ...(["updatedAt", "lastInteractionAt", "activity"] as const).map((sortBy) => ({
      sortBy,
      limit: 1,
    })),
    ...(["updatedAt", "lastInteractionAt", "activity"] as const).flatMap((sortBy) =>
      ([false, true, "all"] as const).map((archived) => ({
        sortBy,
        archived,
        limit: 5,
        offset: 2,
      })),
    ),
    ...([
      { label: "alpha" },
      { search: "alpha" },
      { search: "nonexistent" },
      { boardFace: "dashboard" },
      { group: "work" },
      { projectId: "one" },
      { workspaceDir: "/one" },
      { requireLastInteraction: true },
      { pinned: true },
      { agentId: "ops" },
      { excludeSystem: true, excludeDock: true, excludeSubagents: true, excludeCron: true },
      { hasBoard: true },
      { creatorId: "ada", ownerFirst: true },
      { ownerId: "bob", involvingMe: true },
      { profileRelation: { profileId: "ada", relationship: "involving" } },
      { profileRelation: { profileId: "bob", relationship: "owned" } },
      { activeMinutes: 15, sortBy: "activity" },
    ] satisfies SessionsListParams[]),
  ].map((query): SessionsListParams =>
    Object.assign(
      {
        archived: "all",
        limit: 7,
        includeGlobal: true,
        includeUnknown: true,
        includeOwnerSessionCounts: true,
      } satisfies SessionsListParams,
      query,
    ),
  );
  const retained = queries.map(() => new Map<object, SessionListFilteredEntries>());
  const check = () => {
    const fresh = state.fresh();
    for (const [index, query] of queries.entries()) {
      expect(state.select(state.selection, query, retained[index])).toEqual(
        state.select(fresh, query),
      );
    }
    for (const profileId of ["ada", "bob"]) {
      expect([...state.selection.createdEntries(new Set([profileId]))]).toEqual([
        ...fresh.createdEntries(new Set([profileId])),
      ]);
    }
  };
  check();
  for (let step = 0; step < 72; step++) {
    const index = random(keys.length);
    const key = keys[index]!;
    const previous = state.rows.get(key);
    const entry = previous?.entry ?? initial(key, index);
    const value = random(2) === 0;
    const operation = random(22);
    if (operation === 0) {
      state.remove(key);
    } else if (operation >= 20) {
      state.put(
        key,
        entry,
        operation === 20 ? { hasBoard: value } : { path: value ? storePath : outsidePath },
      );
    } else {
      const patches: Partial<SessionEntry>[] = [
        { updatedAt: now + step + 1 },
        { lastInteractionAt: value ? now + step + 1 : undefined },
        { lastActivityAt: value ? now + step + 1 : undefined },
        { archivedAt: value ? 0 : undefined },
        {
          pinnedAt: value ? now + step : undefined,
          sidebarRoot: value,
          parentSessionKey: keys[4],
        },
        { label: value ? "alpha" : "beta" },
        { category: value ? "work" : "personal" },
        { projectId: value ? "one" : "two" },
        { spawnedCwd: value ? "/one" : undefined, spawnedWorkspaceDir: "/two" },
        { boardFace: value ? "chat" : "dashboard" },
        {
          createdActor: value
            ? { type: "human", source: "profile", id: "ada" }
            : { type: "system", id: "fixture" },
        },
        { owner: { actor: { type: "human", id: value ? "ada" : "bob" } } },
        { participants: value ? [{ identity: { type: "profile", id: "ada" } }] : [] },
        {
          profileInvolvement: { key, profiles: { ada: { hidden: value, updatedAt: now + step } } },
        },
        { heartbeatIsolatedBaseSessionKey: value ? keys[4] : undefined },
        {
          createdSurface: value ? "plugin-dock" : undefined,
          spawnedBy: value ? keys[4] : undefined,
        },
        {
          sessionId: `${key}-replacement-${step}`,
          lifecycleRevision: `generation-${step}`,
        },
        {
          inputTokens: step,
          estimatedCostUsd: step / 100,
          activeWriterRunId: `writer-${step}`,
        },
        {
          startedAt: now + step,
          abortedLastRun: value,
          pendingFinalDelivery: value
            ? { kind: "transport-only", createdAt: now + step }
            : undefined,
        },
      ];
      state.put(key, { ...entry, ...patches[operation - 1] });
    }
    check();
  }
});

it("reuses retained partitions for includePeople without involvingProfileId", () => {
  const state = fixture();
  for (let index = 0; index < 1024; index++) {
    state.put(`agent:main:people-${index}`, {
      sessionId: `people-${index}`,
      updatedAt: now + index,
      createdActor: { type: "human", source: "profile", id: index % 3 === 0 ? "bob" : "ada" },
      participants: index % 5 === 0 ? [{ identity: { type: "profile", id: "bob" } }] : undefined,
    });
  }
  const opts: SessionsListParams = { limit: 10, includePeople: true };
  const retained = new Map<object, SessionListFilteredEntries>();
  const filterSpy = vi.spyOn(listFilters, "filterSessionEntries");
  try {
    const first = state.select(state.selection, opts, retained);
    const baseline = state.select(state.fresh(), opts);
    expect(first).toEqual(baseline);
    expect(retained.size).toBeGreaterThan(1);

    filterSpy.mockClear();
    const second = state.select(state.selection, opts, retained);
    expect(filterSpy).toHaveBeenCalledTimes(0);
    expect(second).toEqual(baseline);

    state.put("agent:main:people-7", {
      sessionId: "people-7",
      updatedAt: now + 5_000,
      createdActor: { type: "human", source: "profile", id: "bob" },
      participants: [
        { identity: { type: "legacy", actorType: "human", source: null, id: "legacy-1" } },
      ],
    });
    filterSpy.mockClear();
    const afterMutation = state.select(state.selection, opts, retained);
    expect(filterSpy).toHaveBeenCalledTimes(1);
    expect(afterMutation.peopleIncomplete).toBe(true);
    expect(afterMutation).toEqual(state.select(state.fresh(), opts));

    const emptyRetained = new Map<object, SessionListFilteredEntries>();
    const emptyOpts: SessionsListParams = { archived: true, limit: 10, includePeople: true };
    expect(state.select(state.selection, emptyOpts, emptyRetained)).toEqual(
      state.select(state.fresh(), emptyOpts),
    );
  } finally {
    filterSpy.mockRestore();
  }
});
