import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, test, vi } from "vitest";
import type { SessionsSearchResult } from "../../../packages/gateway-protocol/src/index.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { notifyPreparedModelRuntimePublication } from "../../agents/prepared-model-runtime.publication-events.js";
import type { AgentToolGatewayRequestCaller } from "../../agents/tools/in-process-gateway.js";
import { createSessionsSearchTool } from "../../agents/tools/sessions-search-tool.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  forkSessionEntryFromParentTarget,
  persistSessionTranscriptTurn,
  upsertSessionEntryCore,
  replaceSessionEntry,
  replaceSessionEntrySync,
} from "../../config/sessions/session-accessor.js";
import { resolveSqliteTranscriptScope } from "../../config/sessions/session-accessor.sqlite-scope.js";
import { replaceSqliteTranscriptEventsInTransaction } from "../../config/sessions/session-accessor.sqlite-transcript-store.js";
import { replaceSqliteTranscriptSuffixInTransaction } from "../../config/sessions/session-accessor.sqlite-transcript-suffix.js";
import { runSessionColdStorageMaintenance } from "../../config/sessions/session-cold-storage.js";
import {
  addSessionMember,
  removeSessionMember,
} from "../../config/sessions/session-sharing-store.js";
import * as transcriptSearch from "../../config/sessions/session-transcript-search.js";
import * as sessionTargets from "../../config/sessions/targets-runtime.js";
import { timedMessageEvent } from "../../config/sessions/transcript-message.test-support.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getSessionRowSelectionMetrics } from "../../infra/gateway-work-metrics.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import * as sessionKeyRouting from "../../routing/session-key.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import {
  resolveOpenClawAgentSqlitePath,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { gatewayWithRole } from "../operator-role.test-support.js";
import { retainSessionListForegroundWork } from "../session-projection-work.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import * as rowLookup from "../session-row-projection-materialize.js";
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
        messages: [
          {
            eventId: `${sessionId}-message`,
            message: { role: "user", content: text },
            now: Date.now(),
          },
        ],
      },
    );
  }
  return sessionKey;
}

