import { describe, expect, it, vi } from "vitest";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import * as stateWorker from "../state/openclaw-state-worker-store.js";
import type {
  WorkerOperationContext,
  WorkerWriteOperationContext,
} from "../state/worker-operation-registry.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { drainAllSessionInboxes, registerSessionInboxDeliverer } from "./session-inbox.js";
import {
  insertSessionInboxRowsInDatabase,
  listOpenSessionInboxRowsInDatabase,
} from "./session-inbox.kernel.js";
import { sessionInboxOperations } from "./session-inbox.worker.js";

describe("session inbox drainer", () => {
  it("delivers an item owed across a crash exactly once, however often recovery runs", async () => {
    const state = await createOpenClawTestState({ layout: "state-only" });
    try {
      const database = openOpenClawStateDatabase();
      const { db } = database;
      const worker = {
        open: () => database,
        write: <T>(write: (target: typeof database) => T) =>
          runSqliteImmediateTransactionSync(db, () => write(database)),
      } as unknown as WorkerOperationContext & WorkerWriteOperationContext;
      using _worker = vi
        .spyOn(stateWorker, "executeOpenClawStateWorker")
        .mockImplementation(async (_context, command) => {
          const { type, input } = command as { type: string; input: never };
          const operation = sessionInboxOperations[type as keyof typeof sessionInboxOperations];
          return operation(input, worker) as never;
        });
      const delivered: string[] = [];
      registerSessionInboxDeliverer("subagent_completion", async (rows) => {
        delivered.push(...rows.map((row) => row.idempotencyKey));
        return [{ ids: rows.map((row) => row.id), state: "delivered" }];
      });
      // The producer committed its row, then the Gateway stopped before any drain.
      runSqliteImmediateTransactionSync(db, () =>
        insertSessionInboxRowsInDatabase(db, [
          {
            targetAgentId: "main",
            targetSessionKey: "agent:main:main",
            kind: "subagent_completion",
            idempotencyKey: "subagent:run-1:1",
            payload: {},
          },
        ]),
      );
      // Two Gateway starts, and a producer retry of the same terminal commit in between.
      await drainAllSessionInboxes();
      runSqliteImmediateTransactionSync(db, () =>
        insertSessionInboxRowsInDatabase(db, [
          {
            targetAgentId: "main",
            targetSessionKey: "agent:main:main",
            kind: "subagent_completion",
            idempotencyKey: "subagent:run-1:1",
            payload: {},
          },
        ]),
      );
      await drainAllSessionInboxes();

      expect(delivered).toEqual(["subagent:run-1:1"]);
      expect(listOpenSessionInboxRowsInDatabase(db, "agent:main:main")).toEqual([]);
    } finally {
      await state.cleanup();
    }
  });
});
