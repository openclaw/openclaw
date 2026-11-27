import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, test, vi } from "vitest";
import type { SessionsSearchResult } from "../../../packages/gateway-protocol/src/index.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  persistSessionTranscriptTurn,
  upsertSessionEntryCore,
  replaceSessionEntry,
  replaceSessionEntrySync,
} from "../../config/sessions/session-accessor.js";
import { resolveSqliteTranscriptScope } from "../../config/sessions/session-accessor.sqlite-scope.js";
import { replaceSqliteTranscriptEventsInTransaction } from "../../config/sessions/session-accessor.sqlite-transcript-store.js";
import { runSessionColdStorageMaintenance } from "../../config/sessions/session-cold-storage.js";
import {
  addSessionMember,
  removeSessionMember,
} from "../../config/sessions/session-sharing-store.js";
import { readSessionTranscriptIndexStatus } from "../../config/sessions/session-transcript-projection-writer.js";
import * as transcriptSearch from "../../config/sessions/session-transcript-search.js";
import * as sessionTargets from "../../config/sessions/targets-runtime.js";
import { timedMessageEvent } from "../../config/sessions/transcript-message.test-support.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import {
  resolveOpenClawAgentSqlitePath,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { retainSessionListForegroundWork } from "../session-projection-work.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import * as sessionLists from "../session-utils-list.js";
import {
  identifiedClient,
  initializeSessionReadContext,
  listSessions,
  requestContext,
  sessionReadHandlers,
  disposeSessionReadContexts,
} from "./sessions-read-cache.test-support.js";
import type { GatewayClient, GatewayRequestContext, RespondFn } from "./types.js";

afterEach(() => vi.restoreAllMocks());

async function withSearchState(run: () => Promise<void>) {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    try {
      await run();
    } finally {
      await disposeSessionReadContexts();
    }
  });
}

async function search(
  context: GatewayRequestContext,
  client: GatewayClient,
  params: Record<string, unknown>,
) {
  const releaseForeground = retainSessionListForegroundWork();
  try {
    await initializeSessionReadContext(context);
    let response:
      | { ok: boolean; payload?: SessionsSearchResult; error?: { message?: string } }
      | undefined;
    const respond: RespondFn = (ok, payload, error) => {
      response = { ok, payload: payload as SessionsSearchResult, error };
    };
    await expectDefined(
      sessionReadHandlers["sessions.search"],
      "search handler",
    )({
      req: { type: "req", id: "search-scope-test", method: "sessions.search" },
      params,
      context,
      client,
      respond,
      isWebchatConnect: () => false,
    });
    return expectDefined(response, "search response");
  } finally {
    releaseForeground();
  }
}

async function seed(
  agentId: string,
  name: string,
  owner: string,
  text?: string,
  extra: Parameters<typeof upsertSessionEntryCore>[1] = {},
  storePath?: string,
) {
  const sessionKey = `agent:${agentId}:${name}`;
  const sessionId = `${agentId}-${name}`;
  const scope = { agentId, sessionKey, storePath };
  await upsertSessionEntryCore(scope, {
    sessionId,
    updatedAt: Date.now(),
    displayName: name,
    createdActor: { type: "human", source: "profile", id: owner },
    visibility: "shared",
    ...extra,
  });
  if (text) {
    await persistSessionTranscriptTurn(
      { ...scope, sessionId },
      {
        cwd: "/fixture",
        updateMode: "none",
        messages: [{ message: { role: "user", content: text }, now: Date.now() }],
      },
    );
  }
  return sessionKey;
}

const paletteScope = {
  configuredAgentsOnly: true,
  includeGlobal: false,
  includeUnknown: false,
  excludeSubagents: true,
  excludeCron: true,
  excludeSystem: true,
};

