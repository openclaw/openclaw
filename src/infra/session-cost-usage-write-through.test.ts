import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  persistSessionTranscriptTurn,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { readTranscriptEventRows } from "../config/sessions/session-accessor.sqlite-read.js";
import { replaceTranscriptSuffixEventsSync } from "../config/sessions/session-accessor.sqlite-transcript-suffix-write.js";
import { rewriteTranscriptEventRowsExact } from "../config/sessions/session-accessor.sqlite-transcript-write.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { usageMessage } from "../gateway/server-methods/usage.test-support.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import {
  ensureSessionUsageTables,
  hasSessionUsageTables,
} from "../state/openclaw-agent-session-usage-schema.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { refreshCostUsageCacheForAgent } from "./session-cost-usage-aggregation.js";
import * as usageCache from "./session-cost-usage-cache.sqlite.js";
import { carryTranscriptUsageAcrossRewriteInTransaction } from "./session-cost-usage-write-through.js";
import { discoverAllSessions, loadSessionCostSummary } from "./session-cost-usage.js";
import { runSqliteImmediateTransactionSync } from "./sqlite-transaction.js";

const SOURCE = `SELECT s.applied_seq,
    (SELECT max(seq) FROM transcript_events e WHERE e.session_id = s.session_id) AS max_seq,
    (SELECT json_object('tokens', sum(total_tokens), 'cost', round(sum(total_cost), 9),
        'messages', sum(messages_total), 'user', sum(messages_user),
        'latency', sum(latency_count), 'latencySum', sum(latency_sum),
        'unmeasured', sum(cache_unmeasured_input),
        'missing', sum(missing_cost_entries))
      FROM session_usage_quarters q WHERE q.source_id = s.source_id) AS totals,
    (SELECT json_group_array(json_array(quarter_time, first_offset_ms, last_offset_ms,
        latency_min, latency_max))
      FROM (SELECT * FROM session_usage_quarters q WHERE q.source_id = s.source_id
        ORDER BY quarter_time)) AS quarters,
    (SELECT json_group_array(json_array(quarter_time, provider, model, calls, missing_cost_entries, round(total_cost, 9)))
      FROM (SELECT * FROM session_usage_models m WHERE m.source_id = s.source_id
        ORDER BY quarter_time, provider, model)) AS models
  FROM session_usage_sources s WHERE s.session_id = ?`;

