import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import * as registry from "../agents/subagents/registry/subagent-registry-read.js";
import {
  persistRegistryFixture,
  saveSubagentRegistryToSqlite,
} from "../agents/subagents/registry/subagent-registry-state.fixture.test-support.js";
import type { SubagentRunRecord } from "../agents/subagents/registry/subagent-registry.types.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  assignSessionOwner,
  deleteSessionEntryLifecycle,
  patchSessionEntryCore,
  replaceSessionEntrySync,
  updateSessionProfileInvolvementAsync,
} from "../config/sessions/session-accessor.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { registerOpenClawAgentDatabase } from "../state/openclaw-agent-db-registry.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createSessionConversationTestRegistry } from "../test-utils/session-conversation-registry.js";
import { registerRpcSourceForTest } from "./server-methods/rpc-source-fixtures.test-support.js";
import { requestContext } from "./server-methods/sessions-read-cache.test-support.js";
import { createSessionIdentityProjection } from "./session-identity-projection.js";
import { retainSessionListForegroundWork } from "./session-projection-work.js";
import { createSessionRowChildActivity } from "./session-row-child-activity.js";
import { prepareProjectedSessionPresentation } from "./session-row-presentation.js";
import { create as createSessionRow, selectionRow } from "./session-row-projection-record.js";
import { createSessionRowProjection } from "./session-row-projection.js";
import { holdSubagentExecution } from "./session-row-projection.read-fixture.test-support.js";
import { createSessionRowProjectionFixture } from "./session-row-projection.test-support.js";
import { selectMatchingSessionRows } from "./session-row-scope.js";
import { createSessionRowSelection } from "./session-row-selection.js";
import * as childDisplay from "./session-utils-display.js";
import {
  filterAndSortSessionEntries,
  listProjectedSessions,
  prepareProjectedSessionList,
  prepareSessionRowSelection,
} from "./session-utils-list.js";
import {
  buildSessionListRowMetadataContext,
  projectSessionRowChildLinks,
} from "./session-utils-projection.js";
import { claimRpcSourceForTest } from "./test-helpers.rpc-source.js";

type ListOptions = Parameters<typeof listProjectedSessions>[0];
const listRows = (projection: ListOptions["projection"], opts: ListOptions["opts"], key?: string) =>
  listProjectedSessions({ projection, opts, key });

function writeMain(sessionKey: string, entry: Partial<SessionEntry>) {
  replaceSessionEntrySync(
    { agentId: "main", sessionKey },
    { sessionId: sessionKey, updatedAt: 1, ...entry },
  );
}

const rowKeys = (result: Awaited<ReturnType<typeof listProjectedSessions>>) =>
  result.sessions.map((row) => row.key);

beforeEach(() => {
  setActivePluginRegistry(createSessionConversationTestRegistry());
});

afterEach(() => {
  resetPluginRuntimeStateForTest();
});

it("returns broad selections in insertion order without looking up each row again", () => {
  const first = { agentId: "main", storeTarget: { agentId: "main", storePath: "primary" } };
  const second = { agentId: "other", storeTarget: { agentId: "other", storePath: "secondary" } };
  const rows = new Map([
    ["z", first],
    ["a", second],
  ]);
  const params = {
    rows,
    indexes: {
      byKey: new Map([["key:one", new Set(["z"])]]),
      byStore: new Map([["secondary", new Set(["a"])]]),
      byAgent: new Map([["main", new Set(["z"])]]),
    },
    scope: undefined,
  };
  using get = vi.spyOn(rows, "get");
  const all = selectMatchingSessionRows(params, {});
  expect(all).toEqual([first, second]);
  expect(get).not.toHaveBeenCalled();
  all.reverse();
  expect(selectMatchingSessionRows(params, {})).toEqual([first, second]);
  expect(selectMatchingSessionRows(params, { key: "one" })).toEqual([first]);
  expect(selectMatchingSessionRows(params, { storePath: "secondary" })).toEqual([second]);
  expect(selectMatchingSessionRows(params, { agentId: "main" })).toEqual([first]);
  expect(selectMatchingSessionRows(params, { key: "missing" })).toEqual([]);
});

it("keeps configured session selection consistent with legacy agent ID normalization", () => {
  const agentId = `_${"a".repeat(62)}-`;
  const storePath = "/synthetic/configured.sqlite";
  const agents = new Set(["main", agentId]);
  const selection = createSessionRowSelection(
    { acp: { allowedAgents: [`${agentId}b`] } },
    {
      path: storePath,
      paths: new Map([[storePath, 0]]),
      configuredAgentIds: agents,
      ownerAgentIds: agents,
    },
    false,
    () => buildSessionListRowMetadataContext({ now: 1 }),
  );
  for (const key of [`agent:${agentId}:main`, "agent:MAIN:main"]) {
    const entry = { sessionId: key, updatedAt: 1 };
    selection.add({
      ...createSessionRow(
        { key, agentId: "main", storeTarget: { agentId: "main", storePath } },
        entry,
      ),
      entry,
    });
  }
  expect([...selection.read().entries(false)].map(([key]) => key)).toEqual(["agent:MAIN:main"]);
});

