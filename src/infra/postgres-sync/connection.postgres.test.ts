import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { withEngineStoreAdmission } from "../database-engine/admission-scope.js";
import { readSqliteDatabaseScopedWriteToken } from "../sqlite-database-admission.js";
import { PostgresSyncConnection } from "./connection.js";
import { usePostgresTestHarness } from "./postgres.test-support.js";

const harness = usePostgresTestHarness("endpoints");

describe.skipIf(!harness.connection)("PostgreSQL endpoint roles", () => {
  const connection = () => new URL(harness.connection!);
  const run = withEngineStoreAdmission;
  const pid = (db: PostgresSyncConnection) =>
    db.prepare("SELECT pg_backend_pid() AS pid").get()?.pid;
  const open = (
    url: URL,
    anchor: DatabaseSync,
    options: NonNullable<ConstructorParameters<typeof PostgresSyncConnection>[4]>,
  ) => new PostgresSyncConnection(url.href, harness.prefix, anchor, harness.prefix, options);

  it("rejects an effectively read-only writer before returning the handle", () => {
    const endpoint = connection();
    endpoint.searchParams.set("options", "-c default_transaction_read_only=on");
    using anchor = new DatabaseSync(":memory:");
    run(() => {
      expect(() => open(endpoint, anchor, { requireWritable: true }).close()).toThrow(
        expect.objectContaining({
          code: "25006",
          message:
            "PostgreSQL writer endpoint is read-only (25006). Check the failover state of database.postgres.connection.",
        }),
      );
    });
  });

  it("does not replay an interrupted writer transaction and uses a fresh backend for the next write", async () => {
    const schema = harness.prefix;
    await harness.client.query(
      `CREATE SCHEMA "${schema}"; CREATE TABLE "${schema}".events (id int)`,
    );
    using anchor = new DatabaseSync(":memory:");
    run(() => {
      const db = open(connection(), anchor, { requireWritable: true, reuse: true });
      try {
        const before = pid(db);
        expect(() =>
          db.runTransaction(() => {
            db.exec("INSERT INTO events VALUES (1)");
            db.exec("SET TRANSACTION READ ONLY");
            db.exec("INSERT INTO events VALUES (3)");
          }),
        ).toThrow(expect.objectContaining({ code: "25006" }));
        expect(db.isTransaction).toBe(false);
        expect(pid(db)).not.toBe(before);
        db.exec("INSERT INTO events VALUES (2)");
        expect(db.prepare("SELECT id FROM events").all()).toEqual([{ id: 2 }]);
      } finally {
        db.close();
      }
    });
  });

  it("rechecks a previously writable session before handing it to a new writer", () => {
    const endpoint = connection();
    endpoint.searchParams.set("application_name", harness.prefix);
    using anchor = new DatabaseSync(":memory:");
    run(() => {
      const writer = open(endpoint, anchor, { requireWritable: true, reuse: true });
      const before = pid(writer);
      writer.close();
      const healthy = open(endpoint, anchor, { requireWritable: true, reuse: true });
      expect(pid(healthy)).toBe(before);
      healthy.exec("SET default_transaction_read_only = on");
      healthy.close();
      const next = open(endpoint, anchor, { requireWritable: true, reuse: true });
      try {
        expect(next.prepare("SHOW transaction_read_only").get()).toEqual({
          transaction_read_only: "off",
        });
        expect(pid(next)).not.toBe(before);
      } finally {
        next.close();
      }
    });
  });

  it("labels and bounds a read-only session while the writer stays usable", async () => {
    const endpoint = connection();
    endpoint.searchParams.set("application_name", "custom-startup");
    using anchor = new DatabaseSync(":memory:");
    let readerPid: unknown;
    run(() => {
      const writer = open(endpoint, anchor, {});
      try {
        const writerPid = pid(writer);
        const reader = open(endpoint, anchor, { readOnly: true, readerTimeoutMs: 300 });
        try {
          readerPid = pid(reader);
          expect(reader.prepare("SHOW transaction_read_only").get()).toEqual({
            transaction_read_only: "on",
          });
          expect(reader.prepare("SHOW application_name").get()?.application_name).toMatch(
            /custom-startup.*:reader:/,
          );
          const before = readSqliteDatabaseScopedWriteToken(anchor, "events");
          expect(() => reader.prepare("SELECT pg_sleep(5)").get()).toThrow();
          expect(readSqliteDatabaseScopedWriteToken(anchor, "events")).toBe(before);
          expect(pid(writer)).toBe(writerPid);
        } finally {
          reader.close();
        }
      } finally {
        writer.close();
      }
    });
    await expect
      .poll(
        async () =>
          (await harness.client.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [readerPid]))
            .rowCount,
      )
      .toBe(0);
  });
});