const model = (id: string, input: number, output: number) => ({
  id,
  name: id,
  cost: { input, output, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  input: ["text" as const],
  maxTokens: 8192,
});
const config = {
  models: {
    providers: {
      fixture: {
        baseUrl: "https://pricing.invalid",
        models: [model("priced", 1.1, 3.3), model("free", 0, 0)],
      },
    },
  },
} satisfies OpenClawConfig;

type UsageSession = {
  turn: (
    tokens: number,
    cost: number,
    reply?: { status?: "partial" | "unavailable"; model?: string },
  ) => Promise<void>;
  refreshAgent: () => Promise<unknown>;
  rows: () => unknown[];
  recount: () => Promise<unknown[]>;
  refresh: () => Promise<{ totalTokens: number; totalCost: number; latencyCount: number }>;
  source: () => { applied_seq: number; max_seq: number; totals: Record<string, number> };
  db: ReturnType<typeof openOpenClawAgentDatabase>["db"];
  scope: { agentId: string; sessionKey: string; sessionId: string; storePath: string };
};

function generation(db: UsageSession["db"], sessionId: string) {
  return (
    db
      .prepare("SELECT generation FROM transcript_rewrite_watermarks WHERE session_id = ?")
      .get(sessionId) as { generation: string }
  ).generation;
}

async function withUsageSession(run: (session: UsageSession) => Promise<void>) {
  await withOpenClawTestState({ label: "usage-write-through" }, async (state) => {
    const agentId = "main";
    const sessionId = "write-through";
    const scope = {
      agentId,
      sessionKey: `agent:main:dashboard:${sessionId}`,
      sessionId,
      storePath: path.join(state.sessionsDir(agentId), "sessions.json"),
    };
    const quarterMs = 15 * 60_000;
    let now = Math.floor((Date.now() - 3_600_000) / quarterMs) * quarterMs;
    await upsertSessionEntryCore(scope, { sessionId, updatedAt: now });
    const turn: UsageSession["turn"] = async (tokens, cost, options) => {
      now += 60_000;
      const reply = usageMessage(tokens, now + 1_500, cost, 2);
      reply.model = options?.model ?? reply.model;
      if (options?.status) {
        reply.usage.cost.status = options.status;
      }
      await persistSessionTranscriptTurn(scope, {
        cwd: state.workspaceDir,
        updateMode: "none",
        messages: [
          { message: { role: "user", content: "question", timestamp: now }, now },
          { message: reply, now: now + 1_500 },
        ],
      });
    };
    const refresh = async () => {
      const [file] = await discoverAllSessions({ agentId });
      const summary = await loadSessionCostSummary({
        agentId,
        sessionId,
        sessionFile: file!.sessionFile,
        config,
      });
      return {
        totalTokens: summary!.totalTokens,
        totalCost: summary!.totalCost,
        latencyCount: summary!.latency?.count ?? 0,
      };
    };
    const { db } = openOpenClawAgentDatabase({ agentId });
    const source = () => {
      const row = db.prepare(SOURCE).get(sessionId) as {
        applied_seq: number;
        max_seq: number;
        totals: string;
      };
      return { ...row, totals: JSON.parse(row.totals) as Record<string, number> };
    };
    const refreshAgent = () => refreshCostUsageCacheForAgent({ config, agentId });
    const rows = () => {
      const { db: current } = openOpenClawAgentDatabase({ agentId });
      return ["quarters", "models", "tools"].flatMap((table) =>
        current
          .prepare(`SELECT * FROM session_usage_${table} ORDER BY 1, 2, 3, 4`)
          .all()
          .map(({ latency_p95: _onlyScans, ...row }) => row),
      );
    };
    const recount = async () => {
      openOpenClawAgentDatabase({ agentId }).db.exec(
        "UPDATE session_usage_sources SET applied_seq = NULL",
      );
      await refreshAgent();
      return rows();
    };
    await run({ turn, refresh, refreshAgent, source, rows, recount, db, scope });
  });
}

it("persists omitted cache reads separately from measured zero on append and refresh", async () => {
  await withUsageSession(async ({ turn, refresh, scope, source }) => {
    await turn(100, 0.01);
    await refresh();
    expect(source().totals.unmeasured).toBe(0);
    const now = Date.now();
    const reply = usageMessage(1000, now);
    const { cacheRead: _omitted, ...usage } = reply.usage;
    await persistSessionTranscriptTurn(scope, {
      updateMode: "none",
      messages: [
        {
          message: {
            ...reply,
            model: "fallback",
            usage: { ...usage, input: 900, cacheWrite: 100 },
          },
          now,
        },
      ],
    });
    const written = source();
    expect(written.applied_seq).toBe(written.max_seq);
    expect(written.totals).toMatchObject({ tokens: 1100, unmeasured: 1000 });
    await refresh();
    expect(source()).toEqual(written);
  });
});

it("counts each turn once in its append transaction and keeps those rows through refresh", async () => {
  await withUsageSession(async ({ turn, refresh, source }) => {
    await turn(100, 0.01);
    await refresh();
    const seeded = source();
    expect(seeded.applied_seq).toBe(seeded.max_seq);

    await turn(200, 0.02);
    await turn(300, 0.03);
    const written = source();
    expect(written.applied_seq).toBe(written.max_seq);
    expect(written.totals).toMatchObject({
      tokens: 600,
      cost: 0.06,
      messages: 6,
      user: 3,
      latency: 3,
      latencySum: 4_500,
    });

    const scanned = await refresh();
    expect(scanned).toEqual({
      totalTokens: 600,
      totalCost: expect.closeTo(0.06, 9),
      latencyCount: 3,
    });
    expect(source()).toEqual(written);
  });
});

const priced = { model: "priced" };
const free = { model: "free" };

it.each<{ replies: string; turns: Array<Parameters<UsageSession["turn"]>>; reread?: true }>([
  {
    replies: "with recorded costs",
    turns: [
      [200, 0.02],
      [300, 0.03],
    ],
  },
  {
    replies: "without recorded costs",
    turns: [
      [70_001, 0, priced],
      [90_001, 0, priced],
    ],
  },
  {
    replies: "on a zero-priced model",
    turns: [
      [200, 0, free],
      [300, 0, free],
    ],
  },
  {
    replies: "on a model without a price",
    turns: [
      [200, 0],
      [300, 0],
    ],
  },
  {
    replies: "that start recording costs",
    turns: [
      [70_001, 0, priced],
      [300, 0.03],
    ],
    reread: true,
  },
])("matches a full recount after new replies $replies", async ({ turns, reread }) => {
  await withUsageSession(async ({ turn, refreshAgent, rows, recount, db, scope }) => {
    await turn(100, 0.01);
    await refreshAgent();
    const [oldest] = readTranscriptEventRows({ db }, scope.sessionId);
    const setOldest = (eventJson: string) =>
      db
        .prepare(
          "UPDATE transcript_events SET event_json = ?, event_zstd = NULL WHERE session_id = ? AND seq = ?",
        )
        .run(eventJson, scope.sessionId, oldest!.seq);
    const facts = () => {
      const { rollup_facts: stored } = db
        .prepare("SELECT rollup_facts FROM session_usage_sources")
        .get() as { rollup_facts: string };
      const { checkpoint, lastUserTimestamp, pricingFingerprint } = JSON.parse(stored) as Record<
        string,
        unknown
      >;
      return { checkpoint, lastUserTimestamp, pricingFingerprint };
    };
    for (const [index, reply] of turns.entries()) {
      await turn(...reply);
      const prompt = readTranscriptEventRows({ db }, scope.sessionId).findLast(
        (row) => JSON.parse(row.eventJson).message?.role === "user",
      )!;
      const event = JSON.parse(prompt.eventJson);
      Object.assign(
        event.message,
        index === 0
          ? { content: "prepared question" }
          : { __openclaw: { steerTargetRunId: "run" } },
      );
      await rewriteTranscriptEventRowsExact(scope, {
        expectedGeneration: generation(db, scope.sessionId),
        rows: [{ event, expectedEventJson: prompt.eventJson, seq: prompt.seq }],
      });
    }
    if (!reread) {
      setOldest("unreadable");
    }

    await refreshAgent();

    const [refreshed, resumed] = [rows(), facts()];
    setOldest(oldest!.eventJson);
    expect(refreshed).toEqual(await recount());
    expect(resumed).toEqual(facts());
  });
});

it("counts every reply once when another lands while a refresh is writing", async () => {
  await withUsageSession(async ({ turn, refreshAgent, rows, recount }) => {
    await turn(100, 0.01);
    await refreshAgent();
    await turn(70_001, 0, priced);
    const prepare = usageCache.prepareSessionCostUsageRefreshLock;
    const spy = vi
      .spyOn(usageCache, "prepareSessionCostUsageRefreshLock")
      .mockImplementationOnce(async (...args) => {
        const lock = await prepare(...args);
        return {
          ...lock,
          writeRollup: async (...write) => {
            await turn(90_001, 0, priced);
            return lock.writeRollup(...write);
          },
        };
      });
    try {
      await refreshAgent();
    } finally {
      spy.mockRestore();
    }
    const refreshed = rows();
    expect(refreshed).toEqual(await recount());
  });
});

it("counts every reply once when a refresh stops partway and OpenClaw restarts", async () => {
  await withUsageSession(async ({ turn, refreshAgent, rows, recount, db }) => {
    await turn(100, 0.01);
    await refreshAgent();
    await turn(70_001, 0, priced);
    const appended = rows();
    db.exec(`CREATE TRIGGER usage_refresh_failure BEFORE INSERT ON session_usage_models
      BEGIN SELECT RAISE(ABORT, 'usage test failure'); END`);
    await expect(refreshAgent()).rejects.toThrow("usage test failure");
    db.exec("DROP TRIGGER usage_refresh_failure");
    expect(rows()).toEqual(appended);

    await closeOpenClawAgentDatabasesAsync();
    await turn(90_001, 0, priced);
    await refreshAgent();
    await refreshAgent();
    const refreshed = rows();
    expect(refreshed).toEqual(await recount());
  });
});

it("keeps the message when its usage write fails, and the next refresh recounts the source", async () => {
  await withUsageSession(async ({ turn, refresh, source, db }) => {
    await turn(100, 0.01);
    await refresh();
    const before = source();
    db.exec(`CREATE TRIGGER usage_write_failure BEFORE INSERT ON session_usage_quarters
      BEGIN SELECT RAISE(ABORT, 'usage test failure'); END`);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await turn(200, 0.02);
    } finally {
      db.exec("DROP TRIGGER usage_write_failure");
      warn.mockRestore();
    }
    const failed = source();
    expect(failed.max_seq).toBeGreaterThan(before.max_seq);
    expect(failed.applied_seq).toBe(before.applied_seq);
    expect(failed.totals).toEqual(before.totals);

    await turn(300, 0.03);
    expect(source().totals).toEqual(before.totals);

    await refresh();
    const repaired = source();
    expect(repaired.applied_seq).toBe(repaired.max_seq);
    expect(repaired.totals).toMatchObject({ tokens: 600, cost: 0.06, messages: 6, latency: 3 });

    await turn(400, 0.04);
    expect(source().totals).toMatchObject({ tokens: 1_000, cost: 0.1, messages: 8, latency: 4 });
  });
});

