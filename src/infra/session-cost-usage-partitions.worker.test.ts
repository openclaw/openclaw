import fs from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it } from "vitest";
import {
  deleteSessionEntryLifecycle,
  persistSessionTranscriptTurn,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { usageMessage } from "../gateway/server-methods/usage.test-support.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { refreshCostUsageCacheForAgent as refreshUsage } from "./session-cost-usage-aggregation.js";
import { loadSessionCostSummariesFromCache } from "./session-cost-usage-cache-runtime.js";
import {
  acquireUsageLock,
  createUsageCacheWrite as rollup,
  createUsagePartitionWrites as partitions,
} from "./session-cost-usage-cache.fixtures.test-support.js";
import { readSessionCostUsageRollupRows as readRows } from "./session-cost-usage-cache.test-support.js";
import {
  createUsageTranscriptEntry,
  overviewRows,
} from "./session-cost-usage-fixtures.test-support.js";
import {
  LEGACY_USAGE_COST_PARTITION_SCOPE,
  USAGE_COST_PARTITION_SCOPE,
  usageCostPartitionKey,
} from "./session-cost-usage-partitions.js";
import { USAGE_COST_QUARTER_SCOPE } from "./session-cost-usage-quarters.js";
import { USAGE_COST_ROLLUP_SCOPE } from "./session-cost-usage-rollup-codec.js";
import {
  observeUsageWorkerReads,
  withUsageWorkerPreload,
} from "./session-cost-usage-worker-io.test-support.js";
import {
  discoverAllSessions,
  loadSessionCostSummary,
  loadSessionUsageOverviewFromCache,
} from "./session-cost-usage.js";

it("reads selected usage months through the index after outgrowing sparse statistics", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const agentId = "usage-indexed-months";
    const files = ["first", "second"].map((name) =>
      path.join(state.sessionsDir(agentId), `${name}.jsonl`),
    );
    const observer = await observeUsageWorkerReads(state.stateDir, files);
    await observer.run(async () => {
      await fs.mkdir(path.dirname(files[0]!), { recursive: true });
      const transcript =
        ["2026-01-01", "2026-09-01", "2026-10-01"]
          .map((date) =>
            JSON.stringify(
              createUsageTranscriptEntry(3, { timestamp: `${date}T00:00:00Z`, cost: 3 }),
            ),
          )
          .join("\n") + "\n";
      await Promise.all(files.map((file) => fs.writeFile(file, transcript)));
      const { db } = openOpenClawAgentDatabase({ agentId });
      db.exec(
        "INSERT INTO cache_entries (scope, key, value_json, updated_at) VALUES ('other', 'seed', '{}', 1); ANALYZE cache_entries; DELETE FROM cache_entries",
      );
      await refreshUsage({ config: {}, agentId, sessionFiles: files });
      await observer.clear();
      const result = await loadSessionCostSummariesFromCache({
        config: {},
        agentId,
        sessions: files.map((sessionFile) => ({ sessionFile })),
        startMs: Date.UTC(2026, 8, 1),
        endMs: Date.UTC(2026, 9, 1) - 1,
        requestRefresh: false,
      });
      expect(result.summaries.map((summary) => summary?.totalTokens)).toEqual([3, 3]);
      const reads = await observer.read();
      const plans = reads.flatMap((read) => (read.kind === "partitions" ? read.plan : []));
      expect(plans.length).toBeGreaterThan(0);
      expect(plans.filter((detail) => detail.startsWith("SCAN cache_entries"))).toEqual([]);
      expect(reads.filter((read) => read.kind === "transcript")).toEqual([]);
    });
  });
});