test.each(["needle", "会"])(
  "agent recall applies operator privacy before limiting %s",
  async (query) => {
    await withSearchState(async () => {
      const viewer = ensureProfileForEmail("recall-viewer@example.test").id;
      const cfg: OpenClawConfig = {
        agents: { entries: { main: {} } },
        tools: { sessions: { visibility: "all" } },
        gateway: {
          roles: {
            default: "reader",
            definitions: {
              reader: { sessions: { others: "none" }, agents: "*", scopes: ["operator.read"] },
            },
          },
        },
      };
      setRuntimeConfigSnapshot(cfg);
      const visible = await seed(
        "main",
        "allowed-recall",
        viewer,
        `needle 明天下午开会讨论 ${"context ".repeat(30)}`,
        { archivedAt: 1 },
      );
      for (let index = 0; index < 27; index++) {
        await seed("main", `hidden-recall-${index}`, "foreign", "needle 明天下午开会讨论", {
          archivedAt: 1,
        });
      }
      const client = identifiedClient(viewer);
      client.connect.scopes = ["operator.read"];
      const prepare = vi.spyOn(sessionLists, "prepareProjectedSessionList");
      const originalSearch = transcriptSearch.searchSessionTranscripts;
      let batches = 0;
      vi.spyOn(transcriptSearch, "searchSessionTranscripts").mockImplementation(
        (params, database, filter) =>
          originalSearch(
            params,
            database,
            filter &&
              ((keys) => {
                batches++;
                return filter(keys);
              }),
          ),
      );
      const context = requestContext(cfg);
      await initializeSessionReadContext(context);
      const projection = expectDefined(getSessionRowProjection(context), "session rows");
      const materialized = projection.materializedCount;
      const result = await search(context, client, {
        query,
        limit: 1,
        recall: { requesterAgentId: "main", requesterSessionKey: "agent:main:main" },
      });
      expect(result.ok, result.error?.message).toBe(true);
      expect(result.payload?.results.map((hit) => hit.sessionKey)).toEqual([visible]);
      expect(result.payload).not.toHaveProperty("truncated");
      expect(batches).toBeGreaterThan(0);
      // Transcript recall already has the matching keys and needs no list presentation.
      expect(prepare).not.toHaveBeenCalled();
      expect(projection.materializedCount - materialized).toBe(0);
    });
  },
);

test("recall batch verdicts match singleton checks over mixed physical owners", async () => {
  await withSearchState(async () => {
    const viewer = ensureProfileForEmail("recall-mixed@example.test").id;
    const cfg: OpenClawConfig = {
      agents: {
        entries: { main: {}, work: {} },
        defaults: { sandbox: { sessionToolsVisibility: "spawned" } },
      },
      tools: { sessions: { visibility: "all" }, agentToAgent: { enabled: true } },
      gateway: {
        roles: {
          default: "reader",
          definitions: {
            reader: { sessions: { others: "none" }, agents: "*", scopes: ["operator.read"] },
          },
        },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    const requester = "agent:main:requester";
    const own = await seed("main", "requester", viewer);
    const archived = await seed("main", "archived", viewer, undefined, { archivedAt: 1 });
    const child = await seed("main", "subagent:child", viewer, undefined, { spawnedBy: requester });
    const foreignChild = await seed("work", "subagent:child", viewer, undefined, {
      spawnedBy: requester,
    });
    const foreign = await seed("work", "visible", viewer);
    const hidden = await seed("main", "hidden", "other-profile");
    const cron = await seed("main", "cron:job:run:execution", viewer);
    const incognito = await seed("main", "private", viewer, undefined, { incognito: true });
    const phantom = "agent:main:sessions";
    // Legacy phantom metadata has neither a durable session ID nor an update timestamp.
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: phantom },
      JSON.parse('{"sessionId":""}'),
    );
    for (const agentId of ["main", "work"]) {
      replaceSessionEntrySync(
        { agentId, sessionKey: "global" },
        {
          sessionId: `${agentId}-global`,
          updatedAt: 1,
          createdActor: { type: "human", source: "profile", id: viewer },
        },
      );
    }
    const keys = [
      own,
      archived,
      child,
      foreignChild,
      foreign,
      hidden,
      cron,
      incognito,
      phantom,
      "agent:main:incognito:absent",
      "unknown",
      "legacy",
      "global",
      "agent:main:missing",
    ];
    const context = requestContext(cfg);
    const client = identifiedClient(viewer);
    client.connect.scopes = ["operator.read"];
    let singleton = false;
    const verdicts: Record<string, boolean[]> = {};
    vi.spyOn(transcriptSearch, "searchSessionTranscripts").mockImplementation(
      async (params, _database, filter) => {
        expect(filter).toBeDefined();
        const allowed: boolean[] = [];
        for (const batch of singleton ? keys.map((key) => [key]) : [keys]) {
          allowed.push(...(await filter!(batch)));
        }
        verdicts[params.agentId] = allowed;
        return { hits: [], indexing: false, truncated: false };
      },
    );
    for (const restriction of [
      {},
      { restrictToSpawned: true },
      { sandboxed: true },
      { visibility: "tree" as const },
      { visibility: "self" as const },
      { visibility: "agent" as const },
      { visibility: "all" as const, agentToAgent: { enabled: false } },
    ]) {
      const recall = { requesterAgentId: "main", requesterSessionKey: requester, ...restriction };
      singleton = true;
      expect((await search(context, client, { query: "synthetic", recall })).ok).toBe(true);
      const expected = JSON.stringify(verdicts);
      singleton = false;
      expect((await search(context, client, { query: "synthetic", recall })).ok).toBe(true);
      expect(JSON.stringify(verdicts)).toBe(expected);
      const childrenOnly =
        "restrictToSpawned" in restriction ||
        "sandboxed" in restriction ||
        restriction.visibility === "tree";
      const allowed =
        restriction.visibility === "self"
          ? [own]
          : childrenOnly
            ? [own, child, foreignChild]
            : restriction.visibility === "agent"
              ? [own, archived, child, "global"]
              : [
                  own,
                  archived,
                  child,
                  foreignChild,
                  "global",
                  ...("agentToAgent" in restriction ? [] : [foreign]),
                ];
      for (const agentId of ["main", "work"]) {
        expect(
          keys.filter((_, index) => verdicts[agentId]![index]),
          JSON.stringify(recall),
        ).toEqual(
          keys.filter((key) => allowed.includes(key) && (key !== "global" || agentId === "main")),
        );
      }
    }
  });
});