it("keeps rewriting history after the transaction that created the usage tables is rolled back", async () => {
  await withUsageSession(async ({ db, scope }) => {
    const carry = () =>
      runSqliteImmediateTransactionSync(db, () =>
        carryTranscriptUsageAcrossRewriteInTransaction(
          db,
          scope,
          { previous: "before", next: "after" },
          [],
        ),
      );
    expect(hasSessionUsageTables(db)).toBe(false);
    expect(() =>
      runSqliteImmediateTransactionSync(db, () => {
        ensureSessionUsageTables(db);
        carry();
        throw new Error("database or disk is full");
      }),
    ).toThrow("database or disk is full");
    expect(hasSessionUsageTables(db)).toBe(false);
    expect(carry).not.toThrow();
  });
});

it("stops applying after a removed tail, and the next refresh recounts the source once", async () => {
  await withUsageSession(async ({ turn, refresh, source, db, scope }) => {
    await turn(100, 0.01);
    await turn(200, 0.02);
    await refresh();
    const events = readTranscriptEventRows({ db }, scope.sessionId).map(({ eventJson }): unknown =>
      JSON.parse(eventJson),
    );
    expect(replaceTranscriptSuffixEventsSync(scope, events, events.slice(0, -2))).toBe(true);
    await turn(300, 0.03);
    expect(source().totals).toMatchObject({ tokens: 300, cost: 0.03 });

    await refresh();
    const repaired = source();
    expect(repaired.applied_seq).toBe(repaired.max_seq);
    expect(repaired.totals).toMatchObject({ tokens: 400, cost: 0.04, messages: 4, latency: 2 });

    await turn(400, 0.04);
    expect(source().totals).toMatchObject({ tokens: 800, cost: 0.08, messages: 6, latency: 3 });
  });
});