test("keeps a matching chat in another agent visible beside one busy chat", async () => {
  await withSearchState(async () => {
    const cfg: OpenClawConfig = {
      agents: {
        ownership: "explicit",
        defaults: { systemAgent: { agentId: "main" } },
        entries: { main: {}, work: {} },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    const owner = ensureProfileForEmail("search-busy@example.test").id;
    const quiet = await seed(
      "work",
      "quiet",
      owner,
      "please review ticket 741826 before the planning sync later today",
    );
    const busy = await seed("main", "busy", owner);
    await persistSessionTranscriptTurn(
      { agentId: "main", sessionKey: busy, sessionId: "main-busy" },
      {
        cwd: "/fixture",
        updateMode: "none",
        messages: Array.from({ length: 30 }, (_, index) => ({
          eventId: `busy-${index}`,
          message: { role: "user" as const, content: `741826 ${index}` },
          now: Date.now(),
        })),
      },
    );

    const result = await search(requestContext(cfg), identifiedClient(owner), {
      query: "741826",
      limit: 25,
      scope: {},
    });
    expect(result.ok, result.error?.message).toBe(true);
    expect(result.payload?.results).toHaveLength(25);
    expect(result.payload?.truncated).toBe(true);
    expect(result.payload?.results.filter((hit) => hit.sessionKey === quiet)).toHaveLength(1);
    expect(result.payload?.sessions?.map((row) => row.key).toSorted()).toEqual(
      [busy, quiet].toSorted(),
    );
  });
});

test("rejects rewritten agent selectors without changing search scope defaults", async () => {
  await withSearchState(async () => {
    const cfg: OpenClawConfig = {
      agents: {
        ownership: "explicit",
        defaults: { systemAgent: { agentId: "main" } },
        entries: { main: {}, work: {} },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    const owner = ensureProfileForEmail("search-selector@example.test").id;
    const main = await seed("main", "main", owner, "needle");
    const work = await seed("work", "main", owner, "needle");
    const context = requestContext(cfg);
    const client = identifiedClient(owner);

    for (const params of [
      { agentId: "work 中文", sessionKeys: [work] },
      { scope: { agentId: "work 中文" } },
      { scope: { agentId: "" } },
    ]) {
      expect(await search(context, client, { query: "needle", ...params })).toMatchObject({
        ok: false,
        error: { code: "INVALID_REQUEST" },
      });
    }
    for (const [params, keys] of [
      [{ agentId: "WORK", sessionKeys: [work] }, [work]],
      [{ scope: { agentId: "work" } }, [work]],
      [{ scope: { agentId: " WORK " } }, [work]],
      [{ scope: { agentId: "main" } }, [main]],
      [{ scope: { agentId: "missing-agent" } }, []],
      [{ scope: { agentId: "   " } }, [main]],
      [{ scope: {} }, [main, work]],
      [{}, [main]],
    ] as const) {
      const result = await search(context, client, { query: "needle", ...params });
      expect(result.ok, result.error?.message).toBe(true);
      expect(
        result.payload?.results.map((hit) => hit.sessionKey).toSorted((a, b) => a.localeCompare(b)),
      ).toEqual(keys.toSorted((a, b) => a.localeCompare(b)));
    }
  });
});

test("guides recall past a current-session echo to an earlier anchored hit", async () => {
  await withSearchState(async () => {
    const config: OpenClawConfig = {
      agents: { entries: { main: {} } },
      tools: { sessions: { visibility: "agent" } },
    };
    setRuntimeConfigSnapshot(config);
    const viewer = ensureProfileForEmail("recall-reader@example.test").id;
    const decision = "The quasar calibration uses a violet filter.";
    const request = "Calibration: find the earlier conversation.";
    const earlier = await seed("main", "earlier", viewer, decision);
    const current = await seed("main", "current", viewer, request);
    const context = requestContext(config);
    const client = identifiedClient(viewer);
    const tool = createSessionsSearchTool({
      config,
      agentSessionKey: current,
      callGateway: async <T>({ method, params }: Parameters<AgentToolGatewayRequestCaller>[0]) => {
        if (method !== "sessions.search" || !isRecord(params)) {
          throw new Error("Unexpected session search request");
        }
        const reply = await search(context, client, params);
        expect(reply.ok, reply.error?.message).toBe(true);
        return reply.payload as T;
      },
    });
    const currentHit = {
      sessionKey: current,
      sessionId: "main-current",
      messageId: "main-current-message",
      snippet: expect.stringContaining(request),
    };
    const earlierHit = {
      sessionKey: earlier,
      sessionId: "main-earlier",
      messageId: "main-earlier-message",
      snippet: expect.stringContaining(decision),
    };
    const run = async (query: string, options: { sessionKey?: string; limit?: number } = {}) =>
      (await tool.execute("recall", { query, ...options })).details;
    const echo = await run("earlier conversation");
    expect(echo).toMatchObject({ results: [currentHit] });
    for (const [result, expected] of [
      [await run("calibration"), { results: [currentHit, earlierHit] }],
      [await run("earlier conversation", { sessionKey: "current" }), { results: [currentHit] }],
    ] as const) {
      expect(result).toMatchObject(expected);
      expect(result).not.toHaveProperty("warning", expect.stringContaining("sessions_list"));
    }

    expect(echo).toHaveProperty("warning", expect.stringContaining("sessions_list"));
    const { warning } = echo as { warning: string };
    expect(warning).toMatch(/this (?:chat|session|conversation)|current/i);
    expect(warning).toMatch(/earlier|prior|past|previous|other/i);
    expect(warning).toMatch(/specific|topic|distinctive|keywords/i);
    expect(warning).toContain("sessions_history");
  });
});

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
      const viewers = ["recall-first@example.test", "recall-second@example.test"].map(
        (email) => ensureProfileForEmail(email).id,
      );
      const text = "needle 明天下午开会讨论";
      const cfg: OpenClawConfig = {
        agents: { entries: { main: {} } },
        tools: { sessions: { visibility: "all" } },
        gateway: gatewayWithRole("reader", {
          sessions: { others: "none" },
          agents: "*",
          scopes: ["operator.read"],
        }),
      };
      setRuntimeConfigSnapshot(cfg);
      const visible = ["recall-first", "recall-second"];
      for (const [index, name] of visible.entries()) {
        const sessionKey = await seed("main", name, viewers[index]!, undefined, { archivedAt: 1 });
        await persistSessionTranscriptTurn(
          { agentId: "main", sessionKey, sessionId: `main-${name}` },
          {
            updateMode: "none",
            messages: [10, 20, 30].map((now) => ({
              eventId: `${name}-${now}`,
              message: { role: "user", content: text },
              now,
            })),
          },
        );
      }
      for (let index = 0; index < 27; index++) {
        await seed("main", `hidden-recall-${index}`, "foreign", text, { archivedAt: 1 });
      }
      const clients = viewers.map((viewer) => {
        const client = identifiedClient(viewer);
        client.connect.scopes = ["operator.read"];
        return client;
      });
      const prepare = vi.spyOn(sessionLists, "prepareProjectedSessionList");
      const originalSearch = transcriptSearch.searchSessionTranscripts;
      let batches = 0;
      let hits = 0;
      const candidateKeys = new Set<string>();
      vi.spyOn(transcriptSearch, "searchSessionTranscripts").mockImplementation(
        (params, database, filter) =>
          originalSearch(
            params,
            database,
            filter &&
              ((keys) => {
                batches++;
                hits += new Set(keys).size;
                for (const key of keys) {
                  candidateKeys.add(key);
                }
                return filter(keys);
              }),
          ),
      );
      const context = requestContext(cfg);
      await initializeSessionReadContext(context);
      const projection = expectDefined(getSessionRowProjection(context), "session rows");
      const materialized = projection.materializedCount;
      const exactWork = () =>
        getSessionRowSelectionMetrics()
          .selections.filter(({ kind }) => kind === "exact")
          .reduce(
            (total, { calls, rows }) => ({ calls: total.calls + calls, rows: total.rows + rows }),
            { calls: 0, rows: 0 },
          );
      const before = exactWork();
      const lookups = vi.spyOn(rowLookup, "lookupSessionRow");
      const parseKey = vi.spyOn(sessionKeyRouting, "parseAgentSessionKey");
      const responses = await Promise.all(
        clients.map((client) =>
          search(context, client, {
            query,
            limit: 3,
            recall: { requesterAgentId: "main", requesterSessionKey: "agent:main:main" },
          }),
        ),
      );
      for (const [index, result] of responses.entries()) {
        expect(result.ok, result.error?.message).toBe(true);
        expect(result.payload?.results.map((hit) => hit.messageId)).toEqual(
          [30, 20, 10].map((now) => `${visible[index]}-${now}`),
        );
        expect(result.payload).not.toHaveProperty("truncated");
      }
      expect(batches).toBeGreaterThan(0);
      expect(prepare).not.toHaveBeenCalled();
      expect(projection.materializedCount - materialized).toBe(0);
      const after = exactWork();
      expect(after.rows - before.rows).toBe(hits + clients.length);
      expect(after.calls - before.calls).toBe(batches + clients.length);
      expect(lookups.mock.calls.length).toBeLessThanOrEqual(clients.length);
      const parses = parseKey.mock.calls.filter(([key]) => key && candidateKeys.has(key));
      expect(parses.length).toBeLessThanOrEqual(candidateKeys.size);
    });
  },
);

