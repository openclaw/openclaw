import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { captureRuntimeConfigAsyncReader, getRuntimeConfig } from "../../config/config.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { readTranscriptEventRows } from "../../config/sessions/session-accessor.sqlite-read.js";
import { replaceTranscriptSuffixEventsSync } from "../../config/sessions/session-accessor.sqlite-transcript-suffix-write.js";
import { refreshCostUsageCacheForAgent as refreshUsage } from "../../infra/session-cost-usage-aggregation.js";
import { repairTranscriptUsageTailInTransaction } from "../../infra/session-cost-usage-write-through.js";
import { runSqliteImmediateTransactionSync } from "../../infra/sqlite-transaction.js";
import type { SessionsUsageResult } from "../../shared/usage-types.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { ensureSessionUsageTables } from "../../state/openclaw-agent-session-usage-schema.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { bindSessionRowProjection } from "../session-row-projection-access.js";
import { createResidentSessionRowReader } from "../session-row-projection.test-support.js";
import * as usageResultCache from "./usage-result-cache.js";
import { invokeUsage, usageReply, writeUsage } from "./usage.test-support.js";

let sessionRows: ReturnType<typeof createResidentSessionRowReader>;

beforeEach(() => {
  const reader = createResidentSessionRowReader();
  sessionRows = reader;
  onTestFinished(() => reader.dispose());
  const uncached = vi
    .spyOn(usageResultCache, "loadSessionsUsageSnapshotCached")
    .mockImplementation((snapshot) => snapshot.load());
  onTestFinished(() => uncached.mockRestore());
});

function numberOf(row: unknown, column: string): number {
  const value = isRecord(row) ? row[column] : undefined;
  if (typeof value !== "number") {
    throw new Error(`row has no numeric ${column}`);
  }
  return value;
}

async function overviewReply() {
  const config = getRuntimeConfig();
  const projection = await sessionRows.ready();
  const [ok, payload, error] = usageReply(
    await invokeUsage(
      "sessions.usage",
      { projection: "overview", range: "7d", mode: "specific" },
      config,
      {
        context: bindSessionRowProjection(
          createDirectChatContext({ getRuntimeConfig: () => config }),
          () => projection,
        ),
      },
    ),
  );
  expect(ok, JSON.stringify(error)).toBe(true);
  return payload as SessionsUsageResult;
}

async function overviewTotals() {
  return (await overviewReply()).totals;
}

type Scenario = {
  db: OpenClawAgentDatabase["db"];
  dropLastEvents: (count: number) => void;
  turn: (tokens: number, cost?: number) => Promise<void>;
  expected: () => number;
  sourceId: () => number;
  quiesce: () => Promise<unknown>;
};

async function withScenario(label: string, run: (scenario: Scenario) => Promise<void>) {
  await withOpenClawTestState({ label }, async (state) => {
    await state.writeConfig({ plugins: { enabled: false } });
    await captureRuntimeConfigAsyncReader()();
    try {
      const sessionId = `${label}-session`;
      const scope = {
        agentId: "main",
        sessionKey: `agent:main:dashboard:${sessionId}`,
        sessionId,
        storePath: path.join(state.sessionsDir("main"), "sessions.json"),
      };
      let at = Date.now() - 3_600_000;
      await upsertSessionEntryCore(scope, { sessionId, updatedAt: at });
      const { db } = openOpenClawAgentDatabase({ agentId: "main" });
      ensureSessionUsageTables(db);
      const expected = () =>
        readTranscriptEventRows({ db }, sessionId).reduce((sum, row) => {
          const event: unknown = JSON.parse(row.eventJson);
          if (!isRecord(event) || event.supersedesEntryId || !isRecord(event.message)) {
            return sum;
          }
          const usage = event.message.usage;
          return (
            sum + (isRecord(usage) && typeof usage.totalTokens === "number" ? usage.totalTokens : 0)
          );
        }, 0);
      await run({
        db,
        dropLastEvents: (count) => {
          const events = readTranscriptEventRows({ db }, sessionId).map(({ eventJson }): unknown =>
            JSON.parse(eventJson),
          );
          expect(replaceTranscriptSuffixEventsSync(scope, events, events.slice(0, -count))).toBe(
            true,
          );
        },
        turn: async (tokens, cost = 0.01) => {
          at += 60_000;
          await writeUsage(scope, state.workspaceDir, tokens, at, cost);
        },
        expected,
        sourceId: () =>
          numberOf(
            db
              .prepare("SELECT source_id FROM session_usage_sources WHERE session_id = ?")
              .get(sessionId),
            "source_id",
          ),
        quiesce: () =>
          refreshUsage({ config: getRuntimeConfig(), agentId: "main", waitForRefresh: true }),
      });
    } finally {
      await sessionRows.dispose();
    }
  });
}