it("rebuilds retired usage partitions even when the transcript is unchanged", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const agentId = "usage-retired-partitions";
    const sessionFile = path.join(state.sessionsDir(agentId), "session.jsonl");
    await fs.mkdir(path.dirname(sessionFile), { recursive: true });
    const transcript = `${JSON.stringify({
      ...createUsageTranscriptEntry(10, { cost: 1 }),
      id: "retained",
      parentId: null,
    })}\n`;
    await fs.writeFile(sessionFile, transcript);
    const refresh = () => refreshUsage({ config: {}, agentId, sessionFiles: [sessionFile] });
    await refresh();
    const row = readRows(agentId)[0]!;
    const envelope: unknown = JSON.parse(row.valueJson);
    assert(isRecord(envelope) && isRecord(envelope.projection), "Expected a partition checkpoint");
    envelope.projection.version = 2;
    const { db } = openOpenClawAgentDatabase({ agentId });
    const countPartitions = db.prepare(
      "SELECT count(*) AS count FROM cache_entries WHERE scope = ?",
    );
    db.prepare("UPDATE cache_entries SET value_json = ? WHERE scope = ? AND key = ?").run(
      JSON.stringify(envelope),
      "session-cost-usage-rollup-v3",
      row.key,
    );
    db.prepare("UPDATE cache_entries SET scope = ?, key = ? WHERE scope = ?").run(
      LEGACY_USAGE_COST_PARTITION_SCOPE,
      [row.key, "2026-09-01"].join("\0"),
      USAGE_COST_PARTITION_SCOPE,
    );

    await refresh();
    expect(countPartitions.get(USAGE_COST_PARTITION_SCOPE)).toEqual({ count: 1 });
    expect(JSON.parse(readRows(agentId)[0]!.valueJson)).toMatchObject({
      projection: { version: 3 },
    });
    expect(await fs.readFile(sessionFile, "utf8")).toBe(transcript);
  });
});

it("retires selected months across batches atomically while retaining other partitions", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const agentId = "usage-partitions";
    const rollupId = "session.jsonl";
    const removedDates = Array.from({ length: 101 }, (_, index) =>
      new Date(Date.UTC(2010, index, 1)).toISOString().slice(0, 10),
    );
    const { db } = openOpenClawAgentDatabase({ agentId });
    const rows = () => db.prepare("SELECT * FROM cache_entries ORDER BY scope, key").all();
    await using owner = await acquireUsageLock(agentId);
    expect(
      await owner.writeRollup([
        {
          ...rollup(rollupId, { phase: "before" }),
          partitions: partitions([...removedDates, "2026-09-01"], { retained: true }, 1),
        },
        {
          ...rollup("other-session.jsonl", {}),
          partitions: partitions([removedDates[0]!, removedDates[100]!], { unrelated: true }, 2),
        },
      ]),
    ).toBe(true);
    db.prepare(
      "INSERT INTO cache_entries (scope, key, value_json, updated_at) VALUES (?, ?, ?, ?)",
    ).run("other", usageCostPartitionKey(rollupId, removedDates[0]!), "unchanged", 1);
    const before = rows();
    const update = [{ ...rollup(rollupId, { phase: "after" }, 2), removedDates }];
    // The last month fails after the first deletion batch has already run.
    db.exec(`CREATE TRIGGER refuse_late_month_delete BEFORE DELETE ON cache_entries
      WHEN OLD.scope = '${USAGE_COST_PARTITION_SCOPE}'
        AND OLD.key = '"session.jsonl":${removedDates[100]}'
      BEGIN SELECT RAISE(ABORT, 'late month delete refused'); END;`);
    await expect(owner.writeRollup(update)).rejects.toThrow("late month delete refused");
    expect(rows()).toEqual(before);
    db.exec("DROP TRIGGER refuse_late_month_delete");

    expect(await owner.writeRollup(update)).toBe(true);
    const removedKeys = new Set(removedDates.map((date) => usageCostPartitionKey(rollupId, date)));
    expect(rows()).toEqual(
      before
        .filter(
          (row) => row.scope !== USAGE_COST_PARTITION_SCOPE || !removedKeys.has(String(row.key)),
        )
        .map((row) =>
          row.scope === "session-cost-usage-rollup-v3" && row.key === rollupId
            ? Object.assign({}, row, { value_json: '{"phase":"after"}', updated_at: 2 })
            : row,
        ),
    );
  });
});