test("recall intersects tool visibility and sharing over mixed physical owners", async () => {
  await withSearchState(async () => {
    const viewer = ensureProfileForEmail("recall-mixed@example.test").id;
    const cfg: OpenClawConfig = {
      agents: {
        entries: { main: {}, work: {} },
        defaults: { sandbox: { sessionToolsVisibility: "spawned" } },
      },
      tools: { sessions: { visibility: "all" }, agentToAgent: { enabled: true } },
      gateway: gatewayWithRole("reader", {
        sessions: { others: "invited" },
        agents: "*",
        scopes: ["operator.read"],
      }),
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
    const invited = await seed("main", "invited", "other-profile");
    await addSessionMember(
      { agentId: "main", sessionKey: invited },
      { identityId: viewer, addedBy: "other-profile" },
    );
    const cron = await seed("main", "cron:job:run:execution", viewer);
    const incognito = await seed("main", "private", viewer, undefined, { incognito: true });
    const phantom = "agent:main:sessions";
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
      invited,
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
    const verdicts: Record<string, boolean[]> = {};
    vi.spyOn(transcriptSearch, "searchSessionTranscripts").mockImplementation(
      async (params, _database, filter) => {
        expect(filter).toBeDefined();
        verdicts[params.agentId] = await filter!(keys);
        return { hits: [], indexing: false, truncated: false };
      },
    );
    for (const visibility of [undefined, "self", "tree", "agent", "all"] as const) {
      for (const restriction of [{}, { restrictToSpawned: true }, { sandboxed: true }]) {
        for (const [agentToAgent, crossAgent] of [
          [undefined, true],
          [{ enabled: false }, false],
          [{ enabled: true, allow: ["main"] }, false],
          [{ enabled: true, allow: ["main", "work"] }, true],
        ] as const) {
          const recall = {
            requesterAgentId: "main",
            requesterSessionKey: requester,
            visibility,
            agentToAgent,
            ...restriction,
          };
          const result = await search(context, client, { query: "synthetic", recall });
          expect(result.ok, result.error?.message).toBe(true);
          const childrenOnly = restriction.sandboxed || restriction.restrictToSpawned;
          const allowed = new Set([own]);
          if (visibility !== "self") {
            allowed.add(child);
            if (visibility !== "agent") {
              allowed.add(foreignChild);
            }
            if (!childrenOnly && visibility !== "tree") {
              allowed.add(archived).add(invited).add("global");
              if (!visibility || (visibility === "all" && crossAgent)) {
                allowed.add(foreign);
              }
            }
          }
          for (const agentId of ["main", "work"]) {
            expect(verdicts[agentId], JSON.stringify({ agentId, recall })).toEqual(
              keys.map((key) => allowed.has(key) && (key !== "global" || agentId === "main")),
            );
          }
        }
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

test("agent recall finds a private session only from itself or its own spawn lineage", async () => {
  await withSearchState(async () => {
    const owner = ensureProfileForEmail("recall-private@example.test").id;
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const sealed = await seed("main", "private:sealed", owner, "needle", { privateSession: true });
    await seed("main", "private:other", owner, undefined, { privateSession: true });
    const child = await seed("main", "subagent:sealed-child", owner, "needle", {
      privateSession: true,
      spawnedBy: sealed,
      parentSessionKey: sealed,
    });
    const normal = await seed("main", "telegram:direct:111", owner, "needle");
    const recallFrom = async (requesterSessionKey: string) => {
      const result = await search(requestContext(cfg), identifiedClient(owner), {
        query: "needle",
        recall: { requesterAgentId: "main", requesterSessionKey, visibility: "all" },
      });
      expect(result.ok, result.error?.message).toBe(true);
      return result.payload?.results.map((hit) => hit.sessionKey).toSorted();
    };
    expect(await recallFrom("agent:main:main")).toEqual([normal]);
    expect(await recallFrom("agent:main:private:other")).toEqual([normal]);
    expect(await recallFrom(sealed)).toEqual([sealed, child, normal].toSorted());
    expect(await recallFrom(child)).toEqual([sealed, child, normal].toSorted());
  });
});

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

test("a new search stops only the older one from the same window and scope", async () => {
  await withSearchState(async () => {
    const owner = ensureProfileForEmail("search-window@example.test").id;
    const context = requestContext({ agents: { entries: { main: {} } } });
    setRuntimeConfigSnapshot(context.getRuntimeConfig());
    const key = await seed("main", "chat", owner, "needle needles");
    const started: string[] = [];
    const release = createDeferred();
    const searchTranscripts = transcriptSearch.searchSessionTranscripts;
    vi.spyOn(transcriptSearch, "searchSessionTranscripts").mockImplementation(async (...args) => {
      started.push(args[0].query);
      await release.promise;
      return searchTranscripts(...args);
    });
    const from = (connId: string, params: Record<string, unknown>) =>
      search(context, { ...identifiedClient(owner), connId }, params);
    const scope = paletteScope;
    const recall = { requesterAgentId: "main", requesterSessionKey: key };
    const outdated = from("one", { query: "needle", scope });
    const kept = [
      from("one", { query: "needle", scope: { ...scope, agentId: "main" } }),
      from("two", { query: "needle", scope }),
      from("one", { query: "needle", recall }),
    ];
    await vi.waitFor(() => expect(started).toHaveLength(4));
    const reordered = Object.fromEntries(Object.entries(scope).toReversed());
    kept.push(from("one", { query: "needles", scope: reordered }));
    await vi.waitFor(() => expect(started).toHaveLength(5));
    release.resolve();
    expect((await outdated).ok).toBe(false);
    for (const response of await Promise.all(kept)) {
      expect(response.ok, response.error?.message).toBe(true);
      expect(response.payload?.results.map((hit) => hit.sessionKey)).toEqual([key]);
    }
  });
});

test("a new search also stops a repeated older search that is still running", async () => {
  await withSearchState(async () => {
    const owner = ensureProfileForEmail("search-repeat@example.test").id;
    const context = requestContext({ agents: { entries: { main: {} } } });
    setRuntimeConfigSnapshot(context.getRuntimeConfig());
    await seed("main", "chat", owner, "needle needles");
    const signals: Array<AbortSignal | undefined> = [];
    const release = createDeferred();
    const searchTranscripts = transcriptSearch.searchSessionTranscripts;
    vi.spyOn(transcriptSearch, "searchSessionTranscripts").mockImplementation(async (...args) => {
      signals.push(args[4]);
      if (signals.length === 2) {
        await release.promise;
      }
      return searchTranscripts(...args);
    });
    const run = (query: string) =>
      search(
        context,
        { ...identifiedClient(owner), connId: "one" },
        { query, scope: paletteScope },
      );
    const repeated = [run("needle"), run("needle")];
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    expect((await Promise.race(repeated)).ok).toBe(true);
    const newest = run("needles");
    await vi.waitFor(() => expect(signals).toHaveLength(3));
    expect(signals[1]?.aborted).toBe(true);
    release.resolve();
    expect((await Promise.all(repeated)).filter((response) => !response.ok)).toHaveLength(1);
    expect((await newest).ok).toBe(true);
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

test("names the forks that share a match and hides the ones the viewer cannot open", async () => {
  await withSearchState(async () => {
    const owner = ensureProfileForEmail("fork-search@example.test").id;
    const cfg: OpenClawConfig = {
      agents: { entries: { main: {} } },
      session: { transcriptStorage: "v2" },
    };
    setRuntimeConfigSnapshot(cfg);
    const parentKey = await seed("main", "original", owner, "needle in shared history");
    const fork = async (name: string, creator: string, visibility: "shared" | "draft") => {
      const sessionKey = "agent:main:" + name;
      const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main" });
      const result = await forkSessionEntryFromParentTarget({
        agentId: "main",
        storePath,
        parentTarget: { canonicalKey: parentKey, storeKeys: [parentKey] },
        sessionTarget: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
        fallbackEntry: { sessionId: "", updatedAt: Date.now() },
      });
      expect.assert(result.status === "forked");
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey },
        {
          displayName: name,
          visibility,
          createdActor: { type: "human", source: "profile", id: creator },
        },
      );
      return { sessionKey, sessionId: result.fork.sessionId };
    };
    const visible = await fork("visible-fork", owner, "shared");
    await fork("private-fork", "someone-else", "draft");
    const result = await search(requestContext(cfg), identifiedClient(owner), {
      query: "needle",
      limit: 25,
      scope: { agentId: "main" },
    });
    expect(result.ok, result.error?.message).toBe(true);
    expect(result.payload?.results).toHaveLength(1);
    const [hit] = result.payload!.results;
    const shown = [hit!, ...(hit!.otherForks ?? [])].map(({ sessionKey }) => sessionKey);
    expect(shown.toSorted()).toEqual([parentKey, visible.sessionKey].toSorted());
    expect(result.payload?.sessions?.map((row) => [row.key, row.displayName]).toSorted()).toEqual([
      [parentKey, "original"],
      [visible.sessionKey, "visible-fork"],
    ]);
    expect(JSON.stringify(result.payload)).not.toContain("private-fork");

    const read = transcriptSearch.searchSessionTranscripts;
    vi.spyOn(transcriptSearch, "searchSessionTranscripts").mockImplementationOnce(
      async (...args) => {
        const page = await read(...args);
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey: visible.sessionKey },
          { archivedAt: Date.now() },
        );
        return page;
      },
    );
    const refreshed = await search(requestContext(cfg), identifiedClient(owner), {
      query: "needle",
      limit: 25,
      scope: { agentId: "main" },
    });
    expect(refreshed.ok, refreshed.error?.message).toBe(true);
    expect(refreshed.payload?.results.map((row) => [row.sessionKey, row.otherForks])).toEqual([
      [parentKey, undefined],
    ]);
  });
});

async function withColdSearchState(run: (cfg: OpenClawConfig, owner: string) => Promise<void>) {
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
    await run(cfg, owner);
  });
}

test("scope reports only authorized cold transcripts without restoring them", async () => {
  await withColdSearchState(async (cfg, owner) => {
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
        storePath: resolveOpenClawAgentSqlitePath({ agentId: "main" }),
        query: "needle",
        sessionKeys: ["agent:main:visible", "agent:main:hidden"],
      }),
    ).toMatchObject({ hits: [], archivedTranscriptsExcluded: 2 });
  });
});

test("scoped search keeps another chat's cold count through unrelated archives", async () => {
  await withColdSearchState(async (cfg, owner) => {
    const others = [await seed("main", "first", owner), await seed("main", "second", owner)];
    const read = transcriptSearch.searchSessionTranscripts;
    let calls = 0;
    vi.spyOn(transcriptSearch, "searchSessionTranscripts").mockImplementation(async (...args) => {
      const page = await read(...args);
      const sessionKey = expectDefined(others[calls++], "bounded search attempt");
      await upsertSessionEntryCore({ agentId: "main", sessionKey }, { archivedAt: Date.now() });
      return page;
    });
    const result = await search(requestContext(cfg), identifiedClient(owner), {
      query: "needle",
      scope: {},
    });
    expect(result.ok, result.error?.message).toBe(true);
    expect(result.payload).toEqual({ results: [], sessions: [], archivedTranscriptsExcluded: 1 });
    expect(calls).toBe(1);
  });
});

test("scoped search drops the cold count when its only contributing chat is archived", async () => {
  await withColdSearchState(async (cfg, owner) => {
    const read = transcriptSearch.searchSessionTranscripts;
    vi.spyOn(transcriptSearch, "searchSessionTranscripts").mockImplementationOnce(
      async (...args) => {
        const page = await read(...args);
        expect(page).toMatchObject({ hits: [], archivedTranscriptsExcluded: 1 });
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey: "agent:main:visible" },
          { archivedAt: Date.now() },
        );
        return page;
      },
    );
    const result = await search(requestContext(cfg), identifiedClient(owner), {
      query: "needle",
      scope: {},
    });
    expect(result.ok, result.error?.message).toBe(true);
    expect(result.payload).toEqual({ results: [], sessions: [] });
  });
});

