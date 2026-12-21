import { createHash } from "node:crypto";
import { Client } from "pg";
import { expect, it, vi } from "vitest";
import { fingerprintPostgresUpdateDatabase } from "./database-backup-core.worker.js";
import {
  fingerprintPostgresGeneration,
  fingerprintPostgresUpdateContents,
} from "./postgres-generation.js";

function fingerprint(namespace: string, definition: string) {
  return fingerprintPostgresUpdateContents(
    { namespace, storeId: "same-store" },
    {
      store: "state",
      version: 41,
      catalog: [{ table: "rows", kind: "indexDefinition", value: { definition } }],
      tables: { rows: { rows: 1, sha256: "same-rows" } },
      allocations: {},
    },
  );
}

it("compares equivalent namespace-qualified catalog definitions", () => {
  expect(fingerprint("source", "CREATE INDEX ix ON source.rows USING btree (id)")).toBe(
    fingerprint("recovery", "CREATE INDEX ix ON recovery.rows USING btree (id)"),
  );
  expect(fingerprint("source", 'CREATE INDEX ix ON "source".rows USING btree (id)')).toBe(
    fingerprint("recovery", 'CREATE INDEX ix ON "recovery".rows USING btree (id)'),
  );
});

it.each([
  ["CREATE INDEX ix ON source.rows (id)", "CREATE INDEX ix ON recovery.rows (other)"],
  ["CHECK (value = 'source.rows')", "CHECK (value = 'recovery.rows')"],
  ["CHECK (value = E'source.rows')", "CHECK (value = E'recovery.rows')"],
  ["SELECT $$source.rows$$", "SELECT $$recovery.rows$$"],
  ["SELECT $body$source.rows$body$", "SELECT $body$recovery.rows$body$"],
  ["SELECT external.rows", "SELECT recovery.rows"],
  ["SELECT 'it''s source.rows'", "SELECT 'it''s recovery.rows'"],
])("preserves catalog differences: %s", (source, recovery) => {
  expect(fingerprint("source", source)).not.toBe(fingerprint("recovery", recovery));
});

it("preserves ordinary backslash string payloads with standard-conforming strings", () => {
  const source = String.raw`CHECK (a = '\' AND b = 'source.rows')`;
  const recovery = String.raw`CHECK (a = '\' AND b = 'recovery.rows')`;
  expect(fingerprint("source", source)).not.toBe(fingerprint("recovery", recovery));
});

it("normalizes identifiers following an ordinary backslash string without changing escape strings", () => {
  expect(fingerprint("source", String.raw`SELECT '\', source.rows`)).toBe(
    fingerprint("recovery", String.raw`SELECT '\', recovery.rows`),
  );
  expect(fingerprint("source", String.raw`CHECK (a = E'\\' AND b = 'source.rows')`)).not.toBe(
    fingerprint("recovery", String.raw`CHECK (a = E'\\' AND b = 'recovery.rows')`),
  );
});

it("preserves nested block-comment payloads and resumes normalization after the outer comment", () => {
  expect(fingerprint("source", "/* outer /* inner */ source.rows */ SELECT source.rows")).not.toBe(
    fingerprint("recovery", "/* outer /* inner */ recovery.rows */ SELECT recovery.rows"),
  );
  expect(fingerprint("source", "/* outer /* inner */ unchanged.rows */ SELECT source.rows")).toBe(
    fingerprint("recovery", "/* outer /* inner */ unchanged.rows */ SELECT recovery.rows"),
  );
});

it.each([
  ["SELECT $é$source.rows$é$", "SELECT $é$recovery.rows$é$"],
  ["SELECT $标签$source.rows$标签$", "SELECT $标签$recovery.rows$标签$"],
  ["SELECT ésource.rows", "SELECT érecovery.rows"],
  ["SELECT 标签source.rows", "SELECT 标签recovery.rows"],
])("preserves whole non-ASCII PostgreSQL tokens: %s", (source, recovery) => {
  expect(fingerprint("source", source)).not.toBe(fingerprint("recovery", recovery));
});

it("normalizes non-ASCII schema identifiers without touching dollar-quoted payloads", () => {
  expect(fingerprint("来源", "SELECT 来源.rows, $é$unchanged.rows$é$")).toBe(
    fingerprint("恢复", "SELECT 恢复.rows, $é$unchanged.rows$é$"),
  );
});

it.each([
  "column",
  "columnDefinition",
  "constraintDefinition",
  "indexDefinition",
  "triggerDefinition",
])("keeps literal %s catalog names unchanged for an empty table", (kind) => {
  const contents = (namespace: string) =>
    fingerprintPostgresUpdateContents(
      { namespace, storeId: "same-store" },
      {
        store: "state",
        version: 41,
        catalog: [
          {
            table: "empty",
            kind,
            value: { name: `${namespace}.payload`, definition: "true", default: null },
          },
        ],
        tables: { empty: { rows: 0, sha256: "empty" } },
        allocations: {},
      },
    );
  expect(contents("source")).not.toBe(contents("recovery"));
});

it("keeps raw table and key-column names out of SQL namespace normalization", () => {
  const contents = (namespace: string) =>
    fingerprintPostgresUpdateContents(
      { namespace, storeId: "same-store" },
      {
        store: "state",
        version: 41,
        catalog: [
          { table: `${namespace}.rows`, kind: "primaryKey", value: [`${namespace}.payload`] },
        ],
        tables: {},
        allocations: {},
      },
    );
  expect(contents("source")).not.toBe(contents("recovery"));
});