it("selects canonical participant involvement without reading display fields", () => {
  const cfg = { agents: { entries: { main: {} } } };
  const label = vi.fn(() => "Participant display");
  const context = buildSessionListRowMetadataContext({ now: 1 });
  context.identityProjection = createSessionIdentityProjection();
  for (const [id, profileId] of [
    ["alias", "ada"],
    ["ada", "ada"],
    ["bob", "bob"],
  ] as const) {
    context.userProfileIdentityById.set(id, {
      kind: "resolved",
      profileId,
      get label() {
        return label();
      },
      avatarUrl: "/synthetic/avatar",
    });
  }
  const storePath = "/synthetic/involvement.sqlite";
  const agents = new Set(["main"]);
  const selection = createSessionRowSelection(
    cfg,
    {
      path: storePath,
      paths: new Map([[storePath, 0]]),
      agentId: "main",
      configuredAgentIds: agents,
      ownerAgentIds: agents,
    },
    false,
    () => context,
  );
  const key = "agent:main:participants";
  const put = (entry: SessionEntry) =>
    selection.add({
      ...createSessionRow(
        { key, agentId: "main", storeTarget: { agentId: "main", storePath } },
        entry,
      ),
      entry,
    });
  const entry: SessionEntry = {
    sessionId: key,
    updatedAt: 1,
    participants: [
      { identity: { type: "profile", id: "alias" } },
      { identity: { type: "profile", id: "ada" } },
      { identity: { type: "agent", id: "main" } },
      { identity: { type: "legacy", actorType: "human", source: null, id: "bob" } },
    ],
    profileInvolvement: {
      key,
      profiles: { ada: { hidden: true, updatedAt: 1 }, bob: { hidden: false, updatedAt: 1 } },
    },
  };
  put(entry);
  const keys = (id: string, personal: boolean) => [
    ...selection.read().involvementKeys(id, personal),
  ];
  expect(keys("ada", false)).toEqual([key]);
  expect(keys("ada", true)).toEqual([]);
  expect(keys("bob", false)).toEqual([]);
  expect(keys("bob", true)).toEqual([key]);
  expect(label).not.toHaveBeenCalled();
  context.userProfileIdentityById.set("alias", {
    kind: "resolved",
    profileId: "bob",
    avatarUrl: "/synthetic/avatar",
  });
  context.identityProjection.invalidate();
  expect(keys("bob", false)).toEqual([key]);
  put({ ...entry, participants: [], profileInvolvement: undefined });
  expect(keys("ada", false)).toEqual([]);
  expect(keys("bob", true)).toEqual([]);
});

it("updates empty involvement and creator indexes across row changes and topology resets", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    let cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const ada = ensureProfileForEmail("selection-ada@example.test");
    const bob = ensureProfileForEmail("selection-bob@example.test");
    const actor = (id: string) => ({ type: "human" as const, source: "profile" as const, id });
    const key = "agent:main:authored";
    const empty = "agent:main:initially-empty";
    writeMain(key, { createdActor: actor(bob.id) });
    writeMain(empty, {});
    const release = retainSessionListForegroundWork();
    const projection = await createSessionRowProjection({
      cfg,
      getConfig: () => cfg,
      modelCatalog: [],
    });
    const opts = { configuredAgentsOnly: true };
    const created = async (creatorId: string) =>
      rowKeys(await listRows(projection, { ...opts, creatorId }));
    const involvement = (profileId: string, personal: boolean) => [
      ...prepareSessionRowSelection(projection, opts, { ordered: true }).involvementKeys(
        profileId,
        personal,
      ),
    ];
    try {
      expect(await created(bob.id)).toEqual([key]);
      expect(involvement(ada.id, true)).toEqual([]);
      expect(involvement(ada.id, false)).toEqual([]);
      const involvementScope = { agentId: "main", sessionKey: empty };
      const involvementParams = { expectedSessionId: empty, profileIds: [ada.id] };
      await updateSessionProfileInvolvementAsync(involvementScope, {
        ...involvementParams,
        change: { kind: "mention", source: { generation: "selection", sequence: 1, timestamp: 1 } },
      });
      await listRows(projection, opts);
      expect(involvement(ada.id, true)).toEqual([empty]);
      expect(involvement(ada.id, false)).toEqual([empty]);
      await updateSessionProfileInvolvementAsync(involvementScope, {
        ...involvementParams,
        change: { kind: "visibility", hidden: true },
      });
      await listRows(projection, opts);
      expect(involvement(ada.id, true)).toEqual([]);
      expect(involvement(ada.id, false)).toEqual([empty]);
      await patchSessionEntryCore({ agentId: "main", sessionKey: key }, () => ({
        label: "Renamed incrementally",
        updatedAt: 3,
      }));
      expect(await created(ada.id)).toEqual([]);
      expect((await listRows(projection, { ...opts, creatorId: bob.id })).sessions).toMatchObject([
        { key, label: "Renamed incrementally" },
      ]);
      expect(involvement(ada.id, false)).toEqual([empty]);
      expect(involvement(bob.id, false)).toEqual([key]);

      const added = "agent:ops:topology-added";
      replaceSessionEntrySync(
        { agentId: "ops", sessionKey: added },
        { sessionId: "topology-added", updatedAt: 2, createdActor: actor(ada.id) },
      );
      cfg = { agents: { entries: { main: {}, ops: {} } } };
      setRuntimeConfigSnapshot(cfg);
      expect(await created(ada.id)).toEqual([added]);
      expect(await created(bob.id)).toEqual([key]);
      expect(involvement(ada.id, true)).toEqual([added]);
      cfg = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      expect(await created(ada.id)).toEqual([]);
      expect(await created(bob.id)).toEqual([key]);
      expect(involvement(ada.id, false)).toEqual([empty]);
    } finally {
      projection.dispose();
      release();
    }
  });
});