test("CJK recall finishes the text pass and retains timestamp-ordered top-N", async () => {
  await withSearchState(async () => {
    const owner = ensureProfileForEmail("recall-cjk@example.test").id;
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const sessionKey = await seed("main", "cjk-order", owner);
    const timestamps = [800, 100, 700, 200, 300, 900].map((value) => Date.UTC(2026, 0, 1) + value);
    await persistSessionTranscriptTurn(
      { agentId: "main", sessionKey, sessionId: "main-cjk-order" },
      {
        cwd: "/fixture",
        updateMode: "none",
        messages: timestamps.map((now) => ({
          message: { role: "user", content: "明天下午开会讨论" },
          now,
        })),
      },
    );
    const result = await search(requestContext(cfg), identifiedClient(owner), {
      query: "会",
      limit: 3,
      recall: { requesterAgentId: "main", requesterSessionKey: "agent:main:main" },
    });
    expect(result.ok, result.error?.message).toBe(true);
    expect(result.payload?.results.map((hit) => hit.timestamp)).toEqual([
      timestamps[5],
      timestamps[0],
      timestamps[2],
    ]);
    expect(result.payload?.truncated).toBe(true);
  });
});

test("recall keeps transcript order after a committed visibility change", async () => {
  await withSearchState(async () => {
    const viewer = ensureProfileForEmail("recall-commit@example.test").id;
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const keys = [];
    for (const [index, timestamp] of [100, 300, 200].entries()) {
      const sessionKey = await seed("main", `recall-commit-${index}`, "other-profile");
      await persistSessionTranscriptTurn(
        { agentId: "main", sessionKey, sessionId: `main-recall-commit-${index}` },
        {
          cwd: "/fixture",
          updateMode: "none",
          messages: [{ now: timestamp, message: { role: "user", content: "planning notes" } }],
        },
      );
      keys.push(sessionKey);
    }
    const context = requestContext(cfg);
    const client = identifiedClient(viewer);
    const read = async () => {
      const response = await search(context, client, {
        query: "planning notes",
        limit: 2,
        recall: { requesterAgentId: "main", requesterSessionKey: "agent:main:requester" },
      });
      expect(response.ok, response.error?.message).toBe(true);
      return response.payload?.results.map((hit) => hit.sessionKey);
    };
    expect(await read()).toEqual([keys[1], keys[2]]);
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: keys[1]! },
      { visibility: "draft" },
    );
    expect(await read()).toEqual([keys[2], keys[0]]);
  });
});

test.each([false, true])(
  "agent recall retains child-only visibility (sandboxed: %s)",
  async (sandboxed) => {
    await withSearchState(async () => {
      const owner = ensureProfileForEmail("recall-tree@example.test").id;
      const cfg: OpenClawConfig = {
        agents: {
          entries: { main: {} },
          defaults: { sandbox: { sessionToolsVisibility: "spawned" } },
        },
        tools: { sessions: { visibility: sandboxed ? "all" : "tree" } },
      };
      setRuntimeConfigSnapshot(cfg);
      const requesterSessionKey = "agent:main:requester";
      const child = await seed("main", "subagent:child", owner, "needle", {
        spawnedBy: requesterSessionKey,
        spawnDepth: 1,
      });
      await seed("main", "other", owner, "needle");
      const result = await search(requestContext(cfg), identifiedClient(owner), {
        query: "needle",
        recall: {
          requesterAgentId: "main",
          requesterSessionKey,
          sandboxed,
          visibility: "all",
          agentToAgent: { enabled: true },
        },
      });
      expect(result.ok, result.error?.message).toBe(true);
      expect(result.payload?.results.map((hit) => hit.sessionKey)).toEqual([child]);
    });
  },
);