it.each([0, 24])(
  "keeps mixed usage writes indexed after outgrowing %i months of statistics",
  async (months) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const log = path.join(state.root, "usage-write-counts.txt");
      const preload = path.join(state.root, "usage-write-counts.cjs");
      await fs.writeFile(log, "");
      await fs.writeFile(
        preload,
        `const fs = require("node:fs");
const { isMainThread } = require("node:worker_threads");
if (!isMainThread) {
  const { DatabaseSync } = require("node:sqlite");
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function(sql) {
    const database = this;
    const statement = Reflect.apply(prepare, this, [sql]);
    const kind = /^delete from "cache_entries"/i.test(sql) ? "delete"
      : /^insert into "cache_entries"/i.test(sql) ? "insert" : null;
    if (kind) for (const method of ["run", "all", "get"]) {
      const original = statement[method];
      statement[method] = function(...args) {
        const plan = Reflect.apply(prepare, database, ["EXPLAIN QUERY PLAN " + sql]).all(...args);
        fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ kind, plan }) + "\\n");
        return Reflect.apply(original, this, args);
      };
    }
    return statement;
  };
}
`,
      );
      await withUsageWorkerPreload(state.stateDir, preload, async () => {
        const agentId = "usage-batched-publication";
        const { db } = openOpenClawAgentDatabase({ agentId });
        // Statistics describe one sparse session; refreshes later grow this cache.
        const seed = db.prepare(
          "INSERT INTO cache_entries (scope, key, value_json, updated_at) VALUES (?, ?, '{}', 1)",
        );
        for (let month = 0; month < months; month++) {
          for (const scope of [USAGE_COST_PARTITION_SCOPE, USAGE_COST_QUARTER_SCOPE]) {
            seed.run(scope, usageCostPartitionKey("seed", String(month)));
          }
        }
        seed.run(USAGE_COST_ROLLUP_SCOPE, "seed");
        db.exec("ANALYZE cache_entries; DELETE FROM cache_entries");
        await using owner = await acquireUsageLock(agentId);
        const ids = Array.from({ length: 50 }, (_, index) => `session-${index}`);
        await owner.writeRollup(
          [...ids, "unrelated"].map((id) =>
            Object.assign(rollup(id, { totalTokens: 7 }, 1, new Uint8Array([1])), {
              partitions: partitions(["2026-01-01", "2026-02-01"], { tokens: 3 }, 2),
            }),
          ),
        );
        await fs.writeFile(log, "");
        expect(
          await owner.writeRollup(
            ids.map((id, index) => ({
              ...rollup(id, { totalTokens: 20 + index }, 2, new Uint8Array([17])),
              partitions: partitions(
                [index < 25 ? "2026-03-01" : "2026-02-01"],
                { tokens: 10 + index },
                34,
              ),
              ...(index < 25 ? { replacePartitions: true } : { removedDates: ["2026-01-01"] }),
            })),
          ),
        ).toBe(true);
        const executions = (await fs.readFile(log, "utf8"))
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                kind: string;
                plan: { detail: string }[];
              },
          );
        expect(executions.filter(({ kind }) => kind === "insert")).toHaveLength(1);
        const deletes = executions.filter(({ kind }) => kind === "delete");
        expect(deletes.length).toBeGreaterThan(0);
        expect(
          deletes
            .flatMap(({ plan }) => plan.map(({ detail }) => detail))
            .filter((detail) => detail.startsWith("SCAN cache_entries")),
        ).toEqual([]);

        const rows = db
          .prepare(
            `SELECT scope, key, value_json, hex(blob) AS blob, updated_at
           FROM cache_entries WHERE scope IN (?, ?)`,
          )
          .all(USAGE_COST_ROLLUP_SCOPE, USAGE_COST_PARTITION_SCOPE);
        const row = (scope: string, key: string, value: object, blob: string, updated_at = 2) => ({
          scope,
          key,
          value_json: JSON.stringify(value),
          blob,
          updated_at,
        });
        const expected = ids.flatMap((id, index) => [
          row(USAGE_COST_ROLLUP_SCOPE, id, { totalTokens: 20 + index }, "11"),
          row(
            USAGE_COST_PARTITION_SCOPE,
            usageCostPartitionKey(id, index < 25 ? "2026-03-01" : "2026-02-01"),
            { tokens: 10 + index },
            "22",
          ),
        ]);
        expected.push(
          row(USAGE_COST_ROLLUP_SCOPE, "unrelated", { totalTokens: 7 }, "01", 1),
          ...["2026-01-01", "2026-02-01"].map((date) =>
            row(
              USAGE_COST_PARTITION_SCOPE,
              usageCostPartitionKey("unrelated", date),
              { tokens: 3 },
              "02",
              1,
            ),
          ),
        );
        expect(rows).toHaveLength(103);
        expect(rows).toEqual(expect.arrayContaining(expected));
      });
    });
  },
);

