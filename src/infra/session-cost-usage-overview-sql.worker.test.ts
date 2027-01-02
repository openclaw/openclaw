import path from "node:path";
import { expect, it, vi } from "vitest";
import { getRuntimeConfig } from "../config/config.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import * as sessionAccessorStatus from "../config/sessions/session-accessor.sqlite-status.js";
import * as sessionEntryJson from "../config/sessions/session-entry-json.js";
import { writeUsage } from "../gateway/server-methods/usage.test-support.js";
import { rankUsageOverviewPageRows } from "../shared/usage-overview.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import * as sessionUsageSchema from "../state/openclaw-agent-session-usage-schema.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  readUsageOverviewSqlInWorker,
  type UsageOverviewSqlOperation,
} from "./session-cost-usage-overview-sql.worker.js";
import { QUARTER_MS } from "./session-cost-usage-quarters.js";
import { discoverAllSessions, loadSessionCostSummary } from "./session-cost-usage.js";

type WorkerInput = Parameters<typeof readUsageOverviewSqlInWorker>[0];

function overviewReader(
  now: number,
  days: number,
  grouping: UsageOverviewSqlOperation["grouping"],
) {
  const endMs = Math.ceil(now / QUARTER_MS) * QUARTER_MS - 1;
  return ({
    page = { size: 50, sort: "recent", ascending: false, selected: [] },
    listFiles = async () => [],
    sessionFileOf = (sessionId) => sessionId,
    readCache,
    viewer,
    creatorKeys,
    incremental,
  }: Pick<WorkerInput, "readCache"> &
    Partial<Pick<WorkerInput, "listFiles" | "sessionFileOf">> &
    Partial<Pick<UsageOverviewSqlOperation, "page" | "viewer" | "creatorKeys" | "incremental">>) =>
    readUsageOverviewSqlInWorker({
      operation: {
        kind: "overview-sql",
        startMs: endMs + 1 - days * 96 * QUARTER_MS,
        endMs,
        dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
        grouping,
        page,
        ...(viewer ? { viewer } : {}),
        ...(creatorKeys ? { creatorKeys } : {}),
        ...(incremental ? { incremental } : {}),
      },
      agentId: "main",
      listFiles,
      sessionFileOf,
      readCache,
      isCacheStore: () => true,
    });
}

async function cacheMainSessionUsage() {
  for (const { sessionId, sessionFile } of await discoverAllSessions({ agentId: "main" })) {
    await loadSessionCostSummary({
      agentId: "main",
      sessionId,
      sessionFile,
      config: getRuntimeConfig(),
    });
  }
}

