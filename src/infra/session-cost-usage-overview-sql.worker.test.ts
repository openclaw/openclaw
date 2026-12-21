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
import { readUsageOverviewSqlInWorker } from "./session-cost-usage-overview-sql.worker.js";
import { QUARTER_MS } from "./session-cost-usage-quarters.js";
import { discoverAllSessions, loadSessionCostSummary } from "./session-cost-usage.js";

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
    for (const { sessionId, sessionFile } of await discoverAllSessions({ agentId: "main" })) {
      await loadSessionCostSummary({
        agentId: "main",
        sessionId,
        sessionFile,
        config: getRuntimeConfig(),
      });
    }

    const endMs = Math.ceil(now / QUARTER_MS) * QUARTER_MS - 1;
    const parse = vi.spyOn(sessionEntryJson, "admitCanonicalSessionEntry");
    const decodeFacts = vi.spyOn(sessionUsageSchema, "decodeSessionNodeUsageFacts");
    const { db } = openOpenClawAgentDatabase({ agentId: "main" });
    const original = db.prepare.bind(db);
    const visibilityColumns: string[] = [];
    const prepare = vi.spyOn(db, "prepare").mockImplementation((query: string) => {
      const statement = original(query);
      if (query.includes(" AS member")) {
        visibilityColumns.push(...statement.columns().map(({ name }) => name));
      }
      return statement;
    });
    try {
      const result = await readUsageOverviewSqlInWorker({
        operation: {
          kind: "overview-sql",
          startMs: endMs + 1 - 7 * 96 * QUARTER_MS,
          endMs,
          dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
          grouping: "family",
          page: { size: 50, sort: "recent", ascending: false, selected: [] },
          viewer: { creatorIds: ["fixture-viewer"], sessionCap: "view" },
        },
        agentId: "main",
        listFiles: async () => [],
        sessionFileOf: (sessionId) => sessionId,
        readCache: async (read) => read(db),
        isCacheStore: () => true,
      });
      expect("report" in result && result.report.population).toBe(2);
      expect("report" in result && result.report.tableTotals.tokens).toBe(200);
      expect(visibilityColumns).toEqual(["session_key", "shared", "member"]);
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
    for (const { sessionId, sessionFile } of await discoverAllSessions({ agentId: "main" })) {
      await loadSessionCostSummary({
        agentId: "main",
        sessionId,
        sessionFile,
        config: getRuntimeConfig(),
      });
    }

    const endMs = Math.ceil(now / QUARTER_MS) * QUARTER_MS - 1;
    const result = await readUsageOverviewSqlInWorker({
      operation: {
        kind: "overview-sql",
        startMs: endMs + 1 - 7 * 96 * QUARTER_MS,
        endMs,
        dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
        grouping: "family",
        page: { size: 50, sort: "recent", ascending: false, selected: [] },
      },
      agentId: "main",
      listFiles: async () => [],
      sessionFileOf: (sessionId) => sessionId,
      readCache: async (read) => read(openOpenClawAgentDatabase({ agentId: "main" }).db),
      isCacheStore: () => true,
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
    for (const { sessionId, sessionFile } of await discoverAllSessions({ agentId: "main" })) {
      await loadSessionCostSummary({
        agentId: "main",
        sessionId,
        sessionFile,
        config: getRuntimeConfig(),
      });
    }
    const { db } = openOpenClawAgentDatabase({ agentId: "main" });
    const prepared: string[] = [];
    const original = db.prepare.bind(db);
    const prepare = vi.spyOn(db, "prepare").mockImplementation((text: string) => {
      prepared.push(text);
      return original(text);
    });
    const endMs = Math.ceil(now / QUARTER_MS) * QUARTER_MS - 1;
    try {
      const result = await readUsageOverviewSqlInWorker({
        operation: {
          kind: "overview-sql",
          startMs: endMs + 1 - 30 * 96 * QUARTER_MS,
          endMs,
          dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
          grouping: "family",
          page: {
            size: 50,
            sort: "tokens",
            ascending: false,
            selected: [],
            days: [new Date(now - 60_000).toISOString().slice(0, 10)],
          },
          viewer: { creatorIds: [], sessionCap: "view" },
        },
        agentId: "main",
        listFiles: async () => [],
        sessionFileOf: (sessionId) => sessionId,
        readCache: async (read) => read(db),
        isCacheStore: () => true,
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
    for (const { sessionId, sessionFile } of await discoverAllSessions({ agentId: "main" })) {
      await loadSessionCostSummary({
        agentId: "main",
        sessionId,
        sessionFile,
        config: getRuntimeConfig(),
      });
    }

    const endMs = Math.ceil(now / QUARTER_MS) * QUARTER_MS - 1;
    const page = async (size: number, sort: "recent" | "tokens", ascending: boolean) => {
      const result = await readUsageOverviewSqlInWorker({
        operation: {
          kind: "overview-sql",
          startMs: endMs + 1 - 7 * 96 * QUARTER_MS,
          endMs,
          dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
          grouping: "instance",
          page: { size, sort, ascending, selected: [] },
        },
        agentId: "main",
        listFiles: async () => [],
        sessionFileOf: (sessionId) => sessionId,
        readCache: async (read) => read(openOpenClawAgentDatabase({ agentId: "main" }).db),
        isCacheStore: () => true,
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
    for (const { sessionId, sessionFile } of await discoverAllSessions({ agentId: "main" })) {
      await loadSessionCostSummary({
        agentId: "main",
        sessionId,
        sessionFile,
        config: getRuntimeConfig(),
      });
    }
    const endMs = Math.ceil(now / QUARTER_MS) * QUARTER_MS - 1;
    const { db } = openOpenClawAgentDatabase({ agentId: "main" });
    const result = await readUsageOverviewSqlInWorker({
      operation: {
        kind: "overview-sql",
        startMs: endMs + 1 - 96 * QUARTER_MS,
        endMs,
        dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
        grouping: "instance",
        page: { size: 50, sort: "recent", ascending: false, selected: [] },
      },
      agentId: "main",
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
      isCacheStore: () => true,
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
    for (const { sessionId, sessionFile } of await discoverAllSessions({ agentId: "main" })) {
      await loadSessionCostSummary({
        agentId: "main",
        sessionId,
        sessionFile,
        config: getRuntimeConfig(),
      });
    }
    const endMs = Math.ceil(now / QUARTER_MS) * QUARTER_MS - 1;
    const { db } = openOpenClawAgentDatabase({ agentId: "main" });
    const result = await readUsageOverviewSqlInWorker({
      operation: {
        kind: "overview-sql",
        startMs: endMs + 1 - 96 * QUARTER_MS,
        endMs,
        dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
        grouping: "instance",
        page: { size: 50, sort: "recent", ascending: false, selected: [] },
        viewer: { creatorIds: ["fixture-viewer"], sessionCap: "view" },
      },
      agentId: "main",
      listFiles: async () => [],
      sessionFileOf: (sessionId) => `sqlite:${sessionId}`,
      readCache: async (read) => read(db),
      isCacheStore: () => true,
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
    for (const { sessionId, sessionFile } of await discoverAllSessions({ agentId: "main" })) {
      await loadSessionCostSummary({
        agentId: "main",
        sessionId,
        sessionFile,
        config: getRuntimeConfig(),
      });
    }
    const endMs = Math.ceil(now / QUARTER_MS) * QUARTER_MS - 1;
    const { db } = openOpenClawAgentDatabase({ agentId: "main" });
    const parse = vi.spyOn(sessionAccessorStatus, "parseSessionEntryJson");
    try {
      const result = await readUsageOverviewSqlInWorker({
        operation: {
          kind: "overview-sql",
          startMs: endMs + 1 - 96 * QUARTER_MS,
          endMs,
          dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
          grouping: "instance",
          page: {
            size: 10,
            sort: "recent",
            ascending: false,
            selected: [],
            hydrate: { offset: 8, limit: 2 },
          },
        },
        agentId: "main",
        listFiles: async () => [],
        sessionFileOf: (sessionId) => `sqlite:${sessionId}`,
        readCache: async (read) => read(db),
        isCacheStore: () => true,
      });
      if (!("report" in result)) {
        throw new Error("expected an overview report");
      }
      expect(result.report.page).toHaveLength(10);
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