it("pairs quarter rows with their partitions through refresh, rollback writes, and pruning", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const agentId = "usage-quarter-lifecycle";
    const sessionsDir = state.sessionsDir(agentId);
    await fs.mkdir(sessionsDir, { recursive: true });
    const entry = (timestamp: string, tokens: number) =>
      JSON.stringify(createUsageTranscriptEntry(tokens, { timestamp, cost: tokens }));
    const first = path.join(sessionsDir, "first.jsonl");
    const second = path.join(sessionsDir, "second.jsonl");
    await fs.writeFile(
      first,
      `${entry("2026-08-31T23:50:00Z", 2)}\n${entry("2026-09-01T00:05:00Z", 3)}\n`,
    );
    await fs.writeFile(second, `${entry("2026-09-02T10:00:00Z", 5)}\n`);
    const { db } = openOpenClawAgentDatabase({ agentId });
    const count = (sql: string) =>
      (
        db.prepare(sql).get(USAGE_COST_PARTITION_SCOPE, USAGE_COST_QUARTER_SCOPE) as {
          count: number;
        }
      ).count;
    const coverage = () => ({
      partitions: count("SELECT count(*) AS count FROM cache_entries WHERE scope = ? OR ? IS NULL"),
      quarters: count(
        "SELECT count(*) AS count FROM cache_entries WHERE ? IS NOT NULL AND scope = ?",
      ),
      paired: count(`SELECT count(*) AS count FROM cache_entries p JOIN cache_entries q
        ON q.key = p.key AND q.updated_at = p.updated_at AND q.scope = ?2 WHERE p.scope = ?1`),
    });
    const overview = async () =>
      overviewRows(
        await loadSessionUsageOverviewFromCache({
          config: {},
          agentId,
          families: [[{ sessionFile: first }], [{ sessionFile: second }]],
          startMs: Date.UTC(2026, 7, 31),
          endMs: Date.UTC(2026, 8, 3) - 1,
          dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
        }),
      );
    await refreshUsage({
      config: {},
      agentId,
      sessionFiles: [first, second],
      waitForRefresh: true,
    });
    // The partition producer commits each month's quarter row with it.
    expect(coverage()).toEqual({ partitions: 3, quarters: 3, paired: 3 });
    expect(await overview()).toMatchObject({
      rows: [{ totalTokens: 5 }, { totalTokens: 5 }],
      summarizing: 0,
    });

    // A build without quarter rows rewrites a partition; the stale quarter row no longer pairs.
    db.prepare(
      "UPDATE cache_entries SET updated_at = updated_at + 1 WHERE scope = ? AND key = ?",
    ).run(USAGE_COST_PARTITION_SCOPE, usageCostPartitionKey(first, "2026-09-01"));
    // Report committed coverage immediately, then let the refresh owner repair the missing row.
    expect(await overview()).toMatchObject({
      rows: [null, { totalTokens: 5 }],
      computing: [true, false],
      summarizing: 1,
      cacheStatus: { status: "refreshing" },
    });
    await refreshUsage({ config: {}, agentId, sessionFiles: [first], waitForRefresh: true });
    expect(await overview()).toMatchObject({
      rows: [{ totalTokens: 5 }, { totalTokens: 5 }],
      computing: [false, false],
      summarizing: 0,
      cacheStatus: { status: "fresh" },
    });
    expect(coverage()).toEqual({ partitions: 3, quarters: 3, paired: 3 });
    const derived = db.prepare("SELECT * FROM cache_entries ORDER BY scope, key").all();
    await refreshUsage({ config: {}, agentId, sessionFiles: [first], waitForRefresh: true });
    expect(db.prepare("SELECT * FROM cache_entries ORDER BY scope, key").all()).toEqual(derived);

    // Removed months and pruned sessions delete their quarter rows with the partitions.
    await fs.writeFile(first, `${entry("2026-09-01T00:05:00Z", 3)}\n`);
    await refreshUsage({ config: {}, agentId, sessionFiles: [first], waitForRefresh: true });
    expect(coverage()).toEqual({ partitions: 2, quarters: 2, paired: 2 });
    await fs.unlink(second);
    const status = await refreshUsage({ config: {}, agentId, waitForRefresh: true });
    expect(status).toBe("refreshed");
    expect(coverage()).toEqual({ partitions: 1, quarters: 1, paired: 1 });
  });
});