function snapshotSource(db: Scenario["db"], sourceId: number) {
  db.exec(`DROP TABLE IF EXISTS temp.snap_quarters; DROP TABLE IF EXISTS temp.snap_models;
    DROP TABLE IF EXISTS temp.snap_tools; DROP TABLE IF EXISTS temp.snap_source;
    CREATE TEMP TABLE snap_quarters AS SELECT * FROM session_usage_quarters WHERE source_id = ${sourceId};
    CREATE TEMP TABLE snap_models AS SELECT * FROM session_usage_models WHERE source_id = ${sourceId};
    CREATE TEMP TABLE snap_tools AS SELECT * FROM session_usage_tools WHERE source_id = ${sourceId};
    CREATE TEMP TABLE snap_source AS SELECT applied_seq FROM session_usage_sources WHERE source_id = ${sourceId};`);
  return () =>
    db.exec(`DELETE FROM session_usage_quarters WHERE source_id = ${sourceId};
      DELETE FROM session_usage_models WHERE source_id = ${sourceId};
      DELETE FROM session_usage_tools WHERE source_id = ${sourceId};
      INSERT INTO session_usage_quarters SELECT * FROM temp.snap_quarters;
      INSERT INTO session_usage_models SELECT * FROM temp.snap_models;
      INSERT INTO session_usage_tools SELECT * FROM temp.snap_tools;
      UPDATE session_usage_sources SET applied_seq = (SELECT applied_seq FROM temp.snap_source)
        WHERE source_id = ${sourceId};`);
}

function copySource(
  db: Scenario["db"],
  sourceId: number,
  copy: { key: string; sessionId: string; familyKey: string | null },
) {
  const copyId = numberOf(
    db
      .prepare(
        `INSERT INTO session_usage_sources (rollup_key, session_id, family_key,
           pricing_fingerprint, rollup_updated_at, checkpoint_generation, applied_seq)
         SELECT ?, ?, ?, pricing_fingerprint, rollup_updated_at, checkpoint_generation, applied_seq
         FROM session_usage_sources WHERE source_id = ? RETURNING source_id`,
      )
      .get(copy.key, copy.sessionId, copy.familyKey, sourceId),
    "source_id",
  );
  db.exec(`CREATE TEMP TABLE copied AS SELECT * FROM session_usage_quarters WHERE source_id = ${sourceId};
    UPDATE temp.copied SET source_id = ${copyId};
    INSERT INTO session_usage_quarters SELECT * FROM temp.copied;
    DROP TABLE temp.copied;`);
}

it("keeps usage for live and deleted chats after the state folder moves", async () => {
  await withScenario("tables-moved", async ({ db, turn, sourceId, quiesce }) => {
    await turn(100);
    const source = sourceId();
    const custom = "sqlite:main:custom-chat:/custom/store.sqlite";
    copySource(db, source, {
      key: "sqlite:main:deleted-chat:/old/openclaw-agent.sqlite",
      sessionId: "deleted-chat",
      familyKey: "agent:main:deleted-chat",
    });
    copySource(db, source, { key: custom, sessionId: "custom-chat", familyKey: null });
    db.prepare("UPDATE session_usage_sources SET rollup_key = ? WHERE source_id = ?").run(
      "sqlite:main:tables-moved-session:/old/openclaw-agent.sqlite",
      source,
    );
    expect((await overviewTotals()).totalTokens).toBe(200);
    await quiesce();
    await turn(50);
    expect((await overviewTotals()).totalTokens).toBe(250);
    expect(
      db
        .prepare("SELECT rollup_key FROM session_usage_sources WHERE session_id = 'custom-chat'")
        .get(),
    ).toEqual({ rollup_key: custom });
  });
});

it("stops counting a chat twice when an earlier refresh stored it under both folders", async () => {
  vi.mocked(usageResultCache.loadSessionsUsageSnapshotCached).mockRestore();
  await withScenario("tables-doubled", async ({ db, turn, sourceId }) => {
    await turn(100);
    copySource(db, sourceId(), {
      key: "sqlite:main:tables-doubled-session:/old/openclaw-agent.sqlite",
      sessionId: "tables-doubled-session",
      familyKey: "agent:main:dashboard:tables-doubled-session",
    });
    expect((await overviewTotals()).totalTokens).toBe(200);
    await refreshUsage({
      config: getRuntimeConfig(),
      agentId: "main",
      waitForRefresh: true,
      sessionFiles: [],
    });
    expect((await overviewTotals()).totalTokens).toBe(100);
  });
});

