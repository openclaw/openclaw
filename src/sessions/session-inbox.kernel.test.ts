import { describe, expect, it } from "vitest";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  insertSessionInboxRowsInDatabase,
  listOpenSessionInboxRowsInDatabase,
  markSessionInboxRowsInDatabase,
  pruneDeliveredSessionInboxRowsInDatabase,
} from "./session-inbox.kernel.js";

const row = (key: string, target = "agent:main:main") => ({
  targetAgentId: "main",
  targetSessionKey: target,
  kind: "subagent_completion" as const,
  idempotencyKey: key,
  payload: { text: key },
});

describe("session inbox storage", () => {
  it("keeps one row per idempotency key across repeated producer commits", async () => {
    const state = await createOpenClawTestState({ layout: "state-only" });
    try {
      const { db } = openOpenClawStateDatabase();
      expect(listOpenSessionInboxRowsInDatabase(db)).toEqual([]);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        runSqliteImmediateTransactionSync(db, () =>
          insertSessionInboxRowsInDatabase(
            db,
            [row("a"), row("b"), row("c", "agent:main:other")],
            1,
          ),
        );
      }
      const open = listOpenSessionInboxRowsInDatabase(db, "agent:main:main");
      expect(open.map((entry) => [entry.idempotencyKey, entry.state, entry.payload])).toEqual([
        ["a", "pending", { text: "a" }],
        ["b", "pending", { text: "b" }],
      ]);

      markSessionInboxRowsInDatabase(db, { ids: [open[0]!.id], state: "appended" }, 2);
      markSessionInboxRowsInDatabase(
        db,
        { ids: [open[1]!.id], failure: { error: "busy", nextAttemptAt: 9 } },
        2,
      );
      markSessionInboxRowsInDatabase(db, { ids: [open[0]!.id], state: "delivered" }, 3);
      expect(
        listOpenSessionInboxRowsInDatabase(db).map((entry) => [
          entry.idempotencyKey,
          entry.state,
          entry.attempts,
          entry.nextAttemptAt,
        ]),
      ).toEqual([
        ["b", "pending", 1, 9],
        ["c", "pending", 0, null],
      ]);

      // A delivered tombstone still refuses its key until retention passes.
      runSqliteImmediateTransactionSync(db, () => insertSessionInboxRowsInDatabase(db, [row("a")]));
      expect(listOpenSessionInboxRowsInDatabase(db)).toHaveLength(2);
      pruneDeliveredSessionInboxRowsInDatabase(db, 3 + 8 * 24 * 60 * 60 * 1000);
      runSqliteImmediateTransactionSync(db, () => insertSessionInboxRowsInDatabase(db, [row("a")]));
      expect(listOpenSessionInboxRowsInDatabase(db)).toHaveLength(3);
    } finally {
      await state.cleanup();
    }
  });
});
