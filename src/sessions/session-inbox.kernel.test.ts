import { describe, expect, it } from "vitest";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  insertSessionInboxRowsInDatabase,
  listOpenSessionInboxRowsInDatabase,
} from "./session-inbox.kernel.js";

const row = (key: string, target = "agent:main:main") => ({
  targetAgentId: "main",
  targetSessionKey: target,
  kind: "subagent_completion" as const,
  idempotencyKey: key,
  payload: { text: key },
});

describe("session inbox storage", () => {
  it("keeps one FIFO row per idempotency key across repeated producer commits", async () => {
    const state = await createOpenClawTestState({ layout: "state-only" });
    try {
      const { db } = openOpenClawStateDatabase();
      expect(listOpenSessionInboxRowsInDatabase(db, "agent:main:main")).toEqual([]);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        runSqliteImmediateTransactionSync(db, () =>
          insertSessionInboxRowsInDatabase(
            db,
            [row("a"), row("b"), row("c", "agent:main:other")],
            1,
          ),
        );
      }
      expect(
        listOpenSessionInboxRowsInDatabase(db, "agent:main:main").map((entry) => [
          entry.idempotencyKey,
          entry.state,
          entry.payload,
        ]),
      ).toEqual([
        ["a", "pending", { text: "a" }],
        ["b", "pending", { text: "b" }],
      ]);
      db.exec("UPDATE session_inbox SET state = 'delivered' WHERE idempotency_key = 'a'");
      runSqliteImmediateTransactionSync(db, () => insertSessionInboxRowsInDatabase(db, [row("a")]));
      expect(
        listOpenSessionInboxRowsInDatabase(db, "agent:main:main").map(
          (entry) => entry.idempotencyKey,
        ),
      ).toEqual(["b"]);
    } finally {
      await state.cleanup();
    }
  });
});
