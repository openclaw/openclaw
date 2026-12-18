import { expect, it } from "vitest";
import { fingerprintPostgresUpdateContents } from "./postgres-generation.js";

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