it("maintains list order across metadata changes and archived-row rematerialization", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {} } } };
    const first = "agent:main:first";
    const second = "agent:main:second";
    for (const [sessionKey, updatedAt, lastInteractionAt] of [
      [first, 2, 1],
      [second, 1, 2],
    ] as const) {
      writeMain(sessionKey, { updatedAt, lastInteractionAt });
    }
    const release = retainSessionListForegroundWork();
    const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
    try {
      const list = async (sortBy?: "lastInteractionAt" | "activity") =>
        (await listRows(projection, { limit: 1, sortBy })).sessions;
      expect((await list())[0]?.key).toBe(first);
      expect((await list("lastInteractionAt"))[0]?.key).toBe(second);
      expect((await list("activity"))[0]?.key).toBe(second);
      expect((await list())[0]?.key).toBe(first);
      writeMain(second, { updatedAt: 1, lastInteractionAt: 2, pinnedAt: 3 });
      expect(rowKeys(await listRows(projection, { limit: 1, pinned: true }))).toEqual([second]);
      expect((await list())[0]?.key).toBe(second);
      writeMain(second, { updatedAt: 1, lastInteractionAt: 2 });
      expect(rowKeys(await listRows(projection, { limit: 1, pinned: true }))).toEqual([]);
      expect((await list())[0]?.key).toBe(first);
      const retained = createSessionRowSelection(
        cfg,
        projection.state.scope({}),
        false,
        () => projection.state.rowContext,
      );
      const publish = () =>
        retained.add(selectionRow(projection.capture({ agentId: "main", key: first })!)!);
      publish();
      const partitions = retained.read().partitions!;
      const before = partitions.map((partition) => partition.revision);
      {
        using maps = vi.spyOn(globalThis, "Map");
        publish();
        expect(maps).not.toHaveBeenCalled();
      }
      expect(partitions.every((partition, index) => partition.revision === before[index])).toBe(
        true,
      );
      writeMain(first, { updatedAt: 2, lastInteractionAt: 1, label: "Metadata only" });
      publish();
      expect(partitions.some((partition, index) => partition.revision !== before[index])).toBe(
        true,
      );
      expect(retained.read().get(first)?.entry.label).toBe("Metadata only");
      const search = async (text: string, archived: boolean | "all" = "all") =>
        rowKeys(await listRows(projection, { search: text, archived }));
      expect(await search("changed metadata")).toEqual([]);
      writeMain(second, { updatedAt: 3, label: "Changed metadata" });
      expect((await list())[0]).toMatchObject({ key: second, label: "Changed metadata" });
      expect(await search("CHANGED—metadata")).toEqual([second]);
      writeMain(second, { updatedAt: 3, label: "Replacement title" });
      expect(await search("changed metadata")).toEqual([]);
      expect(await search("replacement title")).toEqual([second]);
      const third = "agent:main:third";
      writeMain(third, { updatedAt: 4, lastInteractionAt: 3 });
      expect((await list())[0]?.key).toBe(third);
      expect((await list("lastInteractionAt"))[0]?.key).toBe(third);
      expect(await listRows(projection, { limit: 1, offset: 1 })).toMatchObject({
        totalCount: 3,
        nextOffset: 2,
        hasMore: true,
        sessions: [{ key: second }],
      });
      writeMain(third, { updatedAt: 4, lastInteractionAt: 3, archivedAt: 0 });
      expect(await search("agent:main:third", true)).toEqual([third]);
      expect(await search("agent:main:third", false)).toEqual([]);
      expect((await list())[0]?.key).toBe(second);
      expect(await listRows(projection, { archived: true, limit: 1 })).toMatchObject({
        sessions: [{ key: third }],
        totalCount: 1,
        hasMore: false,
      });
      const archivedQuery = { agentId: "main", key: third };
      sessionChanges.emit({ all: true, scope: "catalog" });
      await projection.ensureMaterialized();
      expect(projection.capture(archivedQuery)?.materialized).toBeUndefined();
      const rematerialized = await listRows(projection, { archived: true });
      expect(rowKeys(rematerialized)).toEqual([third]);
      expect(rematerialized.totalCount).toBe(1);
      expect(projection.capture(archivedQuery)?.materialized).toBeDefined();
      expect((await list())[0]?.key).toBe(second);
      await deleteSessionEntryLifecycle({
        agentId: "main",
        storePath: projection.capture({ agentId: "main", key: third })!.storeTarget.storePath,
        archiveTranscript: false,
        target: { canonicalKey: third, storeKeys: [third] },
      });
      const remaining = await listRows(projection, { archived: "all", sortBy: "activity" });
      expect(rowKeys(remaining)).toEqual([second, first]);
      expect(remaining).toMatchObject({ totalCount: 2, nextOffset: null, hasMore: false });
      writeMain(first, { updatedAt: 2, lastInteractionAt: 1, pinnedAt: 10 });
      expect((await list())[0]?.key).toBe(first);
      expect((await list("activity"))[0]?.key).toBe(second);
      expect((await list("lastInteractionAt"))[0]?.key).toBe(first);
      for (const sidebarRoot of [false, true, false]) {
        writeMain(first, {
          updatedAt: 2,
          lastInteractionAt: 1,
          pinnedAt: 10,
          parentSessionKey: second,
          sidebarRoot,
        });
        expect((await list())[0]?.key).toBe(sidebarRoot ? first : second);
        expect(
          (await listRows(projection, { pinned: true })).sessions.map((row) => row.key),
        ).toEqual(sidebarRoot ? [first] : []);
      }
      writeMain(first, { updatedAt: 2, lastInteractionAt: 1, label: "Unpinned" });
      expect((await list())[0]?.key).toBe(second);
      projection.onSelectionChange(() => {
        throw new Error("Synthetic selection observer failure");
      });
      writeMain(first, { updatedAt: 5, label: "Changed despite observer failure" });
      expect((await list())[0]).toMatchObject({
        key: first,
        label: "Changed despite observer failure",
      });
      projection.dispose();
      expect(projection.selectEntries()).toEqual([]);
    } finally {
      projection.dispose();
      release();
    }
  });
});