test("scoped search admits an older match when an archived chat occupied the ranking window", async () => {
  await withSearchState(async () => {
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const owner = ensureProfileForEmail("window-search@example.test").id;
    const best = await seed("main", "best", owner, "needle needle needle needle needle needle");
    const busy = await seed("main", "busy", owner);
    await persistSessionTranscriptTurn(
      { agentId: "main", sessionKey: busy, sessionId: "main-busy" },
      {
        cwd: "/fixture",
        updateMode: "none",
        messages: Array.from({ length: 1998 }, (_, index) => ({
          eventId: `busy-${index}`,
          message: {
            role: "user" as const,
            content: "routine team note about the status of the needle project",
          },
          now: 1000 + index,
        })),
      },
    );
    const first = await seed("main", "first", owner, "needle needle");
    const second = await seed("main", "second", owner, "needle");
    const read = transcriptSearch.searchSessionTranscripts;
    const reads = vi.spyOn(transcriptSearch, "searchSessionTranscripts");
    reads.mockImplementationOnce(async (...args) => {
      const page = await read(...args);
      expect(page.hits.map((hit) => hit.sessionKey)).toEqual([first]);
      expect(page.metadataSessionKeys).toContain(second);
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: busy },
        { archivedAt: Date.now() },
      );
      return page;
    });
    const result = await search(requestContext(cfg), identifiedClient(owner), {
      query: "needle",
      limit: 1,
      scope: {},
    });
    expect(result.ok, result.error?.message).toBe(true);
    expect(result.payload?.results.map((hit) => hit.sessionKey)).toEqual([best]);
    expect(reads).toHaveBeenCalledTimes(2);
  });
});

