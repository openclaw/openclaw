import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { withEngineStoreAdmission } from "../database-engine/admission-scope.js";
import { PostgresSyncConnection } from "./connection.js";
import { usePostgresTestHarness } from "./postgres.test-support.js";

const { connection, prefix: schema } = usePostgresTestHarness("transaction");

describe.skipIf(!connection)("PostgreSQL keyed transactions", () => {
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