it("does not materialize quarter partitions of unrequested sessions in the overview", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const agentId = "main";
    const storePath = path.join(state.sessionsDir(agentId), "sessions.json");
    const now = Date.UTC(2026, 10, 20, 12);
    for (const [sessionId, tokens] of [
      ["selected", 10],
      ["unrelated", 20],
    ] as const) {
      const scope = {
        agentId,
        sessionKey: "agent:main:dashboard:" + sessionId,
        sessionId,
        storePath,
      };
      await upsertSessionEntryCore(scope, { sessionId, updatedAt: now });
      await persistSessionTranscriptTurn(scope, {
        cwd: state.workspaceDir,
        updateMode: "none",
        messages: [{ message: usageMessage(tokens, now, tokens / 100, 2), now }],
      });
    }
    const sessions = await discoverAllSessions({ agentId });
    await refreshUsage({ config: {}, agentId, waitForRefresh: true });
    const session = sessions.find(({ sessionId }) => sessionId === "selected");
    assert(session);
    const observer = await observeUsageWorkerReads(state.stateDir, []);
    await observer.run(async () => {
      const overview = overviewRows(
        await loadSessionUsageOverviewFromCache({
          config: {},
          agentId,
          families: [[session]],
          startMs: Date.UTC(2026, 10, 7),
          endMs: Date.UTC(2026, 11, 7) - 1,
          dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
        }),
      );
      expect(overview).toMatchObject({
        rows: [{ totalTokens: 10, totalCost: 0.1 }],
        computing: [false],
        cacheStatus: { status: "fresh", cachedFiles: 1, pendingFiles: 0 },
      });
      expect((await observer.read()).filter(({ kind }) => kind === "quarter-row")).toEqual([
        { kind: "quarter-row", key: session.sessionFile },
      ]);
    });
  });
});

const SOURCE_FACTS = `SELECT s.session_id, s.applied_seq, s.agent_id, s.created_actor_type,
    s.created_actor_id, s.private, s.family_key,
    (SELECT max(seq) FROM transcript_events e WHERE e.session_id = s.session_id) AS max_seq
  FROM session_usage_sources s ORDER BY s.session_id`;