it("refreshes agent owner facets when the sidebar roster changes", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    let cfg: OpenClawConfig = {
      agents: { entries: { main: {}, owner: {} } },
      acp: { allowedAgents: ["transport"] },
    };
    setRuntimeConfigSnapshot(cfg);
    const key = "agent:main:owned";
    const entry = {
      sessionId: "owned",
      updatedAt: 1,
    };
    replaceSessionEntrySync({ agentId: "main", sessionKey: key }, entry);
    assignSessionOwner(
      { agentId: "main", sessionKey: key },
      { owner: { type: "agent", id: "owner" }, assignedBy: { type: "system", id: "test" } },
    );
    const acpKey = "agent:main:acp-owner";
    writeMain(acpKey, { sessionId: "acp-owner", updatedAt: 2, archivedAt: 3 });
    assignSessionOwner(
      { agentId: "main", sessionKey: acpKey },
      { owner: { type: "agent", id: "transport" }, assignedBy: { type: "system", id: "test" } },
    );
    const projection = await createSessionRowProjection({
      cfg,
      getConfig: () => cfg,
      modelCatalog: [],
    });
    try {
      const list = (scoped = true) =>
        listRows(projection, {
          agentId: scoped ? "main" : undefined,
          configuredAgentsOnly: true,
          includeGlobal: true,
          includeUnknown: true,
          rowMode: "sidebar",
          limit: 200,
          archived: "all",
        });
      expect((await list(false)).owners?.map(({ id }) => id)).toEqual(["owner"]);
      expect((await list()).owners?.map(({ id }) => id)).toEqual(["owner"]);
      const searchOwned = async (search: string, ownerId: string) =>
        rowKeys(await listRows(projection, { archived: "all", search, ownerId }));
      expect(await searchOwned("owned", "owner")).toEqual([key]);
      await patchSessionEntryCore({ agentId: "main", sessionKey: key }, () => ({
        label: "Metadata changed",
      }));
      expect(await searchOwned("metadata changed", "owner")).toEqual([key]);
      expect(await searchOwned("metadata changed", "main")).toEqual([]);
      expect((await list()).owners?.map(({ id }) => id)).toEqual(["owner"]);
      cfg = { ...cfg, agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      expect((await list()).owners).toEqual([]);
      expect((await list(false)).owners).toEqual([]);
      cfg = { ...cfg, agents: { entries: { main: {}, owner: {} } } };
      setRuntimeConfigSnapshot(cfg);
      expect((await list()).owners?.map(({ id }) => id)).toEqual(["owner"]);
      expect((await list(false)).owners?.map(({ id }) => id)).toEqual(["owner"]);
    } finally {
      projection.dispose();
    }
  });
});

it("selects an exact row before pagination while retaining discovery filters", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {} } } };
    const key = "agent:main:target";
    for (let index = 0; index < 7; index++) {
      const sessionKey = index === 0 ? key : `${key}-${index}`;
      writeMain(sessionKey, { sessionId: `transcript-${index}`, updatedAt: index + 1 });
    }
    const projection = await createSessionRowProjection({ cfg });
    try {
      const page = await listRows(projection, { agentId: "main", search: key, limit: 5 });
      expect(rowKeys(page)).not.toContain(key);
      const exact = await listRows(projection, { agentId: "main", limit: 1 }, key);
      expect(exact.sessions).toMatchObject([{ key, sessionId: "transcript-0" }]);
      writeMain(key, { sessionId: "transcript-0", updatedAt: 8, archivedAt: 8 });
      const hidden = await listRows(projection, { agentId: "main", limit: 1 }, key);
      expect(hidden.sessions).toEqual([]);
    } finally {
      projection.dispose();
    }
  });
});

