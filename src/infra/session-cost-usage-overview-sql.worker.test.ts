import path from "node:path";
import { expect, it, vi } from "vitest";
import { getRuntimeConfig } from "../config/config.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import * as sessionEntryJson from "../config/sessions/session-entry-json.js";
import { writeUsage } from "../gateway/server-methods/usage.test-support.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { readUsageOverviewSqlInWorker } from "./session-cost-usage-overview-sql.worker.js";
import { QUARTER_MS } from "./session-cost-usage-quarters.js";
import { USAGE_COST_UNPRICED_FINGERPRINT } from "./session-cost-usage-rollup-codec.js";
import { discoverAllSessions, loadSessionCostSummary } from "./session-cost-usage.js";

it("decodes only the window's sessions, and only the fields the overview reads", async () => {
  await withOpenClawTestState({ label: "usage-overview-scope" }, async (state) => {
    const storePath = path.join(state.sessionsDir("main"), "sessions.json");
    const now = Date.now();
    // Session metadata the overview never reads; whole-entry decoding would carry it.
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
      });
      await writeUsage(scope, state.workspaceDir, 100, now - 60_000 - index * 1_000);
    }
    // Sessions without transcript activity in the range are outside the report population.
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
    const parse = vi.spyOn(sessionEntryJson, "parseCanonicalSqliteSessionEntry");
    try {
      const result = await readUsageOverviewSqlInWorker({
        operation: {
          kind: "overview-sql",
          startMs: endMs + 1 - 7 * 96 * QUARTER_MS,
          endMs,
          dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
          grouping: "family",
          page: { size: 50, sort: "recent", ascending: false, selected: [] },
          pricingFingerprint: USAGE_COST_UNPRICED_FINGERPRINT,
        },
        agentId: "main",
        listFiles: async () => [],
        sessionFileOf: (sessionId) => sessionId,
        readCache: async (read) => read(openOpenClawAgentDatabase({ agentId: "main" }).db),
        isCacheStore: () => true,
      });
      expect("report" in result && result.report.population).toBe(3);
      const decoded = parse.mock.calls.map(([row]) => row.entry_json);
      expect(decoded.length).toBeGreaterThan(0);
      for (const json of decoded) {
        expect(json).not.toContain("unread-");
        expect(json).not.toMatch(/idle-/u);
      }
    } finally {
      parse.mockRestore();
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
    // Cron continuation keeps the job key and its run key on one session id.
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
        pricingFingerprint: USAGE_COST_UNPRICED_FINGERPRINT,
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
    // Bulk-written sessions share one `updatedAt`.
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
          pricingFingerprint: USAGE_COST_UNPRICED_FINGERPRINT,
        },
        agentId: "main",
        listFiles: async () => [],
        sessionFileOf: (sessionId) => sessionId,
        readCache: async (read) => read(openOpenClawAgentDatabase({ agentId: "main" }).db),
        isCacheStore: () => true,
      });
      return "report" in result ? result.report.page.map((row) => row.sessionKey).toSorted() : [];
    };
    // `usageOverviewPage` orders tied rows by session key, ascending in a descending table.
    expect(await page(2, "recent", false)).toEqual(keys.slice(0, 2));
    expect(await page(4, "recent", false)).toEqual(keys.slice(0, 4));
    expect(await page(2, "tokens", true)).toEqual(keys.slice(3));
  });
});