test("agent recall searches only the requester's global transcript", async () => {
  await withSearchState(async () => {
    const owner = ensureProfileForEmail("recall-global@example.test").id;
    const cfg: OpenClawConfig = {
      agents: { entries: { main: {}, work: {} } },
      tools: { sessions: { visibility: "all" } },
    };
    setRuntimeConfigSnapshot(cfg);
    for (const agentId of ["work", "main"]) {
      const target = { agentId, sessionKey: "global", sessionId: `${agentId}-global` };
      await upsertSessionEntryCore(target, {
        sessionId: target.sessionId,
        updatedAt: Date.now(),
        createdActor: { type: "human", source: "profile", id: owner },
      });
      await persistSessionTranscriptTurn(target, {
        cwd: "/fixture",
        updateMode: "none",
        messages: [{ message: { role: "user", content: "globalword" }, now: Date.now() }],
      });
    }
    const result = await search(requestContext(cfg), identifiedClient(owner), {
      query: "globalword",
      recall: { requesterAgentId: "work", requesterSessionKey: "agent:work:requester" },
    });
    expect(result.ok, result.error?.message).toBe(true);
    expect(result.payload?.results).toEqual([
      expect.objectContaining({ sessionKey: "global", sessionId: "work-global" }),
    ]);
  });
});