it("keeps only searchable kinds in the ordered roster as rows change kinds and archives", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {} } } };
    const visible = "agent:main:dashboard:visible";
    const archived = "agent:main:dashboard:archived";
    const worker = "agent:main:subagent:worker";
    const spawned = "agent:main:spawned";
    writeMain(visible, { label: "selection test", updatedAt: 1 });
    writeMain(archived, { label: "selection test", updatedAt: 2, archivedAt: 2 });
    writeMain(worker, { label: "selection test", updatedAt: 3 });
    writeMain(spawned, { label: "selection test", updatedAt: 4, spawnedBy: visible });
    const projection = await createSessionRowProjection({ cfg });
    try {
      const opts = { search: "selection test", excludeSubagents: true, limit: 1 };
      const all = { ...opts, archived: "all" } as const;
      expect(await listRows(projection, all)).toMatchObject({
        sessions: [{ key: archived }],
        totalCount: 2,
        nextOffset: 1,
        hasMore: true,
      });
      const ordered = () =>
        prepareProjectedSessionList({ projection, opts: all, now: Date.now() })
          .prepared.entries("all")
          .map(([key]) => key);
      expect(ordered()).toEqual([archived, visible]);
      writeMain(spawned, {
        label: "selection test",
        updatedAt: 4,
        spawnedBy: visible,
        category: "fixture",
      });
      writeMain(visible, { label: "selection test", updatedAt: 5, archivedAt: 5 });
      expect(await listRows(projection, opts)).toMatchObject({
        sessions: [{ key: spawned }],
        totalCount: 1,
        nextOffset: null,
        hasMore: false,
      });
      expect(await listRows(projection, { ...all, offset: 1 })).toMatchObject({
        sessions: [{ key: spawned }],
        totalCount: 3,
        nextOffset: 2,
        hasMore: true,
      });
      expect(ordered()).toEqual([visible, spawned, archived]);
      expect(
        rowKeys(await listRows(projection, { ...all, excludeSubagents: false, limit: 5 })),
      ).toEqual([visible, spawned, worker, archived]);
    } finally {
      projection.dispose();
    }
  });
});

it("filters active sentinels only after selecting their physical store winner", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {}, ops: {} } } };
    const projection = createSessionRowProjectionFixture({ cfg, store: {} });
    const samples = [
      ["shadow-global", "global", "main", "fallback"],
      ["main-global", "global", "main", "primary"],
      ["ops-global", "global", "ops", "primary"],
      ["ops-shadow", "global", "ops", "fallback"],
      ["unknown-winner", "unknown", "ops", "primary"],
      ["unknown-shadow", "unknown", "main", "fallback"],
    ] as const;
    const rows = samples.map(([sessionId, key, agentId, storePath]) => {
      const entry = { sessionId, updatedAt: 1 };
      return {
        ...createSessionRow({ key, agentId, storeTarget: { agentId, storePath } }, entry),
        entry,
      };
    });
    projection.selectEntries = (query) => {
      const identities = query?.candidateSessionIdsOrKeys;
      if (!identities) {
        return rows;
      }
      const keys = new Set(
        rows
          .filter((row) => identities.has(row.key) || identities.has(row.entry.sessionId))
          .map((row) => row.key),
      );
      return rows.filter((row) => keys.has(row.key));
    };
    projection.state.scope = () => ({
      targets: rows.map((row) => row.storeTarget),
      paths: new Map([
        ["primary", 0],
        ["fallback", 1],
      ]),
      path: "(multiple)",
      agentId: undefined,
      configuredAgentIds: new Set(["main", "ops"]),
      ownerAgentIds: new Set(["main", "ops"]),
    });
    const registrations = await Promise.all(
      [
        ["main", "shadow-global"],
        ["ops", "ops-global"],
        ["main", "unknown-shadow"],
      ].map(async ([agentId, sessionId]) => {
        const [, sessionKey, , storeScope] = samples.find(([id]) => id === sessionId)!;
        const registration = registerRpcSourceForTest({
          storeScope,
          runId: sessionId!,
          agentId,
          sessionId: sessionId!,
          sessionKey,
        });
        const release = await claimRpcSourceForTest(registration.entry!);
        return Object.assign({}, registration, { release });
      }),
    );
    try {
      const { filters } = prepareProjectedSessionList({
        projection,
        context: requestContext(cfg),
        opts: {
          activeOnly: true,
          configuredAgentsOnly: true,
          includeGlobal: true,
          includeUnknown: true,
        },
        now: Date.now(),
        metadataPrepared: true,
      });
      expect(filterAndSortSessionEntries(filters).map(([, entry]) => entry.sessionId)).toEqual([
        "ops-global",
        "unknown-shadow",
      ]);
    } finally {
      for (const registration of registrations) {
        registration.release();
        registration.cleanup();
      }
      projection.dispose();
    }
  });
});

it("selects active lists from running keys without a full-scope build", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {} } } };
    const projection = createSessionRowProjectionFixture({ cfg, store: {} });
    const rows = Array.from({ length: 50 }, (_, index) => {
      const key = `agent:main:dashboard:idle-${index}`;
      const entry = { sessionId: `idle-${index}`, updatedAt: index + 1 };
      return {
        ...createSessionRow(
          { key, agentId: "main", storeTarget: { agentId: "main", storePath: "primary" } },
          entry,
        ),
        entry,
      };
    });
    let fullScans = 0;
    projection.selectEntries = (query) => {
      const identities = query?.candidateSessionIdsOrKeys;
      if (identities) {
        return rows.filter((row) => identities.has(row.key) || identities.has(row.entry.sessionId));
      }
      fullScans++;
      return rows;
    };
    projection.state.scope = () => ({
      targets: [{ agentId: "main", storePath: "primary" }],
      paths: new Map([["primary", 0]]),
      path: "primary",
      agentId: undefined,
      configuredAgentIds: new Set(["main"]),
      ownerAgentIds: new Set(["main"]),
    });
    const registration = registerRpcSourceForTest({
      storeScope: "primary",
      runId: "idle-7",
      agentId: "main",
      sessionId: "idle-7",
      sessionKey: "agent:main:dashboard:idle-7",
    });
    const release = await claimRpcSourceForTest(registration.entry!);
    const list = (activeOnly: boolean) =>
      filterAndSortSessionEntries(
        prepareProjectedSessionList({
          projection,
          context: requestContext(cfg),
          opts: { activeOnly, configuredAgentsOnly: true, limit: 100 },
          now: Date.now(),
          metadataPrepared: true,
        }).filters,
      ).map(([, entry]) => entry.sessionId);
    try {
      expect(list(true)).toEqual(["idle-7"]);
      expect(fullScans).toBe(0);
      expect(list(false)).toHaveLength(50);
    } finally {
      release();
      registration.cleanup();
      projection.dispose();
    }
  });
});

