import { isDeepStrictEqual } from "node:util";
import type { Client } from "pg";
import { quoteSqliteIdentifier as quote } from "./sqlite-schema-sql.js";

export const POSTGRES_UPDATE_RECOVERY_METADATA_TABLES = [
  "update_runs",
  "gateway_restart_sentinel",
  "gateway_restart_intent",
  "gateway_restart_handoff",
  "gateway_boot_lifecycle",
] as const;

export function isPostgresUpdateRecoveryMetadata(store: string, table: string): boolean {
  return (
    store === "state" && POSTGRES_UPDATE_RECOVERY_METADATA_TABLES.some((name) => name === table)
  );
}

export async function refreshPostgresUpdateRecoveryMetadata(params: {
  client: Client;
  sourceNamespace: string;
  destinationNamespace: string;
  assertCurrent: () => void;
  verifyImage: () => Promise<string>;
  expectedImage: string;
}): Promise<string | false> {
  const { client, sourceNamespace, destinationNamespace, assertCurrent } = params;
  if (sourceNamespace === destinationNamespace) {
    throw new Error("Update recovery metadata requires an independent destination namespace");
  }
  assertCurrent();
  await client.query(
    "BEGIN ISOLATION LEVEL REPEATABLE READ; SET LOCAL synchronous_commit = on; SET LOCAL statement_timeout = '1h'; SET LOCAL row_security = off",
  );
  const refuse = async (): Promise<false> => {
    await client.query("ROLLBACK");
    return false;
  };
  try {
    if ((await params.verifyImage()) !== params.expectedImage) {
      return await refuse();
    }
    for (const table of POSTGRES_UPDATE_RECOVERY_METADATA_TABLES) {
      const source = `${quote(sourceNamespace)}.${quote(table)}`;
      const destination = `${quote(destinationNamespace)}.${quote(table)}`;
      const relation = (
        await client.query<{
          source: string | null;
          destination: string | null;
          source_kind: string | null;
          destination_kind: string | null;
        }>(
          `SELECT s.oid::text AS source, d.oid::text AS destination,
           s.relkind AS source_kind, d.relkind AS destination_kind
         FROM (SELECT to_regclass($1) AS s, to_regclass($2) AS d) r
         LEFT JOIN pg_class s ON s.oid=r.s LEFT JOIN pg_class d ON d.oid=r.d`,
          [source, destination],
        )
      ).rows[0];
      if (!relation) {
        throw new Error("Update recovery metadata relations could not be inspected");
      }
      if (!relation.source && !relation.destination) {
        continue;
      }
      if (
        !relation.source ||
        !relation.destination ||
        relation.source_kind !== "r" ||
        relation.destination_kind !== "r"
      ) {
        return await refuse();
      }
      const ids = [relation.source, relation.destination];
      const unsupported = (
        await client.query<{ unsafe: boolean }>(
          `SELECT
         EXISTS (SELECT 1 FROM pg_constraint WHERE contype='f'
           AND (conrelid=ANY($1::oid[]) OR confrelid=ANY($1::oid[]))) OR
         EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid=ANY($1::oid[]) AND NOT tgisinternal) OR
         EXISTS (SELECT 1 FROM pg_rewrite WHERE ev_class=ANY($1::oid[])) OR
         EXISTS (SELECT 1 FROM pg_inherits WHERE inhrelid=ANY($1::oid[]) OR inhparent=ANY($1::oid[])) OR
         EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=ANY($1::oid[])
           AND attnum>0 AND NOT attisdropped AND (attgenerated<>'' OR attidentity<>'')) AS unsafe`,
          [ids],
        )
      ).rows[0]?.unsafe;
      if (unsupported !== false) {
        return await refuse();
      }
      const attributes = await client.query<{
        relation: string;
        name: string;
        data_type: string;
        modifier: number;
        collation: string;
        not_null: boolean;
      }>(
        `SELECT attrelid::text AS relation, attname AS name, atttypid::text AS data_type,
           atttypmod AS modifier, attcollation::text AS collation, attnotnull AS not_null
         FROM pg_attribute WHERE attrelid=ANY($1::oid[]) AND attnum>0 AND NOT attisdropped
         ORDER BY attname COLLATE "C"`,
        [ids],
      );
      const columnsFor = (id: string) =>
        attributes.rows
          .filter((column) => column.relation === id)
          .map(({ relation: _relation, ...column }) => column);
      const sourceColumns = columnsFor(relation.source);
      if (
        sourceColumns.length === 0 ||
        !isDeepStrictEqual(sourceColumns, columnsFor(relation.destination))
      ) {
        return await refuse();
      }
      const columns = sourceColumns.map(({ name }) => quote(name)).join(",");
      const equal = async () =>
        (
          await client.query<{ equal: boolean }>(
            `SELECT NOT EXISTS (
           (SELECT ${columns} FROM ${source} EXCEPT ALL SELECT ${columns} FROM ${destination})
           UNION ALL
           (SELECT ${columns} FROM ${destination} EXCEPT ALL SELECT ${columns} FROM ${source})
         ) AS equal`,
          )
        ).rows[0]?.equal === true;
      if (await equal()) {
        continue;
      }
      assertCurrent();
      await client.query(`DELETE FROM ${destination}`);
      await client.query(
        `INSERT INTO ${destination} (${columns}) SELECT ${columns} FROM ${source}`,
      );
      if (!(await equal())) {
        throw new Error(`Update recovery metadata verification failed: ${table}`);
      }
    }
    const image = await params.verifyImage();
    assertCurrent();
    await client.query("COMMIT");
    return image;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}