test("scope search reaches beyond 200 sessions and four agents with bounded matched snapshots", async () => {
  await withSearchState(async () => {
    const owner = ensureProfileForEmail("search-owner@example.test").id;
    const agents = ["main", "second", "third", "fourth", "fifth"];
    const cfg: OpenClawConfig = {
      agents: {
        ownership: "explicit",
        entries: Object.fromEntries(agents.map((id) => [id, {}])),
        defaults: { sessionStore: { agentId: "main" } },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    // These nonmatching roster rows exercise search scope, not asynchronous mutation admission.
    for (let index = 0; index < 205; index++) {
      const agentId = expectDefined(agents[index % agents.length], "fixture agent");
      const name = `roster-${index}`;
      replaceSessionEntrySync(
        { agentId, sessionKey: `agent:${agentId}:${name}` },
        {
          sessionId: `${agentId}-${name}`,
          updatedAt: Date.now(),
          displayName: name,
          createdActor: { type: "human", source: "profile", id: owner },
          visibility: "shared",
        },
      );
    }
    const firstMessage = "Investigate the distant uniqueneedle";
    const key = await seed("fifth", "old-target", owner, firstMessage, {
      displayName: undefined,
      updatedAt: 1,
    });
    await Promise.all(
      agents.map((agentId) =>
        expect(readSessionTranscriptIndexStatus({ agentId })).resolves.toBe(false),
      ),
    );
    const context = requestContext(cfg);
    await initializeSessionReadContext(context);
    const projection = expectDefined(getSessionRowProjection(context), "search projection");
    const startupRows = projection.materializedCount;
    const searchTranscripts = transcriptSearch.searchSessionTranscripts;
    const materializedBeforeSearch: number[] = [];
    vi.spyOn(transcriptSearch, "searchSessionTranscripts").mockImplementation((...args) => {
      materializedBeforeSearch.push(projection.materializedCount - startupRows);
      return searchTranscripts(...args);
    });
    const result = await search(context, identifiedClient(owner), {
      query: "uniqueneedle",
      limit: 1,
      scope: paletteScope,
    });
    expect(result.ok, result.error?.message).toBe(true);
    expect.soft(materializedBeforeSearch).toEqual([0, 0, 0, 0, 0]);
    expect(result.payload).toMatchObject({
      results: [{ sessionKey: key }],
      sessions: [{ key, derivedTitle: firstMessage }],
    });
    expect(result.payload?.results).toHaveLength(1);
    expect(result.payload?.sessions).toHaveLength(1);
    expect(result.payload).not.toHaveProperty("indexing");
    expect(result.payload).not.toHaveProperty("truncated");
  });
});

test("scope authorizes and applies membership before the hit limit, and empty scope never widens", async () => {
  await withSearchState(async () => {
    const owner = ensureProfileForEmail("search-viewer@example.test").id;
    const context = requestContext({ agents: { entries: { main: {} } } });
    setRuntimeConfigSnapshot(context.getRuntimeConfig());
    const groupedSpawn = {
      spawnedBy: "agent:main:parent",
      category: "Research",
      displayName: "Needle conversation",
    };
    await seed("main", "hidden", "foreign", "needle", {
      ...groupedSpawn,
      visibility: "draft",
    });
    await seed("main", "system", owner, "needle", {
      ...groupedSpawn,
      createdActor: { type: "system", id: "probe" },
    });
    await seed("main", "cron:job", owner, "needle", groupedSpawn);
    await seed("main", "subagent:child", owner, "needle", groupedSpawn);
    await seed("main", "ungrouped-child", owner, "needle", {
      ...groupedSpawn,
      category: " ",
    });
    await seed("main", "archived", owner, "needle", { ...groupedSpawn, archivedAt: 1 });
    await seed("main", "incognito-row", owner, "needle", { ...groupedSpawn, incognito: true });
    await seed("main", "internal-session-effects:run", owner, "needle");
    const visible = await seed(
      "main",
      "dashboard:visible",
      owner,
      `needle ${"context ".repeat(30)}`,
      {
        ...groupedSpawn,
        createdVia: "spawn",
        createdActor: { type: "agent", id: "main" },
      },
    );
    const client = identifiedClient(owner);
    const metadata = await listSessions({
      context,
      client,
      request: { ...paletteScope, search: "needle", limit: 1 },
    });
    expect(metadata.sessions.map((row) => row.key)).toEqual([visible]);
    expect(metadata.totalCount).toBe(1);
    const result = await search(context, client, {
      query: "needle",
      limit: 1,
      scope: paletteScope,
    });
    expect(result.ok, result.error?.message).toBe(true);
    expect(result.payload).toMatchObject({
      results: [{ sessionKey: visible }],
      sessions: [{ key: visible }],
    });
    expect(result.payload).not.toHaveProperty("truncated");
    // Visible dashboard sessions stay discoverable with or without a sidebar group.
    for (const [category, expectedKeys] of [
      [" ", [visible]],
      ["Research", [visible]],
    ] as const) {
      await upsertSessionEntryCore({ agentId: "main", sessionKey: visible }, { category });
      const refreshed = await search(context, client, { query: "needle", scope: paletteScope });
      expect(refreshed.ok, refreshed.error?.message).toBe(true);
      expect(refreshed.payload?.results.map((hit) => hit.sessionKey)).toEqual(expectedKeys);
      expect(
        (
          await listSessions({ context, client, request: { ...paletteScope, search: "needle" } })
        ).sessions.map((row) => row.key),
      ).toEqual(expectedKeys);
    }
    const empty = await search(context, client, {
      query: "needle",
      scope: { ...paletteScope, search: "no-such-roster-row" },
    });
    expect(empty).toMatchObject({ ok: true, payload: { results: [], sessions: [] } });
    await upsertSessionEntryCore({ agentId: "main", sessionKey: visible }, { visibility: "draft" });
    const other = identifiedClient(ensureProfileForEmail("other-search-viewer@example.test").id);
    expect(await search(context, other, { query: "needle", scope: paletteScope })).toMatchObject({
      ok: true,
      payload: { results: [], sessions: [] },
    });
    expect(
      await listSessions({
        context,
        client: other,
        request: { ...paletteScope, search: "needle" },
      }),
    ).toMatchObject({ sessions: [], totalCount: 0 });
  });
});

test("scope search preserves physical shared-store ownership, agent filters, and bounded hit rows", async () => {
  await withSearchState(async () => {
    const stateDir = process.env.OPENCLAW_STATE_DIR;
    if (!stateDir) {
      throw new Error("test state is required");
    }
    const storePath = path.join(stateDir, "shared-search.sqlite");
    const owner = ensureProfileForEmail("shared-search@example.test").id;
    const cfg: OpenClawConfig = {
      agents: {
        ownership: "explicit",
        entries: { main: {}, work_team: {}, workxteam: {} },
        defaults: { sessionStore: { agentId: "main" } },
      },
      session: { store: storePath },
      tools: { sessions: { visibility: "agent" } },
    };
    setRuntimeConfigSnapshot(cfg);
    await seed("main", "physical-owner", owner, undefined, {}, storePath);
    for (let index = 0; index < 27; index++) {
      await seed("work_team", `match-${index}`, owner, "needle", {}, storePath);
    }
    await seed("workxteam", "foreign-namespace", owner, "needle", {}, storePath);
    const context = requestContext(cfg);
    const client = identifiedClient(owner);
    const result = await search(context, client, {
      query: "needle",
      limit: 25,
      scope: { agentId: "work_team" },
    });
    expect(result.ok, result.error?.message).toBe(true);
    expect(result.payload?.results).toHaveLength(25);
    expect(result.payload?.sessions).toHaveLength(25);
    expect(
      result.payload?.results.every((hit) => hit.sessionKey.startsWith("agent:work_team:")),
    ).toBe(true);
    expect(new Set(result.payload?.sessions?.map((row) => row.key))).toEqual(
      new Set(result.payload?.results.map((hit) => hit.sessionKey)),
    );
    expect(result.payload).toHaveProperty("truncated", true);
    expect(result.payload).not.toHaveProperty("indexing");
    const discovery = vi.spyOn(sessionTargets, "resolveAllAgentSessionStoreTargetsAsync");
    const recall = await search(context, client, {
      query: "needle",
      limit: 25,
      recall: { requesterAgentId: "work_team", requesterSessionKey: "agent:work_team:main" },
    });
    expect(recall.ok, recall.error?.message).toBe(true);
    expect(recall.payload?.results).toEqual(result.payload?.results);
    expect(recall.payload).toHaveProperty("truncated", true);
    expect(discovery).not.toHaveBeenCalled();
    const key = "agent:work_team:match-0";
    expect(
      await search(context, client, { query: "needle", scope: { search: key } }),
    ).toMatchObject({
      ok: true,
      payload: { results: [{ sessionKey: key }], sessions: [{ key }] },
    });
  });
});

test("scope reports only authorized cold transcripts without restoring them", async () => {
  await withSearchState(async () => {
    const owner = ensureProfileForEmail("archive-search@example.test").id;
    const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main" });
    const cfg: OpenClawConfig = {
      agents: { entries: { main: {} } },
      session: {
        store: storePath,
        maintenance: { coldStorage: { enabled: true, afterDays: 30 } },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    for (const [name, creator] of [
      ["visible", owner],
      ["hidden", "foreign"],
    ] as const) {
      const sessionKey = await seed("main", name, creator, "cold needle", {
        visibility: "draft",
      });
      await replaceSessionEntry(
        { agentId: "main", sessionKey },
        {
          sessionId: `current-${name}`,
          updatedAt: Date.now(),
          visibility: "draft",
          createdActor: { type: "human", source: "profile", id: creator },
        },
      );
      // Replacing the generation clears visibility; apply the current draft policy afterward.
      const current = await upsertSessionEntryCore(
        { agentId: "main", sessionKey },
        { visibility: "draft" },
      );
      expect(current?.visibility).toBe("draft");
    }
    runOpenClawAgentWriteTransaction(
      ({ db }) => {
        executeSqliteQuerySync(
          db,
          getNodeSqliteKysely<DB>(db)
            .updateTable("session_windows")
            .set({ updated_at: 1, transcript_updated_at: 1 })
            .where("session_id", "in", ["main-visible", "main-hidden"]),
        );
      },
      { agentId: "main" },
    );
    await expect(runSessionColdStorageMaintenance({ config: cfg })).resolves.toMatchObject({
      archivedTranscripts: 2,
    });
    const result = await search(requestContext(cfg), identifiedClient(owner), {
      query: "needle",
      scope: {},
    });
    expect(result).toMatchObject({
      ok: true,
      payload: { results: [], sessions: [], archivedTranscriptsExcluded: 1 },
    });
    expect(result.payload).not.toHaveProperty("indexing");
    expect(
      await transcriptSearch.searchSessionTranscripts({
        agentId: "main",
        storePath,
        query: "needle",
        sessionKeys: ["agent:main:visible", "agent:main:hidden"],
      }),
    ).toMatchObject({ hits: [], archivedTranscriptsExcluded: 2 });
  });
});

test("scope rechecks sharing after readiness and reports FTS failure instead of empty results", async () => {
  await withSearchState(async () => {
    const viewer = ensureProfileForEmail("readiness-search@example.test").id;
    const context = requestContext({ agents: { entries: { main: {} } } });
    setRuntimeConfigSnapshot(context.getRuntimeConfig());
    const key = await seed("main", "revoked", "foreign", "needle");
    const client = identifiedClient(viewer);
    await initializeSessionReadContext(context);
    const projection = expectDefined(getSessionRowProjection(context), "search projection");
    const prepareSelection = projection.prepareSelection;
    vi.spyOn(projection, "prepareSelection").mockImplementationOnce(async (options) => {
      await replaceSessionEntry(
        { agentId: "main", sessionKey: key },
        { sessionId: "replacement-generation", updatedAt: Date.now() },
      );
      await upsertSessionEntryCore({ agentId: "main", sessionKey: key }, { visibility: "draft" });
      await prepareSelection(options);
    });
    expect(await search(context, client, { query: "needle", scope: {} })).toMatchObject({
      ok: true,
      payload: { results: [], sessions: [] },
    });
    await upsertSessionEntryCore({ agentId: "main", sessionKey: key }, { visibility: "shared" });
    // Current-node sharing also authorizes its retained pre-reset transcript windows.
    expect(await search(context, client, { query: "needle", scope: {} })).toMatchObject({
      ok: true,
      payload: {
        results: [{ sessionKey: key, sessionId: "main-revoked" }],
        sessions: [{ key, sessionId: "replacement-generation" }],
      },
    });
    vi.spyOn(transcriptSearch, "searchSessionTranscripts").mockImplementationOnce(() => {
      throw new Error("FTS query failed");
    });
    expect(await search(context, client, { query: "needle", scope: {} })).toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE", message: "FTS query failed" },
    });
  });
});

test.each(["view", "invited"] as const)(
  "search discards hits and page metadata when %s sharing is revoked during its worker read",
  async (others) => {
    await withSearchState(async () => {
      const viewer = ensureProfileForEmail("worker-search@example.test").id;
      const context = requestContext({
        agents: { entries: { main: {} } },
        tools: { sessions: { visibility: "all" } },
        gateway: {
          roles: {
            default: "viewer",
            definitions: {
              viewer: { sessions: { others }, agents: "*", scopes: ["operator.read"] },
            },
          },
        },
      });
      setRuntimeConfigSnapshot(context.getRuntimeConfig());
      const client = identifiedClient(viewer);
      const read = transcriptSearch.searchSessionTranscripts;
      for (const mode of ["scope", "keys", "recall"] as const) {
        const key = await seed("main", `worker-revoked-${mode}`, "foreign", "needle");
        if (others === "invited") {
          await addSessionMember(
            { agentId: "main", sessionKey: key },
            { identityId: viewer, addedBy: "foreign" },
          );
        }
        const spy = vi
          .spyOn(transcriptSearch, "searchSessionTranscripts")
          .mockImplementationOnce(async (...args) => {
            const result = await read(...args);
            expect(result.hits).toHaveLength(1);
            if (others === "invited") {
              await removeSessionMember({ agentId: "main", sessionKey: key }, viewer);
            } else {
              await upsertSessionEntryCore(
                { agentId: "main", sessionKey: key },
                { visibility: "draft" },
              );
            }
            return { ...result, indexing: true, truncated: true, archivedTranscriptsExcluded: 7 };
          });
        try {
          const response = await search(context, client, {
            query: "needle",
            ...(mode === "scope"
              ? { scope: {} }
              : mode === "keys"
                ? { sessionKeys: [key] }
                : {
                    recall: {
                      requesterAgentId: "main",
                      requesterSessionKey: "agent:main:main",
                      visibility: "all",
                    },
                  }),
          });
          expect(response.ok).toBe(true);
          expect(response.payload).toEqual({
            results: [],
            ...(mode === "scope" ? { sessions: [] } : {}),
          });
        } finally {
          spy.mockRestore();
        }
      }
    });
  },
);

test("recall tolerates transcript-only activity on unrelated rows during its worker read", async () => {
  await withSearchState(async () => {
    const owner = ensureProfileForEmail("recall-busy@example.test").id;
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const visible = await seed("main", "busy-visible", owner, "needle");
    const busy: Array<{ sessionKey: string; sessionId: string }> = [];
    for (let index = 0; index < 4; index++) {
      busy.push({
        sessionKey: await seed("main", `busy-${index}`, owner),
        sessionId: `main-busy-${index}`,
      });
    }
    const read = transcriptSearch.searchSessionTranscripts;
    let calls = 0;
    vi.spyOn(transcriptSearch, "searchSessionTranscripts").mockImplementation(async (...args) => {
      const result = await read(...args);
      // Fresh rows each attempt: the first transcript event per row refreshes immediately,
      // so sustained unrelated activity fences every retry on a busy gateway.
      for (const target of busy.slice(calls * 2, calls * 2 + 2)) {
        await persistSessionTranscriptTurn(
          { agentId: "main", ...target },
          {
            cwd: "/fixture",
            updateMode: "none",
            touchSessionEntry: false,
            messages: [
              { message: { role: "user", content: `unrelated chatter ${calls}` }, now: Date.now() },
            ],
          },
        );
      }
      calls++;
      return result;
    });
    const result = await search(requestContext(cfg), identifiedClient(owner), {
      query: "needle",
      recall: { requesterAgentId: "main", requesterSessionKey: "agent:main:main" },
    });
    expect(result.ok, result.error?.message).toBe(true);
    expect(result.payload?.results.map((hit) => hit.sessionKey)).toEqual([visible]);
  });
});

// Activity summaries are optional: existing transcripts without one still hold recall hits, so
// rewrite fencing must not depend on a certified summary watermark — for clears and non-empty
// replacements alike.
test.each([
  { withActivitySummary: true, replacement: "clear" },
  { withActivitySummary: false, replacement: "clear" },
  { withActivitySummary: true, replacement: "non-empty" },
  { withActivitySummary: false, replacement: "non-empty" },
])(
  "recall discards hits when a destructive transcript rewrite lands during its worker read (activity summary: $withActivitySummary, replacement: $replacement)",
  async ({ withActivitySummary, replacement }) => {
    await withSearchState(async () => {
      const owner = ensureProfileForEmail("recall-rewrite@example.test").id;
      const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const key = await seed(
        "main",
        "rewrite-target",
        owner,
        "needle",
        withActivitySummary
          ? {
              activitySummary: {
                version: 1,
                text: "needle discussion",
                updatedAt: Date.now(),
                sessionId: "main-rewrite-target",
                generation: null,
                maxSeq: null,
                leafEntryId: null,
                coveredMessages: 1,
                totalMessages: 1,
                omittedContent: false,
              },
            }
          : {},
      );
      const read = transcriptSearch.searchSessionTranscripts;
      let rewritten = false;
      vi.spyOn(transcriptSearch, "searchSessionTranscripts").mockImplementation(async (...args) => {
        const result = await read(...args);
        if (!rewritten) {
          rewritten = true;
          runOpenClawAgentWriteTransaction(
            (database) => {
              replaceSqliteTranscriptEventsInTransaction(
                database,
                resolveSqliteTranscriptScope({
                  agentId: "main",
                  sessionKey: key,
                  sessionId: "main-rewrite-target",
                }),
                replacement === "clear"
                  ? []
                  : [
                      timedMessageEvent("replacement", null, Date.now(), {
                        role: "user",
                        content: "replacement",
                      }),
                    ],
              );
            },
            { agentId: "main" },
          );
        }
        return result;
      });
      const result = await search(requestContext(cfg), identifiedClient(owner), {
        query: "needle",
        recall: { requesterAgentId: "main", requesterSessionKey: "agent:main:main" },
      });
      expect(result.ok, result.error?.message).toBe(true);
      expect(result.payload?.results).toEqual([]);
    });
  },
);

test("recall still fails when the disclosure scope keeps changing during both read attempts", async () => {
  await withSearchState(async () => {
    const owner = ensureProfileForEmail("recall-fenced@example.test").id;
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const key = await seed("main", "fenced-target", owner, "needle");
    const read = transcriptSearch.searchSessionTranscripts;
    let shared = true;
    vi.spyOn(transcriptSearch, "searchSessionTranscripts").mockImplementation(async (...args) => {
      const result = await read(...args);
      shared = !shared;
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: key },
        { visibility: shared ? "shared" : "draft" },
      );
      return result;
    });
    await expect(
      search(requestContext(cfg), identifiedClient(owner), {
        query: "needle",
        recall: { requesterAgentId: "main", requesterSessionKey: "agent:main:main" },
      }),
    ).rejects.toThrow("Session search scope changed while reading");
  });
});