test("scoped search drops truncation when the omitted match is archived", async () => {
  await withSearchState(async () => {
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const owner = ensureProfileForEmail("truncated-search@example.test").id;
    const first = await seed("main", "first", owner, "needle");
    const second = await seed("main", "second", owner, "needle");
    const read = transcriptSearch.searchSessionTranscripts;
    let retained: string | undefined;
    vi.spyOn(transcriptSearch, "searchSessionTranscripts").mockImplementationOnce(
      async (...args) => {
        const page = await read(...args);
        expect(page.truncated).toBe(true);
        retained = expectDefined(page.hits[0], "first search hit").sessionKey;
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey: retained === first ? second : first },
          { archivedAt: Date.now() },
        );
        return page;
      },
    );
    const result = await search(requestContext(cfg), identifiedClient(owner), {
      query: "needle",
      limit: 1,
      scope: {},
    });
    expect(result.ok, result.error?.message).toBe(true);
    expect(result.payload?.results.map((hit) => hit.sessionKey)).toEqual([retained]);
    expect(result.payload).not.toHaveProperty("truncated");
  });
});

test("offers a narrower transcript search when the worker runs out of memory", async () => {
  await withSearchState(async () => {
    const context = requestContext({ agents: { entries: { main: {} } } });
    setRuntimeConfigSnapshot(context.getRuntimeConfig());
    const viewer = ensureProfileForEmail("search-reader@example.test").id;
    const key = await seed("main", "plans", viewer, "travel plans");
    const client = identifiedClient(viewer);
    const failure = new WorkerTaskError(
      "Worker terminated [task=sessionTranscript.task]",
      "unavailable",
      {
        cause: Object.assign(new Error("JS heap out of memory"), {
          code: "ERR_WORKER_OUT_OF_MEMORY",
        }),
      },
    );
    vi.spyOn(transcriptSearch, "searchSessionTranscripts").mockRejectedValue(failure);
    for (const target of [{ sessionKeys: [key] }, { scope: {} }]) {
      const result = await search(context, client, { query: "plans", ...target });
      expect.soft(result).toMatchObject({
        ok: false,
        error: {
          code: "UNAVAILABLE",
          message: expect.stringMatching(/memory limit.*more specific keywords/i),
        },
      });
    }
  });
});

