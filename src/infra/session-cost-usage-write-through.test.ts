import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  persistSessionTranscriptTurn,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { readTranscriptEventRows } from "../config/sessions/session-accessor.sqlite-read.js";
import { replaceTranscriptSuffixEventsSync } from "../config/sessions/session-accessor.sqlite-transcript-suffix-write.js";
import { rewriteTranscriptEventRowsExact } from "../config/sessions/session-accessor.sqlite-transcript-write.js";
import { usageMessage } from "../gateway/server-methods/usage.test-support.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { discoverAllSessions, loadSessionCostSummary } from "./session-cost-usage.js";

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

async function withUsageSession(
  run: (session: {
    turn: (tokens: number, cost: number, status?: "partial" | "unavailable") => Promise<void>;
    refresh: () => Promise<{ totalTokens: number; totalCost: number; latencyCount: number }>;
    source: () => { applied_seq: number; max_seq: number; totals: Record<string, number> };
    db: ReturnType<typeof openOpenClawAgentDatabase>["db"];
    scope: { agentId: string; sessionKey: string; sessionId: string; storePath: string };
  }) => Promise<void>,
) {
  await withOpenClawTestState({ label: "usage-write-through" }, async (state) => {
    const agentId = "main";
    const sessionId = "write-through";
    const scope = {
      agentId,
      sessionKey: `agent:main:dashboard:${sessionId}`,
      sessionId,
      storePath: path.join(state.sessionsDir(agentId), "sessions.json"),
    };
    let now = Date.now() - 3_600_000;
    await upsertSessionEntryCore(scope, { sessionId, updatedAt: now });
    const turn = async (tokens: number, cost: number, status?: "partial" | "unavailable") => {
      now += 60_000;
      const reply = usageMessage(tokens, now + 1_500, cost, 2);
      if (status) {
        reply.usage.cost.status = status;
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
        config: {},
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
    await run({ turn, refresh, source, db, scope });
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
    const generation = () =>
      (
        db
          .prepare("SELECT generation FROM transcript_rewrite_watermarks WHERE session_id = ?")
          .get(scope.sessionId) as { generation: string }
      ).generation;
    const sourceGeneration = () =>
      (
        db
          .prepare("SELECT checkpoint_generation FROM session_usage_sources WHERE session_id = ?")
          .get(scope.sessionId) as { checkpoint_generation: string }
      ).checkpoint_generation;
    type Event = {
      message: { role?: string; content?: unknown; usage: { totalTokens: number; output: number } };
    };
    const rewrite = async (seq: number, edit: (event: Event) => void) => {
      const row = readTranscriptEventRows({ db }, scope.sessionId).find((r) => r.seq === seq)!;
      const event = JSON.parse(row.eventJson) as Event;
      edit(event);
      const before = generation();
      await rewriteTranscriptEventRowsExact(scope, {
        expectedGeneration: before,
        rows: [{ event, expectedEventJson: row.eventJson, seq }],
      });
      expect(generation()).not.toBe(before);
    };
    const rows = readTranscriptEventRows({ db }, scope.sessionId);
    const question = rows.find((row) => JSON.parse(row.eventJson).message?.role === "user")!;

    await rewrite(question.seq, (event) => {
      event.message.content = "corrected question";
    });
    expect(sourceGeneration()).toBe(generation());
    await turn(300, 0.03);
    const carried = source();
    expect(carried.applied_seq).toBe(carried.max_seq);
    expect(carried.totals).toMatchObject({ tokens: 600, cost: 0.06, messages: 6, latency: 3 });
    db.prepare("UPDATE session_usage_sources SET applied_seq = NULL WHERE session_id = ?").run(
      scope.sessionId,
    );
    await refresh();
    expect(source()).toEqual(carried);

    const reply = readTranscriptEventRows({ db }, scope.sessionId).findLast(
      (row) => JSON.parse(row.eventJson).message?.role === "assistant",
    )!;
    const previous = sourceGeneration();
    await rewrite(reply.seq, (event) => {
      event.message.usage.totalTokens += 1;
      event.message.usage.output += 1;
    });
    expect(sourceGeneration()).toBe(previous);
    await refresh();
    expect(source().totals).toMatchObject({ tokens: 601 });
  });
});

it("counts partial and unavailable turn costs as missing, exactly as a recount does", async () => {
  await withUsageSession(async ({ turn, refresh, source, db, scope }) => {
    await turn(100, 0.01);
    await refresh();
    await turn(200, 0.02, "partial");
    await turn(300, 0, "unavailable");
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