it("decodes only the window's sessions, and only the fields the overview reads", async () => {
  await withOpenClawTestState({ label: "usage-overview-scope" }, async (state) => {
    const storePath = path.join(state.sessionsDir("main"), "sessions.json");
    const now = Date.now();
    const unread = "unread-".repeat(64);
    const target = (sessionId: string) => ({
      agentId: "main",
      sessionKey: `agent:main:dashboard:${sessionId}`,
      sessionId,
      storePath,
    });
    for (let index = 0; index < 3; index += 1) {
      const scope = target(`active-${index}`);
      await upsertSessionEntryCore(scope, {
        sessionId: scope.sessionId,
        updatedAt: now - 60_000,
        label: `${unread}${index}`,
        ...(index === 1 ? { visibility: "draft" } : {}),
        ...(index === 2
          ? {
              visibility: "draft",
              createdActor: { type: "human", source: "profile", id: "fixture-viewer" },
            }
          : {}),
      });
      await writeUsage(scope, state.workspaceDir, 100, now - 60_000 - index * 1_000);
    }
    const idle = Array.from({ length: 12 }, (_, index) => `idle-${index}`);
    for (const sessionId of idle) {
      await upsertSessionEntryCore(target(sessionId), {
        sessionId,
        updatedAt: now - 60 * 86_400_000,
        label: `${unread}${sessionId}`,
      });
    }
    await cacheMainSessionUsage();

    const readOverview = overviewReader(now, 7, "family");
    const parse = vi.spyOn(sessionEntryJson, "admitCanonicalSessionEntry");
    const decodeFacts = vi.spyOn(sessionUsageSchema, "decodeSessionNodeUsageFacts");
    const { db } = openOpenClawAgentDatabase({ agentId: "main" });
    const original = db.prepare.bind(db);
    const visibilityPlans: string[] = [];
    const prepare = vi.spyOn(db, "prepare").mockImplementation((query: string) => {
      const statement = original(query);
      if (query.includes("$.visibility") && query.includes("$.incognito")) {
        const plan = original(`EXPLAIN QUERY PLAN ${query}`).all() as Array<{ detail: string }>;
        visibilityPlans.push(...plan.map((row) => row.detail));
      }
      return statement;
    });
    try {
      const result = await readOverview({
        viewer: { creatorIds: ["fixture-viewer"], sessionCap: "view" },
        readCache: async (read) => read(db),
      });
      expect("report" in result && result.report.population).toBe(2);
      expect("report" in result && result.report.tableTotals.tokens).toBe(200);
      expect(
        visibilityPlans.some((detail) =>
          detail.includes("USING COVERING INDEX idx_agent_session_nodes_usage_restricted"),
        ),
      ).toBe(true);
      const decoded = parse.mock.calls.map(([record]) => JSON.stringify(record));
      expect(decoded.length).toBeGreaterThan(0);
      expect(decodeFacts).toHaveBeenCalledTimes(decoded.length);
      expect(new Set(decoded).size).toBe(decoded.length);
      for (const json of decoded) {
        expect(json).not.toContain("unread-");
        expect(json).not.toMatch(/idle-/u);
      }
    } finally {
      prepare.mockRestore();
      parse.mockRestore();
      decodeFacts.mockRestore();
    }
  });
});

it("sums a store whose cron job and run keys share a session id in SQL", async () => {
  await withOpenClawTestState({ label: "usage-overview-aliases" }, async (state) => {
    const storePath = path.join(state.sessionsDir("main"), "sessions.json");
    const now = Date.now();
    const target = (sessionKey: string) => ({
      agentId: "main",
      sessionKey,
      sessionId: "run-1",
      storePath,
    });
    const run = target("agent:main:cron:job-1:run:run-1");
    for (const scope of [target("agent:main:cron:job-1"), run]) {
      await upsertSessionEntryCore(scope, { sessionId: "run-1", updatedAt: now - 60_000 });
    }
    await writeUsage(run, state.workspaceDir, 100, now - 60_000);
    await cacheMainSessionUsage();

    const readOverview = overviewReader(now, 7, "family");
    const result = await readOverview({
      readCache: async (read) => read(openOpenClawAgentDatabase({ agentId: "main" }).db),
    });
    expect(result).not.toHaveProperty("refusal");
    expect("report" in result && result.report.tableTotals.tokens).toBe(100);
    expect("report" in result && result.report.page.map((row) => row.sessionKey)).toEqual([
      "agent:main:cron:job-1:run:run-1",
    ]);
  });
});

it("keeps the date-selection statement under SQLite's CTE expansion cursor limit", async () => {
  await withOpenClawTestState({ label: "usage-overview-cursors" }, async (state) => {
    const storePath = path.join(state.sessionsDir("main"), "sessions.json");
    const now = Date.now();
    const scope = { agentId: "main", sessionKey: "agent:main:main", sessionId: "s-1", storePath };
    await upsertSessionEntryCore(scope, { sessionId: "s-1", updatedAt: now - 60_000 });
    await writeUsage(scope, state.workspaceDir, 100, now - 60_000);
    await cacheMainSessionUsage();
    const { db } = openOpenClawAgentDatabase({ agentId: "main" });
    const prepared: string[] = [];
    const original = db.prepare.bind(db);
    const prepare = vi.spyOn(db, "prepare").mockImplementation((text: string) => {
      prepared.push(text);
      return original(text);
    });
    const readOverview = overviewReader(now, 30, "family");
    try {
      const result = await readOverview({
        page: {
          size: 50,
          sort: "tokens",
          ascending: false,
          selected: [],
          days: [new Date(now - 60_000).toISOString().slice(0, 10)],
        },
        viewer: { creatorIds: [], sessionCap: "view" },
        readCache: async (read) => read(db),
      });
      expect("report" in result && result.report.matched?.tableTotals.tokens).toBe(100);
    } finally {
      prepare.mockRestore();
    }
    const statement = prepared.reduce((longest, text) =>
      text.length > longest.length ? text : longest,
    );
    const cursors = (
      db.prepare(`EXPLAIN ${statement}`).all() as Array<{ opcode: string; p1: number }>
    )
      .filter((op) => op.opcode.startsWith("Open"))
      .map((op) => op.p1);
    expect(Math.max(...cursors)).toBeLessThan(900);
  });
});