test("recall refreshes cold exclusions and lookahead even when its returned hit stays eligible", async () => {
  await withColdSearchState(async (cfg, owner) => {
    const requester = await seed("main", "requester", owner, undefined, {
      visibility: "draft",
      chatType: "group",
    });
    for (const [sessionKey, sessionId, now] of [
      ["agent:main:visible", "current-visible", 100],
      [requester, "main-requester", 200],
    ] as const) {
      await persistSessionTranscriptTurn(
        { agentId: "main", sessionKey, sessionId },
        {
          cwd: "/fixture",
          updateMode: "none",
          messages: [{ message: { role: "user", content: "会" }, now }],
        },
      );
    }
    const read = transcriptSearch.searchSessionTranscripts;
    const reads = vi.spyOn(transcriptSearch, "searchSessionTranscripts");
    reads.mockImplementationOnce(async (...args) => {
      const page = await read(...args);
      expect(page.hits.map((hit) => hit.sessionKey)).toEqual([requester]);
      expect(page.archivedTranscriptsExcluded ?? 0).toBe(0);
      expect(page.truncated).toBe(false);
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: requester },
        { chatType: "direct" },
      );
      return page;
    });
    const response = await search(requestContext(cfg), identifiedClient(owner), {
      query: "会",
      limit: 1,
      recall: { requesterAgentId: "main", requesterSessionKey: requester, sandboxed: true },
    });
    expect(response.ok, response.error?.message).toBe(true);
    expect(response.payload?.results.map((hit) => hit.sessionKey)).toEqual([requester]);
    expect(response.payload).toMatchObject({ archivedTranscriptsExcluded: 1, truncated: true });
    expect(reads).toHaveBeenCalledTimes(2);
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
        gateway: gatewayWithRole("viewer", {
          sessions: { others },
          agents: "*",
          scopes: ["operator.read"],
        }),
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

test.each([
  ["create", true],
  ["update", true],
  ["pending update", true],
  ["archive", true],
  ["device archive", true],
  ["archive during indexing", true],
  ["archive beside a truncated page", true],
  ["replace", false],
  ["revoke", false],
  ["archive and revoke", false],
  ["archive and move", false],
  ["placement refresh", false],
  ["archive hit", false],
] as const)(
  "scoped search handles a concurrent %s on every transcript read",
  async (change, succeeds) => {
    await withSearchState(async () => {
      const owner = ensureProfileForEmail("scoped-search@example.test").id;
      const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const visible = await seed("main", "visible", owner, "needle");
      const truncated = change === "archive beside a truncated page";
      if (truncated) {
        await appendTranscriptMessage(
          { agentId: "main", sessionKey: visible, sessionId: "main-visible" },
          { message: { role: "user", content: "another needle" } },
        );
      }
      const move = change === "archive and move" || change === "placement refresh";
      const text = change === "archive hit" ? "needle" : undefined;
      const others = [
        await seed("main", "first", "foreign", text),
        await seed("main", "second", "foreign", text),
      ];
      const read = transcriptSearch.searchSessionTranscripts;
      let calls = 0;
      const placementReads = vi.fn((_ids: readonly string[]) => new Map<string, never>());
      vi.spyOn(transcriptSearch, "searchSessionTranscripts").mockImplementation(async (...args) => {
        const page = await read(...args);
        const sessionKey = expectDefined(others[calls++], "bounded search attempt");
        const target = { agentId: "main", sessionKey };
        if (change === "create") {
          await seed("main", `other-${calls}`, owner, "needle");
        } else if (change === "pending update") {
          sessionChanges.emit({ ...target, factsInvalidated: "category" });
        } else if (change === "replace") {
          await replaceSessionEntry(target, { sessionId: "replacement", updatedAt: Date.now() });
        } else {
          await upsertSessionEntryCore(target, {
            ...(change === "update" && { label: "renamed" }),
            ...(move && { execNode: "other-device" }),
            ...(change !== "update" && change !== "revoke" && { archivedAt: Date.now() }),
            ...((change === "revoke" || change === "archive and revoke") && {
              visibility: "draft",
            }),
          });
        }
        if (change === "device archive") {
          await upsertSessionEntryCore(
            { agentId: "main", sessionKey: "agent:main:second" },
            { archivedAt: Date.now() },
          );
          placementReads.mockClear();
        }
        if (change === "placement refresh") {
          sessionChanges.emit({ all: true, scope: "worker-placements" });
        }
        return change === "archive during indexing" ? { ...page, indexing: true } : page;
      });
      const context = requestContext(cfg);
      if (change === "placement refresh" || change === "device archive") {
        context.workerSessionPlacementService = { getMany: placementReads };
        await initializeSessionReadContext(context);
        await expectDefined(
          getSessionRowProjection(context),
          "search projection",
        ).ensureMaterialized();
      }
      const result = await search(context, identifiedClient(owner), {
        query: "needle",
        limit: truncated ? 1 : 10,
        scope: {
          agentId: "main",
          excludeDock: true,
          configuredAgentsOnly: true,
          ...((move || change === "device archive") && { environmentId: "gateway" }),
        },
      });
      if (!succeeds) {
        expect(result).toMatchObject({
          ok: false,
          error: {
            code: "UNAVAILABLE",
            message: "Session search scope changed while reading; retry the request",
          },
        });
        expect(calls).toBe(2);
      } else {
        expect(result.ok, result.error?.message).toBe(true);
        expect(result.payload?.results.map((hit) => hit.sessionKey)).toEqual([visible]);
        expect(result.payload?.sessions?.map((row) => row.key)).toEqual([visible]);
        expect(result.payload?.truncated).toBe(truncated || undefined);
        expect(result.payload).not.toHaveProperty("metadataSessionKeys");
        if (change === "archive during indexing") {
          expect(result.payload?.indexing).toBe(true);
        }
        if (change === "device archive") {
          expect(placementReads).toHaveBeenCalledWith(
            expect.arrayContaining(["main-first", "main-second"]),
          );
        }
        expect(calls).toBe(1);
      }
    });
  },
);

test("recall reads once when another chat opens before each worker dispatch", async () => {
  await withSearchState(async () => {
    const owner = ensureProfileForEmail("recall-queue@example.test").id;
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const visible = await seed("main", "queued-visible", owner, "needle");
    const read = transcriptSearch.searchSessionTranscripts;
    let calls = 0;
    vi.spyOn(transcriptSearch, "searchSessionTranscripts").mockImplementation(async (...args) => {
      await seed("main", `queued-other-${++calls}`, owner);
      return read(...args);
    });
    const result = await search(requestContext(cfg), identifiedClient(owner), {
      query: "needle",
      recall: { requesterAgentId: "main", requesterSessionKey: "agent:main:main" },
    });
    expect(result.payload?.results.map((hit) => hit.sessionKey)).toEqual([visible]);
    expect(calls).toBe(1);
  });
});

test("recall tolerates unrelated chats completing turns during its worker read", async () => {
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
      for (const target of busy.slice(calls * 2, calls * 2 + 2)) {
        sessionChanges.emit({ agentId: "main", sessionKey: target.sessionKey });
        await persistSessionTranscriptTurn(
          { agentId: "main", ...target },
          {
            cwd: "/fixture",
            updateMode: "none",
            touchSessionEntry: true,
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
    expect(calls).toBe(1);
  });
});

test("recall keeps an authorized hit through a model catalog refresh without rereading", async () => {
  await withSearchState(async () => {
    const owner = ensureProfileForEmail("recall-catalog@example.test").id;
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const visible = await seed("main", "catalog-visible", owner, "needle");
    const read = transcriptSearch.searchSessionTranscripts;
    const reads = vi.spyOn(transcriptSearch, "searchSessionTranscripts");
    reads.mockImplementation(async (...args) => {
      const result = await read(...args);
      notifyPreparedModelRuntimePublication({ phase: "published" });
      return result;
    });
    const result = await search(requestContext(cfg), identifiedClient(owner), {
      query: "needle",
      recall: { requesterAgentId: "main", requesterSessionKey: "agent:main:main" },
    });
    expect(result.ok, result.error?.message).toBe(true);
    expect(result.payload?.results.map((hit) => hit.sessionKey)).toEqual([visible]);
    expect(reads).toHaveBeenCalledOnce();
  });
});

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

test.each(
  (["clear", "replace", "suffix"] as const).flatMap((shape) =>
    ([true, false] as const).map((certified) => [shape, certified] as const),
  ),
)(
  "recall discards hits when a %s transcript rewrite lands during its worker read (activity summary: %s)",
  async (shape, certified) => {
    await withSearchState(async () => {
      const owner = ensureProfileForEmail("recall-rewrite@example.test").id;
      const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const sessionId = "main-rewrite-target";
      const messageCount = shape === "suffix" ? 2 : 1;
      const key = await seed(
        "main",
        "rewrite-target",
        owner,
        shape === "suffix" ? undefined : "needle",
        certified
          ? {
              activitySummary: {
                version: 1,
                text: "needle discussion",
                updatedAt: Date.now(),
                sessionId,
                generation: null,
                maxSeq: null,
                leafEntryId: null,
                coveredMessages: messageCount,
                totalMessages: messageCount,
                omittedContent: false,
              },
            }
          : {},
      );
      const scope = resolveSqliteTranscriptScope({
        agentId: "main",
        sessionKey: key,
        sessionId,
      });
      const prefix = timedMessageEvent("prefix", null, Date.now(), {
        role: "user",
        content: "unrelated prefix",
      });
      const events = [
        prefix,
        timedMessageEvent("needle", "prefix", Date.now(), { role: "assistant", content: "needle" }),
      ];
      if (shape === "suffix") {
        runOpenClawAgentWriteTransaction(
          (database) => replaceSqliteTranscriptEventsInTransaction(database, scope, events),
          { agentId: "main" },
        );
      }
      const read = transcriptSearch.searchSessionTranscripts;
      let landed = false;
      vi.spyOn(transcriptSearch, "searchSessionTranscripts").mockImplementation(async (...args) => {
        const result = await read(...args);
        if (!landed) {
          landed = true;
          runOpenClawAgentWriteTransaction(
            (database) => {
              if (shape === "suffix") {
                replaceSqliteTranscriptSuffixInTransaction(database, scope, {
                  expectedEvents: events,
                  nextEvents: [prefix],
                  persistedPrefixLength: 1,
                });
              } else {
                replaceSqliteTranscriptEventsInTransaction(
                  database,
                  scope,
                  shape === "clear"
                    ? []
                    : [
                        timedMessageEvent("replacement", null, Date.now(), {
                          role: "user",
                          content: "replacement",
                        }),
                      ],
                );
              }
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

test("selecting an earlier leaf invalidates the recall revision and truncated page", async () => {
  await withSearchState(async () => {
    const owner = ensureProfileForEmail("recall-branch@example.test").id;
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const sessionKey = await seed("main", "main", owner);
    const scope = { agentId: "main", sessionKey, sessionId: "main-main" };
    for (const [eventId, content] of [
      ["prefix", "retained topic"],
      ["first", "needle"],
      ["second", "needle"],
    ] as const) {
      await appendTranscriptMessage(scope, { eventId, message: { role: "user", content } });
    }
    const context = requestContext(cfg);
    const client = identifiedClient(owner);
    const params = {
      query: "needle",
      limit: 1,
      recall: { requesterAgentId: "main", requesterSessionKey: sessionKey },
    };
    const read = transcriptSearch.searchSessionTranscripts;
    const reads = vi.spyOn(transcriptSearch, "searchSessionTranscripts");
    reads.mockImplementationOnce(async (...args) => {
      const page = await read(...args);
      expect(page.hits).toHaveLength(1);
      expect(["first", "second"]).toContain(page.hits[0]?.messageId);
      expect(page.truncated).toBe(true);
      expect(
        await appendTranscriptEvent(scope, {
          type: "leaf",
          id: "back-to-prefix",
          parentId: "second",
          targetId: "prefix",
        }),
      ).toBe(true);
      return page;
    });
    const after = await search(context, client, params);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(after.ok, after.error?.message).toBe(true);
    expect(after.payload?.results).toEqual([]);
    expect(after.payload).not.toHaveProperty("truncated");
  });
});

test("recall keeps an existing hit without retrying on a same-session forward append", async () => {
  await withSearchState(async () => {
    const owner = ensureProfileForEmail("recall-forward@example.test").id;
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const sessionKey = await seed("main", "main", owner);
    const scope = { agentId: "main", sessionKey, sessionId: "main-main" };
    const original = await appendTranscriptMessage(scope, {
      message: { role: "user", content: "needle" },
    });
    const read = transcriptSearch.searchSessionTranscripts;
    const reads = vi.spyOn(transcriptSearch, "searchSessionTranscripts");
    reads.mockImplementationOnce(async (...args) => {
      const page = await read(...args);
      const appended = await appendTranscriptMessage(scope, {
        message: { role: "user", content: "unrelated continuation" },
      });
      expect(appended.appended).toBe(true);
      expect(appended.effectiveParentId).toBe(original.messageId);
      return page;
    });
    const response = await search(requestContext(cfg), identifiedClient(owner), {
      query: "needle",
      recall: { requesterAgentId: "main", requesterSessionKey: sessionKey },
    });
    expect(response.ok, response.error?.message).toBe(true);
    expect(response.payload?.results.map((hit) => hit.messageId)).toEqual([original.messageId]);
    expect(reads).toHaveBeenCalledTimes(1);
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
