import { describe, expect, it } from "vitest";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import { runSqliteImmediateTransactionSync } from "../../infra/sqlite-transaction.js";
import { listOpenSessionInboxRowsInDatabase } from "../../sessions/session-inbox.kernel.js";
import type { DB } from "../../state/openclaw-state-db.generated.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createSubagentRunRecord } from "../subagent-test-fixtures.test-helpers.js";
import { bindSubagentRunRecord } from "./registry/subagent-registry.store.codec.js";
import { writeSubagentRunValuesInDatabase } from "./registry/subagent-registry.store.kernel.js";
import type { SubagentRunRecord } from "./registry/subagent-registry.types.js";
import { collectSubagentCompletionInboxRows } from "./subagent-completion-inbox.kernel.js";
import { importLegacySubagentCompletionsInDatabase } from "./subagent-completion-inbox.worker.js";

const run = (runId: string, overrides: Partial<SubagentRunRecord> = {}) =>
  createSubagentRunRecord({
    runId,
    childSessionKey: `agent:main:subagent:${runId}`,
    expectsCompletionMessage: true,
    label: `label ${runId}`,
    completion: { required: true, resultText: `result ${runId}` },
    startedAt: 1,
    endedAt: 2,
    outcome: { status: "ok" },
    ...overrides,
  });

describe("subagent completion inbox producer", () => {
  it("owes one row only on the write that makes the run terminal and owed", () => {
    const running = run("a", { execution: { status: "running", startedAt: 1 } });
    const terminal = run("a");
    expect(collectSubagentCompletionInboxRows(new Map([["a", running]]), new Map())).toEqual([]);
    const [row] = collectSubagentCompletionInboxRows(
      new Map([["a", terminal]]),
      new Map([["a", running]]),
    );
    expect(row).toMatchObject({
      kind: "subagent_completion",
      targetAgentId: "main",
      targetSessionKey: "agent:main:main",
      idempotencyKey: "subagent:a:1",
      payload: { runId: "a", status: "ok", result: "result a", label: "label a" },
    });
    // Republishing the terminal row, closing it, or a collector/killed/suppressed run owes nothing.
    expect(
      collectSubagentCompletionInboxRows(new Map([["a", terminal]]), new Map([["a", terminal]])),
    ).toEqual([]);
    for (const excluded of [
      run("b", { collect: true }),
      run("c", { suppressCompletionDelivery: true }),
      run("d", { killReconciliation: { killedAt: 2 } }),
      run("e", { expectsCompletionMessage: false }),
      run("f", { delivery: { status: "not_required" } }),
      run("g", { requesterSessionKey: "agent:main:cron:job:run:1" }),
    ]) {
      expect(
        collectSubagentCompletionInboxRows(new Map([[excluded.runId, excluded]]), new Map()),
      ).toEqual([]);
    }
  });

  it("imports owed legacy rows once, closes them, and drops their session-queue rows", async () => {
    const state = await createOpenClawTestState({ layout: "state-only" });
    try {
      const database = openOpenClawStateDatabase();
      const { db } = database;
      const rows = [
        run("owed"),
        run("waking", {
          delivery: { status: "delivered" },
          requesterSettleWake: { status: "pending", attemptCount: 0 },
        }),
        run("woken", {
          delivery: { status: "delivered", requesterDelivery: { state: "consumed", runId: "r" } },
          requesterSettleWake: { status: "pending", attemptCount: 0 },
        }),
        run("done", { delivery: { status: "delivered" } }),
        run("killed", { endedReason: "subagent-killed" }),
      ];
      runSqliteImmediateTransactionSync(db, () =>
        writeSubagentRunValuesInDatabase(database, rows.map(bindSubagentRunRecord), []),
      );
      const kysely = getNodeSqliteKysely<Pick<DB, "delivery_queue_entries">>(db);
      const queued = (id: string, runId: string) => ({
        queue_name: "session",
        id,
        status: "pending",
        entry_json: JSON.stringify({ owner: { kind: "subagent_completion", runId } }),
        enqueued_at: 1,
        updated_at: 1,
      });
      executeSqliteQuerySync(
        db,
        kysely
          .insertInto("delivery_queue_entries")
          .values([queued("q1", "owed"), queued("q2", "unrelated")]),
      );

      for (let boot = 0; boot < 2; boot += 1) {
        runSqliteImmediateTransactionSync(db, () => importLegacySubagentCompletionsInDatabase(db));
      }

      expect(
        listOpenSessionInboxRowsInDatabase(db, "agent:main:main").map((row) => [
          row.idempotencyKey,
          row.state,
        ]),
      ).toEqual([
        ["subagent:owed:1", "pending"],
        ["subagent:waking:1", "pending"],
        ["subagent:woken:1", "appended"],
      ]);
      expect(
        executeSqliteQuerySync(db, kysely.selectFrom("delivery_queue_entries").select("id")).rows,
      ).toEqual([{ id: "q2" }]);
      expect(
        runSqliteImmediateTransactionSync(db, () => importLegacySubagentCompletionsInDatabase(db)),
      ).toBe(0);
    } finally {
      await state.cleanup();
    }
  });
});
