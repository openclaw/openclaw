import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { runWithSqliteWorkerStateContext } from "../../infra/sqlite-worker-state-context.js";
import { resolveStateDir } from "../paths.js";
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { withActor } from "./session-actor-worker.test-support.js";
import { bindSqliteWorkerBackend } from "./session-lifecycle-projection.worker.js";
import { SessionEntryLifecycleUpsertConflictError } from "./session-mutation-conflict-error.js";

it("prepares current lifecycle facts and removal snapshots across competing writes and restart", async () => {
  await withActor(async (f) => {
    const sessionKey = f.target.sessionKey;
    const original = f.read().entry!;
    const backend = runWithSqliteWorkerStateContext(
      { environment: { ...process.env, OPENCLAW_STATE_DIR: resolveStateDir() } },
      () =>
        bindSqliteWorkerBackend(
          { agentId: "main" },
          {
            database: f.database.db,
            databasePath: f.database.path,
          },
        ),
    );
    const input = {
      removals: [],
      upserts: [{ sessionKey, relatedSessionKeys: [] }],
      archiveDirectory: "/synthetic/archives",
    };
    const expectPrepared = (entry: Partial<typeof original>) =>
      expect(backend.execute({ type: "prepare", input })).toMatchObject({
        store: { [sessionKey]: entry },
        archiveRecovery: { pending: false },
      });
    try {
      expectPrepared(original);

      const winner = {
        ...original,
        sessionId: "current",
        updatedAt: 2,
        label: "concurrent winner",
      };
      writeSessionEntry(f.database, sessionKey, winner);
      expectPrepared(winner);
      expect(
        backend.execute({
          type: "prepare",
          input: { ...input, removals: [{ sessionKey, expectedSessionId: winner.sessionId }] },
        }),
      ).toMatchObject({
        selected: {
          projectedRemovals: [{ sessionKey, expectedEntry: { sessionId: winner.sessionId } }],
        },
      });
      f.restartActor();
      expectPrepared(winner);
      backend.assertSettled?.();
    } finally {
      await backend.close();
    }
  });
});

it.each(["retained", "fresh"] as const)(
  "preserves newer session metadata when a %s lifecycle plan meets a stale actor",
  (plan) =>
    withActor((f) => {
      const { sessionKey } = f.target;
      const original = f.read().entry!;
      // Reproduce a missed write receipt while the worker retains its original entry.
      using writer = new DatabaseSync(f.database.path);
      writer
        .prepare(
          "UPDATE session_nodes SET entry_json = json_set(entry_json, '$.lastHeartbeatSentAt', 42) WHERE session_key = ?",
        )
        .run(sessionKey);
      const commit = (expectedEntry: typeof original) =>
        f.commitLifecycle({
          agentId: "main",
          projected: {
            deletePlans: [],
            removals: [],
            upsertedEntries: [
              { sessionKey, expectedEntry, entry: { ...expectedEntry, label: "reply" } },
            ],
          },
          removalPlans: [],
          materializationFailed: false,
          maintenance: null,
        });
      const latest = f.nativeEntry()!;
      expect(latest.lastHeartbeatSentAt).toBe(42);
      if (plan === "retained") {
        expect(() => commit(original)).toThrow(SessionEntryLifecycleUpsertConflictError);
        expect(f.nativeEntry()).toEqual(latest);
      }
      commit(plan === "fresh" ? latest : f.read().entry!);
      const expected = { sessionId: original.sessionId, lastHeartbeatSentAt: 42, label: "reply" };
      expect(f.nativeEntry()).toMatchObject(expected);
      expect(f.read().entry).toMatchObject(expected);
    }),
);
