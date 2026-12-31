import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { withEngineStoreAdmission } from "../database-engine/admission-scope.js";
import { PostgresSyncConnection } from "./connection.js";
import { usePostgresTestHarness } from "./postgres.test-support.js";
import { observeStatementEvents } from "./sql.test-support.js";

const { connection, prefix: schema } = usePostgresTestHarness("transaction");

describe.skipIf(!connection)("PostgreSQL keyed transactions", () => {
  it("acquires the store and distinct chat locks in one round trip", () => {
    const anchor = new DatabaseSync(":memory:");
    const db = withEngineStoreAdmission(
      () => new PostgresSyncConnection(connection!, schema, anchor, schema),
    );
    try {
      withEngineStoreAdmission(() => {
        using observation = observeStatementEvents();
        db.runTransaction(
          () => {
            expect(observation.events).toHaveLength(1);
            expect(
              db
                .prepare(
                  "SELECT mode, objsubid FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory' AND granted ORDER BY objsubid",
                )
                .all(),
            ).toEqual([
              { mode: "ShareLock", objsubid: 1 },
              { mode: "ExclusiveLock", objsubid: 2 },
              { mode: "ExclusiveLock", objsubid: 2 },
            ]);
          },
          { postgresSessionKey: ["b", " A ", "a"] },
        );
      });
    } finally {
      db.close();
      anchor.close();
    }
  });

  it.each([
    { keys: ["a"], error: undefined },
    { keys: [], error: "Nested PostgreSQL write requires the exclusive store lock" },
    { keys: ["b"], error: "Nested PostgreSQL write exceeds the reserved session keys" },
  ])("checks nested keys $keys against the reserved chats", ({ keys, error }) => {
    const anchor = new DatabaseSync(":memory:");
    const run = withEngineStoreAdmission;
    const db = run(() => new PostgresSyncConnection(connection!, schema, anchor, schema));
    const write = () =>
      run(() =>
        db.runTransaction(() => db.runTransaction(() => 1, { postgresSessionKey: keys }), {
          postgresSessionKey: ["a"],
        }),
      );
    try {
      if (error) {
        expect(write).toThrow(error);
      } else {
        expect(write()).toBe(1);
      }
      expect(db.isTransaction).toBe(false);
    } finally {
      run(() => db.close());
      anchor.close();
    }
  });
});