it("pages exactly the page size of sessions tied in table order, in session key order", async () => {
  await withOpenClawTestState({ label: "usage-overview-ties" }, async (state) => {
    const storePath = path.join(state.sessionsDir("main"), "sessions.json");
    const now = Date.now();
    const keys = Array.from({ length: 5 }, (_, index) => `agent:main:dashboard:tied-${index}`);
    for (const [index, sessionKey] of keys.entries()) {
      const scope = { agentId: "main", sessionKey, sessionId: `tied-${index}`, storePath };
      await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: now - 60_000 });
      await writeUsage(scope, state.workspaceDir, 100, now - 60_000);
    }
    openOpenClawAgentDatabase({ agentId: "main" }).db.exec(
      `UPDATE session_nodes SET updated_at = ${now}, entry_json = json_set(entry_json, '$.updatedAt', ${now})`,
    );
    await cacheMainSessionUsage();

    const readOverview = overviewReader(now, 7, "instance");
    const page = async (size: number, sort: "recent" | "tokens", ascending: boolean) => {
      const result = await readOverview({
        page: { size, sort, ascending, selected: [] },
        readCache: async (read) => read(openOpenClawAgentDatabase({ agentId: "main" }).db),
      });
      return "report" in result ? result.report.page.map((row) => row.sessionKey).toSorted() : [];
    };
    expect(await page(2, "recent", false)).toEqual(keys.slice(0, 2));
    expect(await page(4, "recent", false)).toEqual(keys.slice(0, 4));
    expect(await page(2, "tokens", true)).toEqual(keys.slice(3));
  });
});

it("keeps the SQLite transcript for a page row whose session also has an archived artifact", async () => {
  await withOpenClawTestState({ label: "usage-overview-covered-artifact" }, async (state) => {
    const now = Date.now();
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:dashboard:covered",
      sessionId: "covered",
      storePath: path.join(state.sessionsDir("main"), "sessions.json"),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: now - 60_000 });
    await writeUsage(scope, state.workspaceDir, 100, now - 60_000);
    await cacheMainSessionUsage();
    const readOverview = overviewReader(now, 1, "instance");
    const { db } = openOpenClawAgentDatabase({ agentId: "main" });
    const result = await readOverview({
      listFiles: async () => [
        {
          rollupKey: "archived",
          sessionFile: "covered.jsonl.deleted.2026-01-01T00-00-00.000Z",
          sessionId: scope.sessionId,
          mtimeMs: now - 120_000,
        },
      ],
      sessionFileOf: (sessionId) => `sqlite:${sessionId}`,
      readCache: async (read) => read(db),
    });
    expect("report" in result && result.report.tableTotals.tokens).toBe(100);
    expect("report" in result && result.report.entries[scope.sessionKey]?.sessionFile).toBe(
      "sqlite:covered",
    );
  });
});