it("keeps each usage source's applied seq and session facts, and fills stores written before them", async () => {
  await withOpenClawTestState({ label: "usage-source-facts" }, async (state) => {
    const agentId = "main";
    const storePath = path.join(state.sessionsDir(agentId), "sessions.json");
    const now = Date.now() - 60_000;
    const sessions: Array<[string, Partial<SessionEntry>]> = [
      ["by-agent", { createdActor: { type: "agent", id: "main" }, usageFamilyKey: "family-1" }],
      ["by-human", { createdActor: { type: "human", source: "profile", id: "p1" } }],
      ["draft", { visibility: "draft" }],
    ];
    const write = async (sessionId: string, entry: Partial<SessionEntry>, turns: number) => {
      const scope = {
        agentId,
        sessionKey: `agent:main:dashboard:${sessionId}`,
        sessionId,
        storePath,
      };
      await upsertSessionEntryCore(scope, { sessionId, updatedAt: now, ...entry });
      await persistSessionTranscriptTurn(scope, {
        cwd: state.workspaceDir,
        updateMode: "none",
        messages: Array.from({ length: turns }, (_, turn) => ({
          message: usageMessage(10 + turn, now - turn * 1000, 0.01, 2),
          now: now - turn * 1000,
        })),
      });
    };
    const refresh = async () => {
      for (const { sessionId, sessionFile } of await discoverAllSessions({ agentId })) {
        await loadSessionCostSummary({ agentId, sessionId, sessionFile, config: {} });
      }
    };
    for (const [index, [sessionId, entry]] of sessions.entries()) {
      await write(sessionId, entry, index + 1);
    }
    await refresh();
    const { db } = openOpenClawAgentDatabase({ agentId });
    const facts = () => db.prepare(SOURCE_FACTS).all();
    const expected = [
      {
        session_id: "by-agent",
        agent_id: "main",
        created_actor_type: "agent",
        created_actor_id: "main",
        private: 0,
        family_key: "family-1",
      },
      {
        session_id: "by-human",
        agent_id: "main",
        created_actor_type: "human",
        created_actor_id: "p1",
        private: 0,
        family_key: "agent:main:dashboard:by-human",
      },
      {
        session_id: "draft",
        agent_id: "main",
        created_actor_type: null,
        created_actor_id: null,
        private: 1,
        family_key: "agent:main:dashboard:draft",
      },
    ];
    const rows = facts();
    expect(rows).toMatchObject(expected);
    for (const row of rows) {
      expect(row.applied_seq).toBe(row.max_seq);
    }

    // The entry writer keeps the facts current when sharing changes.
    await upsertSessionEntryCore(
      { agentId, sessionKey: "agent:main:dashboard:by-agent", storePath },
      { sessionId: "by-agent", updatedAt: now + 1, visibility: "draft" },
    );
    expect(facts()[0]).toMatchObject({ session_id: "by-agent", private: 1 });

    // A store written by a build without the columns gets them filled on the next usage write,
    // except for a session whose entry was deleted while its transcript was kept.
    db.exec(
      ["applied_seq", "agent_id", "created_actor_type", "created_actor_id", "private", "family_key"]
        .map((column) => `ALTER TABLE session_usage_sources DROP COLUMN ${column};`)
        .join(" "),
    );
    // `sessions.delete` with `deleteTranscript: false`.
    await deleteSessionEntryLifecycle({
      agentId,
      storePath,
      target: {
        canonicalKey: "agent:main:dashboard:draft",
        storeKeys: ["agent:main:dashboard:draft"],
      },
      archiveTranscript: false,
    });
    await write("later", {}, 1);
    await refresh();
    const filled = facts();
    expect(filled).toMatchObject([
      { ...expected[0], private: 1 },
      expected[1],
      {
        session_id: "draft",
        agent_id: null,
        created_actor_type: null,
        created_actor_id: null,
        private: null,
        family_key: null,
      },
      { session_id: "later", agent_id: "main", private: 0 },
    ]);
    for (const row of filled) {
      expect(row.applied_seq).toBe(row.max_seq);
    }
  });
});