it("rejects duplicate ordinary keys introduced after store admission before filtering or pagination", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg = { agents: { entries: { main: {} } } };
    const primary = resolveOpenClawAgentSqlitePath({ agentId: "main" });
    const secondary = state.statePath("secondary.sqlite");
    const key = "agent:main:original";
    const parent = "agent:main:parent";
    for (const [storePath, sessionKey] of [
      [primary, key],
      [secondary, "agent:main:other"],
    ] as const) {
      replaceSessionEntrySync(
        { agentId: "main", storePath, sessionKey },
        {
          sessionId: sessionKey,
          updatedAt: Date.now(),
          ...(sessionKey === key ? { parentSessionKey: parent } : {}),
        },
      );
      registerOpenClawAgentDatabase({ agentId: "main", path: storePath });
    }
    const projection = await createSessionRowProjection({ cfg });
    try {
      const opts = { configuredAgentsOnly: true };
      expect((await listRows(projection, opts)).sessions).toHaveLength(2);
      const duplicate = { agentId: "main", storePath: secondary, sessionKey: key };
      replaceSessionEntrySync(duplicate, { sessionId: "duplicate", updatedAt: Date.now() + 1 });
      expect(projection.exactSharingTarget(cfg, { agentId: "main", key })).toBeUndefined();
      await expect(listRows(projection, { ...opts, limit: 1, offset: 1 })).rejects.toThrow(
        "duplicate rows resolve to canonical session key",
      );
      await expect(listRows(projection, { ...opts, spawnedBy: parent })).rejects.toThrow(
        "duplicate rows resolve to canonical session key",
      );
      await deleteSessionEntryLifecycle({
        agentId: "main",
        storePath: secondary,
        archiveTranscript: false,
        target: { canonicalKey: key, storeKeys: [key] },
      });
      const result = await listRows(projection, opts);
      expect(rowKeys(result).toSorted()).toEqual([key, "agent:main:other"]);
    } finally {
      projection.dispose();
    }
  });
});

it("pages children by their current controller and retains persistent children", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", env: { OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" } },
    async () => {
      const cfg = { agents: { entries: { main: {}, other: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const now = 1_790_000_000_000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const parent = "agent:main:parent";
      const other = "agent:main:other";
      const key = (name: string) => `agent:main:${name}`;
      for (const [name, fields] of [
        ["spawned", { spawnedBy: parent }],
        ["dashboard:persistent", { parentSessionKey: parent, status: "done", endedAt: 1 }],
        ["expired", { spawnedBy: parent, status: "done", endedAt: 1 }],
        ["moved", { spawnedBy: parent }],
        ["runtime", {}],
      ] as const) {
        writeMain(key(name), { sessionId: name, updatedAt: now, ...fields });
      }
      const crossAgent = "agent:other:child";
      replaceSessionEntrySync(
        { agentId: "other", sessionKey: crossAgent },
        { sessionId: "cross-agent", updatedAt: now, spawnedBy: parent },
      );
      const run = (name: string, controller: string): SubagentRunRecord => ({
        runId: name,
        childSessionKey: key(name),
        requesterSessionKey: controller === parent ? other : parent,
        controllerSessionKey: controller,
        requesterDisplayKey: "synthetic",
        task: "Synthetic child selection",
        cleanup: "keep",
        createdAt: now - 2_000,
        execution: { status: "running", startedAt: now - 1_500 },
        completion: { required: false },
        delivery: { status: "not_required" },
      });
      const runtime = run("runtime", parent);
      const runs = new Map([runtime, run("moved", other)].map((row) => [row.runId, row]));
      using runtimeExecution = holdSubagentExecution(runtime.runId, runtime.childSessionKey);
      using movedExecution = holdSubagentExecution("moved", key("moved"));
      for (const controlledRun of runs.values()) {
        subagentRuns.set(controlledRun.runId, controlledRun);
      }
      saveSubagentRegistryToSqlite(runs);
      const release = retainSessionListForegroundWork();
      const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
      try {
        const opts = { spawnedBy: parent, archived: "all" as const, limit: 2 };
        const list = () => listRows(projection, opts);
        const first = await list();
        expect(rowKeys(first)).toEqual([key("dashboard:persistent"), key("runtime")]);
        expect(first).toMatchObject({ totalCount: 4, nextOffset: 2, hasMore: true });
        const second = await listRows(projection, { ...opts, offset: 2 });
        expect(rowKeys(second)).toEqual([key("spawned"), crossAgent]);
        expect(second).toMatchObject({ totalCount: 4, nextOffset: null, hasMore: false });
        const sentinel = await listRows(projection, { ...opts, spawnedBy: "global" });
        expect(sentinel.sessions).toEqual([]);
        runs.set(runtime.runId, { ...runtime, controllerSessionKey: other });
        subagentRuns.set(runtime.runId, runs.get(runtime.runId)!);
        persistRegistryFixture(runs, [runtime.runId]);
        const moved = await list();
        expect(rowKeys(moved)).toEqual([key("dashboard:persistent"), key("spawned")]);
        expect(moved.totalCount).toBe(3);
        runs.set(runtime.runId, {
          ...runtime,
          controllerSessionKey: undefined,
          requesterSessionKey: parent,
        });
        subagentRuns.set(runtime.runId, runs.get(runtime.runId)!);
        persistRegistryFixture(runs, [runtime.runId]);
        expect((await list()).totalCount).toBe(4);
      } finally {
        projection.dispose();
        runtimeExecution[Symbol.dispose]();
        movedExecution[Symbol.dispose]();
        for (const runId of runs.keys()) {
          subagentRuns.delete(runId);
        }
        release();
        clock.mockRestore();
      }
    },
  );
});