it("reports every key competing for a range session id, not only the winner", async () => {
  await withOpenClawTestState({ label: "usage-overview-range-keys" }, async (state) => {
    const now = Date.now();
    const storePath = path.join(state.sessionsDir("main"), "sessions.json");
    const shown = {
      agentId: "main",
      sessionKey: "agent:main:dashboard:dup",
      sessionId: "dup",
      storePath,
    };
    const cron = { ...shown, sessionKey: "agent:main:cron:nightly:run:dup" };
    await upsertSessionEntryCore(shown, {
      sessionId: "dup",
      updatedAt: now - 60_000,
      createdActor: { type: "human", source: "profile", id: "fixture-viewer" },
    });
    await writeUsage(shown, state.workspaceDir, 100, now - 60_000);
    await upsertSessionEntryCore(cron, {
      sessionId: "dup",
      updatedAt: now - 30_000,
      visibility: "draft",
      createdActor: { type: "agent", id: "main" },
    });
    await cacheMainSessionUsage();
    const readOverview = overviewReader(now, 1, "instance");
    const { db } = openOpenClawAgentDatabase({ agentId: "main" });
    const result = await readOverview({
      viewer: { creatorIds: ["fixture-viewer"], sessionCap: "view" },
      sessionFileOf: (sessionId) => `sqlite:${sessionId}`,
      readCache: async (read) => read(db),
    });
    expect("report" in result && result.report.rangeKeys.toSorted()).toEqual(
      [cron.sessionKey, shown.sessionKey].toSorted(),
    );
  });
});

it("parses entries only for the requested page of a deep single-agent read", async () => {
  await withOpenClawTestState({ label: "usage-overview-deep-page" }, async (state) => {
    const now = Date.now();
    const storePath = path.join(state.sessionsDir("main"), "sessions.json");
    for (let index = 0; index < 12; index += 1) {
      const scope = {
        agentId: "main",
        sessionKey: `agent:main:dashboard:deep-${index}`,
        sessionId: `deep-${index}`,
        storePath,
      };
      await upsertSessionEntryCore(scope, {
        sessionId: scope.sessionId,
        updatedAt: now - 60_000 - index * 1_000,
      });
      await writeUsage(scope, state.workspaceDir, 100, now - 60_000 - index * 1_000);
    }
    await cacheMainSessionUsage();
    const readOverview = overviewReader(now, 1, "instance");
    const { db } = openOpenClawAgentDatabase({ agentId: "main" });
    const parse = vi.spyOn(sessionAccessorStatus, "parseSessionEntryJson");
    try {
      const result = await readOverview({
        page: {
          size: 10,
          sort: "recent",
          ascending: false,
          selected: [],
          creatorModel: { provider: "fixture", model: "usage-model" },
          hydrate: { offset: 8, limit: 2 },
        },
        sessionFileOf: (sessionId) => `sqlite:${sessionId}`,
        readCache: async (read) => read(db),
      });
      if (!("report" in result)) {
        throw new Error("expected an overview report");
      }
      expect(result.report.page).toHaveLength(10);
      expect(result.report.creatorModelTokens).toMatchObject([{ tokens: 1_200 }]);
      expect(parse.mock.calls.length).toBeLessThanOrEqual(2);
      const expected = rankUsageOverviewPageRows(
        new Map(result.report.page.map((row) => [row.sessionKey, row])),
        { ascending: false, selected: [], offset: 8, limit: 2 },
      );
      expect(expected).toHaveLength(2);
      expect(Object.keys(result.report.entries).toSorted()).toEqual(expected.toSorted());
    } finally {
      parse.mockRestore();
    }
  });
});