it("reads copied contents and the full image on one client in one repeatable-read transaction", async () => {
  const client = new Client();
  const anchor = { engine: "postgres" as const, namespace: "image", storeId: "store" };
  const policyDigest = "a".repeat(64);
  let epoch = 0;
  let transaction: number | undefined;
  let table: string | undefined;
  const readTransactions = new Set<number>();
  const row = (name: string, snapshot: number) => JSON.stringify({ name, snapshot });
  using query = vi.spyOn(Client.prototype, "query");
  query.mockImplementation(function (this: Client, sql: string) {
    expect(this).toBe(client);
    if (sql.startsWith("BEGIN")) {
      expect(sql).toMatch(/ISOLATION LEVEL REPEATABLE READ/iu);
      expect(transaction).toBeUndefined();
      transaction = ++epoch;
    } else if (sql === "ROLLBACK" || sql === "COMMIT") {
      transaction = undefined;
    } else {
      if (transaction === undefined) {
        throw new Error("generation read outside a transaction");
      }
      if (sql.startsWith("SELECT m.store")) {
        return {
          rows: [
            {
              store: "state",
              store_id: anchor.storeId,
              version: "1",
              owned: true,
              acl: policyDigest,
            },
          ],
        };
      }
      if (sql.startsWith("SELECT catalog::text")) {
        return { rows: [{ catalog: "[]" }] };
      }
      if (sql.includes("AS whole")) {
        return { rows: ["payload", "update_runs"].map((name) => ({ name, whole: true })) };
      }
      if (sql.startsWith("DECLARE ")) {
        table = /FROM "image"\."([^"]+)"/u.exec(sql)?.[1];
      } else if (sql.startsWith("FETCH ")) {
        if (!table) {
          throw new Error("expected a cursor for a generation table");
        }
        readTransactions.add(transaction);
        return { rows: [{ row: row(table, transaction) }] };
      } else if (sql.startsWith("CLOSE ")) {
        table = undefined;
      } else if (sql.includes("FROM pg_database")) {
        return { rows: [{ oid: "1", name: "fixture", address: null, port: null }] };
      }
    }
    return { rows: [] };
  });

  const scan = await fingerprintPostgresUpdateDatabase({ client, anchor, includeImage: true });
  expect(readTransactions, "copied-content and full-image reads must share a snapshot").toEqual(
    new Set([1]),
  );
  expect(transaction).toBeUndefined();
  const firstSnapshot = (name: string) => ({
    rows: 1,
    sha256: createHash("sha256")
      .update(row(name, 1) + "\n")
      .digest("hex"),
  });
  const copied = {
    store: "state",
    version: 1,
    catalog: [{ table: "", kind: "copyAcl", value: policyDigest }],
    tables: { payload: firstSnapshot("payload") },
    allocations: {},
  };
  expect(scan.contents).toBe(fingerprintPostgresUpdateContents(anchor, copied));
  const beforePolicySeal = { ...copied, catalog: [] };
  expect(scan.generation).not.toBe(fingerprintPostgresGeneration(anchor, beforePolicySeal));
  expect(scan.imageGeneration).not.toBe(
    fingerprintPostgresGeneration(anchor, {
      ...beforePolicySeal,
      tables: { ...beforePolicySeal.tables, update_runs: firstSnapshot("update_runs") },
    }),
  );
  expect(scan.imageGeneration).toBe(
    fingerprintPostgresGeneration(anchor, {
      ...copied,
      tables: { ...copied.tables, update_runs: firstSnapshot("update_runs") },
    }),
  );
});

it.each([
  ["source", "recovery", "source.id_seq", "recovery.id_seq"],
  ["Source", "Recovery", '"Source"."id.seq"', '"Recovery"."id.seq"'],
])(
  "review-17 compares local regclass references relative to %s",
  (sourceNamespace, recoveryNamespace, sourceReference, recoveryReference) => {
    expect(fingerprint(sourceNamespace, `nextval('${sourceReference}'::regclass)`)).toBe(
      fingerprint(recoveryNamespace, `nextval('${recoveryReference}'::regclass)`),
    );
    expect(fingerprint(sourceNamespace, `nextval('${sourceReference}'::regclass)`)).not.toBe(
      fingerprint(recoveryNamespace, `nextval('${sourceReference}'::regclass)`),
    );
    expect(fingerprint(sourceNamespace, `'${sourceReference}'::text`)).not.toBe(
      fingerprint(recoveryNamespace, `'${recoveryReference}'::text`),
    );
  },
);

it("review-17 compares unqualified sequence references using the inspected search path", () => {
  expect(fingerprint("source", "nextval('id_seq'::regclass)")).toBe(
    fingerprint("recovery", "nextval('recovery.id_seq'::regclass)"),
  );
  expect(fingerprint("source", "nextval('id_seq'::pg_catalog.regclass)")).toBe(
    fingerprint("recovery", "nextval('recovery.id_seq'::pg_catalog.regclass)"),
  );
  expect(fingerprint("source", "nextval('id_seq'::regclass)")).not.toBe(
    fingerprint("recovery", "nextval('source.id_seq'::regclass)"),
  );
});

it("review-17 preserves non-regclass strings and external references", () => {
  expect(fingerprint("source", "nextval('external.id_seq'::regclass)")).toBe(
    fingerprint("recovery", "nextval('external.id_seq'::regclass)"),
  );
  expect(fingerprint("source", "'source.id_seq'::regclass_name")).not.toBe(
    fingerprint("recovery", "'recovery.id_seq'::regclass_name"),
  );
  expect(fingerprint("source", "'source.id_seq'::text")).not.toBe(
    fingerprint("recovery", "'recovery.id_seq'::text"),
  );
});