it("keeps promoted off-page chats out of the sidebar disclosure without dropping their original link", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const parent = "agent:main:dashboard:original",
      child = "agent:main:dashboard:child";
    writeMain(parent, { updatedAt: 20 });
    writeMain(child, { parentSessionKey: parent, sidebarRoot: true });
    const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
    try {
      const opts = { archived: "all" as const, limit: 1 };
      const page = await listRows(projection, opts);
      expect(rowKeys(page)).toEqual([parent]);
      expect(page.sessions[0]?.childSessions).toContain(child);
      expect(
        rowKeys(await listRows(projection, { ...opts, spawnedBy: parent, sidebarChildren: true })),
      ).toEqual([]);
      expect(page.sessions[0]?.sidebarMoves?.removed).toEqual([child]);
    } finally {
      projection.dispose();
    }
  });
});

it("does not walk an unrelated idle branch after a sidebar move", async () => {
  const root = "agent:main:dashboard:idle",
    moved = "agent:main:dashboard:moved",
    dest = "agent:main:dashboard:dest";
  const projection = createSessionRowProjectionFixture({
    cfg: { agents: { entries: { main: {} } } },
    store: {
      [root]: { sessionId: root, updatedAt: 30 },
      [root + ":child"]: { sessionId: "idle-child", updatedAt: 1, parentSessionKey: root },
      [moved]: { sessionId: moved, updatedAt: 2, $sidebarParentKey: dest },
      [dest]: { sessionId: dest, updatedAt: 3 },
    },
  });
  try {
    const walk = vi.spyOn(projection, "readLinkedSubagentWork");
    for (let i = 0; i < 2; i++) {
      const page = await listRows(projection, { archived: "all", limit: 1 });
      expect(rowKeys(page)).toEqual([root]);
    }
    expect(walk).not.toHaveBeenCalled();
  } finally {
    projection.dispose();
  }
});

it("reads a moved grandchild once across overlapping original and displayed branches", () => {
  const a = "agent:main:dashboard:root",
    b = "agent:main:dashboard:middle",
    c = "agent:main:dashboard:leaf";
  const middle = { key: b, entry: { sessionId: b, updatedAt: 1, parentSessionKey: a } };
  const leaf = {
    key: c,
    entry: { sessionId: c, updatedAt: 1, parentSessionKey: b, $sidebarParentKey: a },
  };
  const reads: string[] = [];
  const activity = createSessionRowChildActivity(({ key }) => {
    reads.push(key);
    return projectSessionRowChildLinks(key === a ? [middle] : key === b ? [leaf] : []) ?? [];
  });
  activity.readLinkedSubagentWork(
    { key: a },
    buildSessionListRowMetadataContext({ now: 10 }),
    10,
    undefined,
    undefined,
    undefined,
    false,
    (key) => (key === a ? [leaf] : undefined),
  );
  expect(reads.filter((key) => key === c)).toHaveLength(1);
});

function childLink(key: string, parentSessionKey: string) {
  return projectSessionRowChildLinks([
    { key, entry: { sessionId: key, updatedAt: 1, parentSessionKey } },
  ])![0]!;
}

it.each([false, true])("expands each idle diamond once (execution only: %s)", (execution) => {
  const context = buildSessionListRowMetadataContext({ now: 10 });
  const links = new Map<string, ReturnType<typeof childLink>[]>();
  for (let level = 0; level < 6; level++) {
    const parent = String(level);
    const left = childLink(parent + "L", parent);
    const right = childLink(parent + "R", parent);
    const shared = childLink(String(level + 1), right.key);
    links.set(parent, [left, right]);
    links.set(left.key, [shared]);
    links.set(right.key, [shared]);
  }
  const read = vi.fn(({ key }: { key: string }) => links.get(key) ?? []);
  const activity = createSessionRowChildActivity(read);
  using owners = vi.spyOn(registry, "getSubagentChildControllerSessionKey");
  using deadlines = vi.spyOn(context.subagentRuns, "nextChangeAt");
  using unended = vi.spyOn(context.subagentRuns, "hasUnendedRuns");
  const check = (active?: string) =>
    activity.readLinkedSubagentWork(
      { key: "0" },
      context,
      10,
      undefined,
      undefined,
      (link) => link.key === active,
      execution && (() => true),
      undefined,
      { activeOnly: true },
    ).active;
  expect(check()).toBe(false);
  expect
    .soft([
      read.mock.calls.length,
      owners.mock.calls.length,
      deadlines.mock.calls.length,
      unended.mock.calls.length,
    ])
    .toEqual([19, 0, 0, 0]);
  read.mockClear();
  expect(check("6")).toBe(true);
  expect(read).toHaveBeenCalledTimes(18);
});

