import { randomUUID } from "node:crypto";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import { portBackupFixture } from "./port-backup.test-support.js";
import { fixtureDescriptor } from "./port-provider-fixture.test-support.js";
import { runProviderRoundtrip } from "./port-provider-roundtrip.test-support.js";
import { materializeDatabasePort } from "./port.worker.js";

const configured = getEnvironmentData("openclaw.test.workboard.connection");
const connection = typeof configured === "string" ? configured : undefined;
const tempDirs = useAutoCleanupTempDirTracker(afterAll);

describe.skipIf(!connection).each([
  { queryTimeout: 0, verificationReads: process.env.NODE_PG_FORCE_NATIVE ? 3 : 1 },
  { queryTimeout: 15_000, verificationReads: 3 },
])(
  "generic database family provider (query timeout $queryTimeout)",
  ({ queryTimeout, verificationReads }) => {
    let client: Client;
    beforeAll(async () => {
      const url = new URL(connection!);
      url.searchParams.delete("query_timeout");
      vi.stubEnv("PGQUERY_TIMEOUT", "");
      client = new Client({ connectionString: url.toString(), query_timeout: queryTimeout });
      await client.connect();
    });
    afterAll(async () => {
      await client?.end();
      vi.unstubAllEnvs();
    });

    it("clones wide PostgreSQL rows with bounded verification work and preserves refusal cleanup", async () => {
      const directory = tempDirs.make("port-wide-verification-");
      const descriptor = fixtureDescriptor();
      const fixture = portBackupFixture(client, directory, descriptor);
      const sourcePath = path.join(directory, "source.sqlite");
      {
        using source = openNodeSqliteDatabase(sourcePath);
        source.exec(descriptor.sqlite);
        for (const fragment of descriptor.fragments ?? []) {
          source.exec(fragment.sqlite);
        }
        source.exec("PRAGMA user_version = 2");
        const insert = source.prepare("INSERT INTO port_items VALUES (?, ?, 0)");
        for (let index = 0; index < 12; index++) {
          insert.run(String(index).padStart(2, "0"), String(index) + "x".repeat(512 * 1024));
        }
        const labels = source.prepare("INSERT INTO port_labels VALUES (?, ?)");
        for (let index = 0; index < 1001; index++) {
          labels.run(String(index).padStart(4, "0"), "value");
        }
      }
      try {
        const expected = await fixture.forward(sourcePath);
        const queries = vi.spyOn(client, "query");
        try {
          const copied = await fixture.clone();
          expect(copied.verification).toEqual(expected);
          expect(copied.verification.tables.port_items?.rows).toBe(12);
          expect(copied.verification.tables.port_labels?.rows).toBe(1001);
          expect(
            (
              await client.query(
                "SELECT name FROM pg_cursors WHERE starts_with(name, 'port_read_')",
              )
            ).rows,
          ).toEqual([]);
          const statements = queries.mock.calls.flatMap(([query]: readonly unknown[]) => {
            if (typeof query === "string") {
              return [query];
            }
            if (
              query &&
              typeof query === "object" &&
              "text" in query &&
              typeof query.text === "string"
            ) {
              return [query.text];
            }
            return [];
          });
          expect(statements.filter((sql) => sql.startsWith("CREATE SCHEMA"))).toHaveLength(1);
          const reads = statements.filter(
            (sql) =>
              /^(?:SELECT|WITH|DECLARE)\b/.test(sql.trimStart()) &&
              sql.includes(`FROM "${fixture.namespace}"."port_items"`),
          );
          expect(reads).toHaveLength(verificationReads);
          if (verificationReads === 1) {
            expect(reads[0]).toMatch(/^SELECT .* LIMIT 1000$/);
            const emptyReads = statements.filter(
              (sql) =>
                /^(?:SELECT|DECLARE)\b/.test(sql) &&
                sql.includes(`FROM "${fixture.namespace}"."port_notes"`),
            );
            expect(emptyReads).toHaveLength(1);
            expect(emptyReads[0]).toMatch(/^SELECT .* LIMIT 1000$/);
            const declarations = statements.filter(
              (sql) =>
                sql.startsWith("DECLARE ") &&
                sql.includes(`FROM "${fixture.namespace}"."port_labels"`),
            );
            expect(declarations).toHaveLength(1);
            const cursor = /^DECLARE ("port_read_[^"]+") NO SCROLL CURSOR FOR SELECT /.exec(
              declarations[0]!,
            )?.[1];
            expect(cursor).toBeDefined();
            expect(
              statements.filter(
                (sql) => sql.startsWith("FETCH ") && sql.endsWith(` FROM ${cursor}`),
              ),
            ).toEqual([`FETCH FORWARD 1000 FROM ${cursor}`, `FETCH FORWARD 1000 FROM ${cursor}`]);
            expect(statements.filter((sql) => sql === `CLOSE ${cursor}`)).toHaveLength(1);
          }
        } finally {
          queries.mockRestore();
        }

        const refused = `port_refused_${randomUUID().replaceAll("-", "")}`;
        await expect(
          materializeDatabasePort({
            source: fixture.postgres,
            destination: { engine: "postgres", db: client, namespace: refused },
            descriptor,
            storeId: fixture.storeId,
            assertCurrent() {},
            maxRowBytes: 1024,
          }),
        ).rejects.toThrow(/Port row in port_items needs .* increase maxRowBytes explicitly/);
        expect((await client.query("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
        expect(
          (await client.query("SELECT nspname FROM pg_namespace WHERE nspname = $1", [refused]))
            .rows,
        ).toEqual([]);
        const invalid = `port_invalid_${randomUUID().replaceAll("-", "")}`;
        await expect(
          materializeDatabasePort({
            source: fixture.postgres,
            destination: { engine: "postgres", db: client, namespace: invalid },
            descriptor: { ...descriptor, derive: { port_items: () => ({ value: "changed" }) } },
            storeId: fixture.storeId,
            assertCurrent() {},
          }),
        ).rejects.toThrow("Port derived columns differ: port_items");
        expect(
          (await client.query("SELECT nspname FROM pg_namespace WHERE nspname = $1", [invalid]))
            .rows,
        ).toEqual([]);
        expect((await fixture.inspect()).tables).toEqual(expected.tables);
        await client.query(
          `ALTER TABLE "${fixture.namespace}".port_items DISABLE TRIGGER port_item_edits`,
        );
        await expect(fixture.clone()).rejects.toThrow("PostgreSQL catalog differs");
        expect(
          (await client.query("SELECT name FROM pg_cursors WHERE starts_with(name, 'port_read_')"))
            .rows,
        ).toEqual([]);
      } finally {
        await fixture.cleanup();
      }
    }, 60_000);

    it("round-trips fragments, triggers, projections and private migration through backup/restore", async () => {
      const timings = await runProviderRoundtrip(client, tempDirs.make("port-provider-"));
      console.log("provider core timings (ms)", timings);
    }, 60_000);
  },
);