it("matches full overview totals in creatorsOnly mode and reuses unchanged sessions incrementally", async () => {
  await withOpenClawTestState({ label: "usage-overview-creators-incremental" }, async (state) => {
    const now = Date.now();
    const storePath = path.join(state.sessionsDir("main"), "sessions.json");
    const alice = { type: "human" as const, source: "profile" as const, id: "profile-alice" };
    const bob = { type: "human" as const, source: "profile" as const, id: "profile-bob" };
    for (let index = 0; index < 4; index += 1) {
      const scope = {
        agentId: "main",
        sessionKey: `agent:main:dashboard:inc-${index}`,
        sessionId: `inc-${index}`,
        storePath,
      };
      await upsertSessionEntryCore(scope, {
        sessionId: scope.sessionId,
        updatedAt: now - 120_000 + index * 1_000,
        createdActor: index < 2 ? alice : bob,
        ...(index === 3 ? { visibility: "draft" } : {}),
      });
      await writeUsage(scope, state.workspaceDir, 100 * (index + 1), now - 120_000 + index * 1_000);
    }
    await cacheMainSessionUsage();

    const readOverview = overviewReader(now, 7, "instance");
    const { db } = openOpenClawAgentDatabase({ agentId: "main" });
    const full = await readOverview({
      readCache: async (read) => read(db),
    });
    const cold = await readOverview({
      page: { creatorsOnly: true, size: 0, sort: "recent", ascending: false, selected: [] },
      creatorKeys: [JSON.stringify(["profile", "profile-alice"])],
      incremental: { epoch: "e1", toRevision: 1 },
      readCache: async (read) => read(db),
    });
    if (!("report" in full) || !("report" in cold)) {
      throw new Error("expected reports");
    }
    const normalizeActivity = (rows: typeof full.report.creatorActivity) =>
      rows.map((row) => ({
        ...row,
        days: row.days ? row.days.split(",").map(Number) : [],
      }));
    expect(cold.report.creators).toEqual(full.report.creators);
    expect(cold.report.creatorDays).toEqual(full.report.creatorDays);
    expect(normalizeActivity(cold.report.creatorActivity)).toEqual(
      normalizeActivity(full.report.creatorActivity),
    );

    const updatedScope = {
      agentId: "main",
      sessionKey: "agent:main:dashboard:inc-0",
      sessionId: "inc-0",
      storePath,
    };
    await writeUsage(updatedScope, state.workspaceDir, 250, now - 10_000);
    await cacheMainSessionUsage();

    const queries: string[] = [];
    const original = db.prepare.bind(db);
    const prepare = vi.spyOn(db, "prepare").mockImplementation((text: string) => {
      queries.push(text);
      return original(text);
    });
    try {
      const warm = await readOverview({
        page: { creatorsOnly: true, size: 0, sort: "recent", ascending: false, selected: [] },
        creatorKeys: [JSON.stringify(["profile", "profile-alice"])],
        incremental: {
          epoch: "e1",
          fromRevision: 1,
          toRevision: 2,
          dirtySessionIds: ["inc-0"],
          dirtySessionKeys: ["agent:main:dashboard:inc-0"],
        },
        readCache: async (read) => read(db),
      });
      const switched = await readOverview({
        page: { creatorsOnly: true, size: 0, sort: "recent", ascending: false, selected: [] },
        creatorKeys: [JSON.stringify(["profile", "profile-bob"])],
        incremental: {
          epoch: "e1",
          fromRevision: 2,
          toRevision: 2,
          dirtySessionIds: [],
          dirtySessionKeys: [],
        },
        readCache: async (read) => read(db),
      });
      if (!("report" in warm) || !("report" in switched)) {
        throw new Error("expected incremental reports");
      }
      expect(
        queries.some(
          (text) => text.includes("FROM session_usage_quarters") && !text.includes("source_id IN"),
        ),
      ).toBe(false);
      const freshAfter = await readOverview({
        readCache: async (read) => read(db),
      });
      if (!("report" in freshAfter)) {
        throw new Error("expected fresh report");
      }
      expect(warm.report.creators).toEqual(freshAfter.report.creators);
      expect(warm.report.creatorDays).toEqual(freshAfter.report.creatorDays);
      expect(switched.report.creators).toEqual(freshAfter.report.creators);

      const restricted = await readOverview({
        page: { creatorsOnly: true, size: 0, sort: "recent", ascending: false, selected: [] },
        viewer: { creatorIds: ["profile-alice"], sessionCap: "view" },
        creatorKeys: [JSON.stringify(["profile", "profile-bob"])],
        incremental: { epoch: "e1", toRevision: 2 },
        readCache: async (read) => read(db),
      });
      if (!("report" in restricted)) {
        throw new Error("expected restricted report");
      }
      expect(
        restricted.report.creators.find((row) => row.actor?.includes("profile-bob"))?.totals
          ?.total_tokens,
      ).toBe(300);
    } finally {
      prepare.mockRestore();
    }
  });
});