test("search prepares the full scope and rechecks visibility while materializing archived hits", async () => {
  await withSearchState(async () => {
    const viewer = ensureProfileForEmail("archived-search@example.test").id;
    const context = requestContext({ agents: { entries: { main: {} } } });
    setRuntimeConfigSnapshot(context.getRuntimeConfig());
    const key = await seed("main", "archived-hit", "foreign", "needle", { archivedAt: 1 });
    const sibling = await seed("main", "non-hit", viewer, "different text", { archivedAt: 1 });
    const client = identifiedClient(viewer);
    const params = { query: "needle", scope: { archived: "all" } };
    expect(await search(context, client, params)).toMatchObject({
      ok: true,
      payload: { results: [{ sessionKey: key }], sessions: [{ key }] },
    });
    const projection = expectDefined(getSessionRowProjection(context), "search projection");
    const prepare = projection.withPreparedExactRows.bind(projection);
    vi.spyOn(projection, "withPreparedExactRows").mockImplementationOnce(
      (queries, consume, options) =>
        projection.withSelectionPreparation(async () => {
          // A category owner can lose its publication reply while this search is awaiting rows.
          sessionChanges.emit({ sessionKey: sibling, factsInvalidated: "category" });
          const query = { agentId: "main", key: sibling };
          expect(projection.sharingTargetState(query)).toEqual({ status: "pending" });
          return prepare(
            queries,
            (read) => {
              const result = consume(read);
              expect(projection.sharingTargetState(query)).toMatchObject({ status: "ready" });
              return result;
            },
            options,
          );
        }),
    );
    expect(await search(context, client, params)).toMatchObject({
      ok: true,
      payload: { results: [{ sessionKey: key }], sessions: [{ key }] },
    });
    vi.spyOn(projection, "withPreparedExactRows").mockImplementationOnce(
      async (queries, consume, options) => {
        await upsertSessionEntryCore({ agentId: "main", sessionKey: key }, { visibility: "draft" });
        return prepare(queries, consume, options);
      },
    );
    expect(await search(context, client, params)).toMatchObject({
      ok: true,
      payload: { results: [], sessions: [] },
    });
  });
});
