import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import * as workerAdmission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import type { DB as OpenClawStateKyselyDatabase } from "../../state/openclaw-state-db.generated.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../../state/openclaw-state-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import {
  createTestIngressQueue,
  seedPendingBacklog,
  withTempState,
} from "./ingress-drain.test-helpers.js";
import { pruneChannelIngressInDatabase } from "./ingress-queue-prune.kernel.js";
import { createChannelIngressQueue } from "./ingress-queue.js";

type ChannelIngressTestDatabase = Pick<OpenClawStateKyselyDatabase, "channel_ingress_events">;

describe("channel ingress pruning", () => {
  it("checks retention at the limit while another SQLite connection holds the writer", async () => {
    await withTempState(async (stateDir) => {
      const queue = createTestIngressQueue(stateDir);
      await queue.enqueue("done", { text: "done" });
      await queue.complete("done", { completedAt: 10 });
      await queue.enqueue("failed", { text: "failed" });
      await queue.fail("failed", { reason: "handler-error", failedAt: 10 });
      const options = {
        completedTtlMs: 10,
        completedMaxEntries: 1,
        failedTtlMs: 10,
        failedMaxEntries: 1,
        now: 20,
      };
      const database = openOpenClawStateDatabase({ env: { OPENCLAW_STATE_DIR: stateDir } });
      using writer = new DatabaseSync(database.path);
      writer.exec("BEGIN IMMEDIATE");
      try {
        expect(await queue.prune(options)).toBe(0);
      } finally {
        writer.exec("ROLLBACK");
      }
      expect(await queue.prune({ ...options, now: 21 })).toBe(2);
    });
  });

  it("checks the queue owner again before returning a no-op", async () => {
    await withTempState(async (stateDir) => {
      let current = true;
      const queue = createChannelIngressQueue(
        { stateDir, channelId: "test", accountId: "a" },
        () => {
          if (!current) {
            throw new Error("retired queue");
          }
        },
      );
      await queue.enqueue("keep", { text: "pending" });
      const phases: string[] = [];
      const admission = probe.admission(workerAdmission, (request, grant, admit) => {
        phases.push(request.stage);
        if (request.stage === "commit") {
          current = false;
        }
        admit(request, grant);
      });
      try {
        await expect(queue.prune({ pendingMaxEntries: 1 })).rejects.toThrow("retired queue");
        expect(phases).toEqual(["transaction", "commit"]);
      } finally {
        admission.mockRestore();
      }
    });
  });

  it("prunes another page after a full batch of removals", async () => {
    await withTempState(async (stateDir) => {
      seedPendingBacklog(stateDir, 502);
      const queue = createTestIngressQueue(stateDir);
      expect(await queue.prune({ pendingMaxEntries: 1 })).toBe(501);
      expect((await queue.listPending()).map((row) => row.id)).toEqual(["evt-501"]);
    });
  });

  it("bounds policy drops separately so floods preserve real dead letters", async () => {
    await withTempState(async (stateDir) => {
      const queue = createTestIngressQueue(stateDir);
      for (const [index, reason] of ["handler-error", "queue-cap-old", "queue-cap-new"].entries()) {
        await queue.enqueue(String(index), { text: "terminal" }, { receivedAt: index });
        await queue.fail(String(index), { reason, failedAt: index });
      }
      expect(await queue.prune({ failedMaxEntries: 1 })).toBe(1);
      expect(await queue.listFailed?.()).toMatchObject([
        { reason: "handler-error" },
        { reason: "queue-cap-new" },
      ]);
    });
  });

  it("preserves protected IDs and their retention slots", async () => {
    await withTempState(async (stateDir) => {
      const queue = createTestIngressQueue(stateDir, { now: () => 10 });

      for (const id of ["z", "y", "m", "a"]) {
        await queue.enqueue(id, { text: id });
      }

      expect(await queue.prune({ pendingMaxEntries: 2, protectIds: ["z", " a ", "", "   "] })).toBe(
        1,
      );
      expect(
        (await queue.listPending({ limit: "all", orderBy: "id" })).map((row) => row.id),
      ).toEqual(["a", "y", "z"]);
    });
  });

  it("prunes pending overflow past a protected page without materializing rows", async () => {
    await withTempState(async (stateDir) => {
      const env = { OPENCLAW_STATE_DIR: stateDir };
      const db = requireNativeSqliteDatabase(openOpenClawStateDatabase({ env }).db);
      const queueName = JSON.stringify(["test", "a"]);
      executeSqliteQuerySync(
        db,
        getNodeSqliteKysely<ChannelIngressTestDatabase>(db)
          .insertInto("channel_ingress_events")
          .values(
            Array.from({ length: 520 }, (_, index) => ({
              queue_name: queueName,
              event_id: String(index).padStart(4, "0"),
              channel_id: "test",
              account_id: "a",
              status: "pending",
              payload_json: JSON.stringify({ text: String(index) }),
              received_at: index,
              updated_at: index,
            })),
          ),
      );
      const protectedIds = Array.from({ length: 500 }, (_, index) =>
        String(index + 18).padStart(4, "0"),
      );
      const queries = trackSqliteStatementExecutions(db, ["prune"], (sql) =>
        sql.includes('"channel_ingress_events"') ? "prune" : null,
      );
      try {
        const options = { pendingMaxEntries: 2, protectIds: protectedIds };
        const prune = () =>
          runOpenClawStateWriteTransaction(
            (tx) => pruneChannelIngressInDatabase(tx.db, { queueName, options, now: 600 }),
            { env },
          );
        expect(prune()).toBe(18);
        expect(queries.rowCounts.prune).toBe(0);
        expect(queries.counts.prune).toBe(1);
        expect(prune()).toBe(0);
        expect(queries.rowCounts.prune).toBe(0);
        expect(queries.counts.prune).toBe(2);
      } finally {
        queries.restore();
      }
      expect(
        executeSqliteQuerySync(
          db,
          getNodeSqliteKysely<ChannelIngressTestDatabase>(db)
            .selectFrom("channel_ingress_events")
            .select("event_id")
            .orderBy("event_id", "asc"),
        ).rows.map((row) => row.event_id),
      ).toEqual([...protectedIds, "0518", "0519"]);
    });
  });
});