it("keeps the newer count of a deleted chat that was shortened after the move", async () => {
  await withScenario("tables-shortened", async ({ db, turn, sourceId, quiesce }) => {
    await turn(100);
    const source = sourceId();
    const { path: databasePath } = openOpenClawAgentDatabase({ agentId: "main" });
    const deleted = { sessionId: "shortened-chat", familyKey: "agent:main:shortened-chat" };
    const old = "sqlite:main:shortened-chat:/old/openclaw-agent.sqlite";
    copySource(db, source, { ...deleted, key: `sqlite:main:shortened-chat:${databasePath}` });
    copySource(db, source, { ...deleted, key: old });
    db.prepare(
      `UPDATE session_usage_sources SET applied_seq = applied_seq + 100,
         checkpoint_generation = 'before-shortening', rollup_updated_at = rollup_updated_at - 1
       WHERE rollup_key = ?`,
    ).run(old);
    db.prepare(
      `UPDATE session_usage_quarters SET total_tokens = 900
       WHERE source_id = (SELECT source_id FROM session_usage_sources WHERE rollup_key = ?)`,
    ).run(old);
    await quiesce();
    expect((await overviewTotals()).totalTokens).toBe(200);
  });
});

it("counts a new session from its first event, before any refresh", async () => {
  await withScenario("tables-new", async ({ turn, expected, quiesce }) => {
    await turn(100);
    await turn(200);
    expect((await overviewTotals()).totalTokens).toBe(300);
    await quiesce();
    expect((await overviewTotals()).totalTokens).toBe(expected());
  });
});

it("never marks a session's earlier history as counted when its source is missing", async () => {
  await withScenario("tables-history", async ({ db, turn, expected, sourceId, quiesce }) => {
    await turn(100);
    await turn(200);
    db.prepare("DELETE FROM session_usage_sources WHERE source_id = ?").run(sourceId());
    await turn(400);
    const applied = numberOf(
      db
        .prepare("SELECT applied_seq FROM session_usage_sources WHERE source_id = ?")
        .get(sourceId()),
      "applied_seq",
    );
    const first = numberOf(
      db
        .prepare("SELECT min(seq) AS seq FROM transcript_events WHERE session_id = ?")
        .get("tables-history-session"),
      "seq",
    );
    expect(applied).toBe(first - 1);
    await quiesce();
    expect((await overviewTotals()).totalTokens).toBe(expected());
    expect(expected()).toBe(700);
  });
});

it("repairs a tail an older build appended without counting it", async () => {
  await withScenario("tables-old-tail", async ({ db, turn, expected, sourceId, quiesce }) => {
    await turn(100);
    const restore = snapshotSource(db, sourceId());
    await turn(200);
    await turn(300);
    restore();
    expect((await overviewTotals()).totalTokens).toBe(100);
    await quiesce();
    expect((await overviewTotals()).totalTokens).toBe(expected());
    await turn(50);
    expect((await overviewTotals()).totalTokens).toBe(expected());
    expect(expected()).toBe(650);
  });
});

it("counts an unpriced call's tokens at once and keeps the chain", async () => {
  await withScenario("tables-unpriced", async ({ turn, expected, quiesce }) => {
    await turn(100);
    await turn(250, 0);
    const totals = await overviewTotals();
    expect(totals.totalTokens).toBe(350);
    expect(totals.missingCostEntries).toBe(1);
    await turn(50);
    expect((await overviewTotals()).totalTokens).toBe(400);
    await quiesce();
    expect((await overviewTotals()).totalTokens).toBe(expected());
  });
});

it("recounts a rewritten transcript once", async () => {
  await withScenario("tables-rewrite", async ({ dropLastEvents, turn, expected, quiesce }) => {
    await turn(100);
    await turn(200);
    dropLastEvents(1);
    await turn(40);
    expect((await overviewReply()).cacheStatus?.status).not.toBe("fresh");
    await quiesce();
    expect((await overviewTotals()).totalTokens).toBe(expected());
    expect(expected()).toBe(140);
  });
});

it("chains appends that race a tail repair, and never counts an event twice", async () => {
  await withScenario("tables-race", async ({ db, turn, expected, sourceId }) => {
    await turn(100);
    const restore = snapshotSource(db, sourceId());
    await turn(200);
    restore();
    await turn(300);
    expect((await overviewTotals()).totalTokens).toBe(100);
    repairTranscriptUsageTailInTransaction(db, sourceId());
    expect((await overviewTotals()).totalTokens).toBe(600);
    await turn(400);
    expect((await overviewTotals()).totalTokens).toBe(expected());
    expect(expected()).toBe(1000);
  });
});

it("retries a tail repair after a timeout without double counting", async () => {
  await withScenario("tables-retry", async ({ db, turn, expected, sourceId, quiesce }) => {
    await turn(100);
    const restore = snapshotSource(db, sourceId());
    await turn(200);
    await turn(300);
    restore();
    expect(() =>
      runSqliteImmediateTransactionSync(db, () => {
        repairTranscriptUsageTailInTransaction(db, sourceId());
        throw new Error("worker timeout");
      }),
    ).toThrow("worker timeout");
    expect((await overviewTotals()).totalTokens).toBe(100);
    repairTranscriptUsageTailInTransaction(db, sourceId());
    repairTranscriptUsageTailInTransaction(db, sourceId());
    await quiesce();
    await quiesce();
    expect((await overviewTotals()).totalTokens).toBe(expected());
    expect(expected()).toBe(600);
  });
});