it("keeps a source current across an in-place rewrite that leaves counted usage unchanged", async () => {
  await withUsageSession(async ({ turn, refresh, source, db, scope }) => {
    await turn(100, 0.01);
    await turn(200, 0.02);
    await refresh();
    const sourceGeneration = () =>
      (
        db
          .prepare("SELECT checkpoint_generation FROM session_usage_sources WHERE session_id = ?")
          .get(scope.sessionId) as { checkpoint_generation: string }
      ).checkpoint_generation;
    type Event = {
      message: { role?: string; content?: unknown; usage: { totalTokens: number; output: number } };
    };
    const rows = readTranscriptEventRows({ db }, scope.sessionId);
    const question = rows.find((row) => JSON.parse(row.eventJson).message?.role === "user")!;

    const rewrite = async (row: typeof question, edit: (event: Event) => void) => {
      const event = JSON.parse(row.eventJson) as Event;
      edit(event);
      const before = generation(db, scope.sessionId);
      await rewriteTranscriptEventRowsExact(scope, {
        expectedGeneration: before,
        rows: [{ event, expectedEventJson: row.eventJson, seq: row.seq }],
      });
      expect(generation(db, scope.sessionId)).not.toBe(before);
    };
    await rewrite(question, (event) => {
      event.message.content = "corrected question";
    });
    expect(sourceGeneration()).toBe(generation(db, scope.sessionId));
    await turn(300, 0.03);
    const carried = source();
    expect(carried.applied_seq).toBe(carried.max_seq);
    expect(carried.totals).toMatchObject({ tokens: 600, cost: 0.06, messages: 6, latency: 3 });
    db.prepare("UPDATE session_usage_sources SET applied_seq = NULL WHERE session_id = ?").run(
      scope.sessionId,
    );
    await refresh();
    expect(source()).toEqual(carried);

    await turn(400, 0.04);
    const reply = readTranscriptEventRows({ db }, scope.sessionId).find(
      (row) => JSON.parse(row.eventJson).message?.role === "assistant",
    )!;
    const previous = sourceGeneration();
    await rewrite(reply, (event) => {
      event.message.usage.totalTokens += 1;
      event.message.usage.output += 1;
    });
    expect(sourceGeneration()).toBe(previous);
    await refresh();
    expect(source().totals).toMatchObject({ tokens: 1_001 });
  });
});

it("counts partial and unavailable turn costs as missing, exactly as a recount does", async () => {
  await withUsageSession(async ({ turn, refresh, source, db, scope }) => {
    await turn(100, 0.01);
    await refresh();
    await turn(200, 0.02, { status: "partial" });
    await turn(300, 0, { status: "unavailable" });
    const written = source();
    expect(written.applied_seq).toBe(written.max_seq);
    expect(written.totals).toMatchObject({ tokens: 600, cost: 0.03, missing: 2 });

    db.prepare("UPDATE session_usage_sources SET applied_seq = NULL WHERE session_id = ?").run(
      scope.sessionId,
    );
    await refresh();
    expect(source()).toEqual(written);
  });
});