it("does not reuse a cycle cut or a shortcut through the next root", () => {
  const context = buildSessionListRowMetadataContext({ now: 10 });
  const a = childLink("a", "c");
  const b = childLink("b", "a");
  const c = childLink("c", "b");
  const activity = createSessionRowChildActivity(({ key }) =>
    key === "a" ? [b] : key === "b" ? [c] : [a],
  );
  const scope = { activeOnly: true } as const;
  const run = (link: { key: string }) => link.key === "c";
  const check = (key: string) =>
    activity.readLinkedSubagentWork(
      { key },
      context,
      10,
      undefined,
      undefined,
      run,
      false,
      undefined,
      scope,
    ).active;
  expect(check("c")).toBe(false);
  expect(check("a")).toBe(true);
  expect(check("c")).toBe(false);
});

it("rechecks controller ownership and visibility when a walk is invalidated", () => {
  const context = buildSessionListRowMetadataContext({ now: 10 });
  const middle = childLink("middle", "root");
  const leaf = projectSessionRowChildLinks([
    {
      key: "agent:main:subagent:leaf",
      entry: { sessionId: "leaf", updatedAt: 1, spawnedBy: "middle" },
    },
  ])![0]!;
  const activity = createSessionRowChildActivity(({ key }) => (key === middle.key ? [leaf] : []));
  using controller = vi
    .spyOn(registry, "getSubagentChildControllerSessionKey")
    .mockReturnValue("other");
  const run = (link: { key: string }) => link.key === leaf.key;
  const scope = { activeOnly: true } as const;
  const check = (visible?: () => boolean) =>
    activity.readLinkedSubagentWork(
      { key: "root" },
      context,
      10,
      visible,
      [middle],
      run,
      false,
      undefined,
      scope,
    ).active;
  expect(check()).toBe(false);
  controller.mockReturnValue("middle");
  activity.invalidate(leaf.key);
  expect(check()).toBe(true);
  expect(check(() => false)).toBe(false);
  expect(check()).toBe(true);
});

it("stops at visible work only when deadlines are not needed", () => {
  const context = buildSessionListRowMetadataContext({ now: 10 });
  const middle = childLink("middle", "root");
  const first = childLink("first", "middle");
  const later = childLink("later", "middle");
  const read = vi.fn(({ key }: { key: string }) => (key === "middle" ? [first, later] : []));
  const activity = createSessionRowChildActivity(read);
  using deadlines = vi
    .spyOn(context.subagentRuns, "nextChangeAt")
    .mockImplementation((key) => (key === "later" ? 11 : 20));
  const run = (link: { key: string }) => link.key === "first";
  const root = { key: "root" };
  expect(
    activity.readLinkedSubagentWork(root, context, 10, undefined, [middle], run, false, undefined, {
      activeOnly: true,
    }).active,
  ).toBe(true);
  expect.soft(read.mock.calls.map(([link]) => link.key)).toEqual(["middle"]);
  expect.soft(deadlines.mock.calls.length).toBe(0);
  expect(activity.readLinkedSubagentWork(root, context, 10, undefined, [middle], run)).toEqual({
    active: true,
    expiresAt: 11,
  });
  expect(
    activity.readLinkedSubagentWork(root, context, 10, (key) => key !== "first", [middle], run),
  ).toEqual({ active: false, expiresAt: 11 });
});

it("shares idle descendant work only within one ancestor presentation", () => {
  const keys = Array.from({ length: 25 }, (_, i) => "agent:main:subagent:level-" + i);
  const projection = createSessionRowProjectionFixture({
    cfg: { agents: { entries: { main: {} } } },
    store: Object.fromEntries(
      keys.map((key, i) => [key, { sessionId: key, updatedAt: 1, spawnedBy: keys[i - 1] }]),
    ),
  });
  try {
    const present = (running?: string) => {
      const project = vi.fn(({ canonicalKey }: { canonicalKey: string }) => ({
        active: canonicalKey === running,
      }));
      const presenter = prepareProjectedSessionPresentation(projection, undefined, 10, project);
      const rows = keys.slice(0, -1).map((key) => presenter.snapshot({ key, agentId: "main" }).row);
      expect(rows.map((row) => row?.childSessions)).toEqual(keys.slice(1).map((key) => [key]));
      expect(rows.every((row) => Boolean(row?.hasActiveSubagentRun) === Boolean(running))).toBe(
        true,
      );
      return project.mock.calls.length;
    };
    using prepared = vi.spyOn(childDisplay, "projectPreparedSessionChild");
    expect.soft([present(), prepared.mock.calls.length]).toEqual([71, 47]);
    present(keys.at(-1));
    present();
  } finally {
    projection.dispose();
  }
});
