import { isDeepStrictEqual } from "node:util";
import type { Client } from "pg";
import { quoteSqliteIdentifier as quote } from "./sqlite-schema-sql.js";
import { matchesBoundAgentClaim } from "./update-postgres-agent-claim-release.js";
import {
  matchesRecoveryGatewayLease,
  isForwardGatewayLeaseRenewal,
  observeGatewayLeaseRenewal,
  type PostgresRecoveryReconciliation,
} from "./update-postgres-gateway-release.js";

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
  verifyImage: (phase: "before" | "after") => Promise<string>;
  expectedImage: string;
  reconcile?: PostgresRecoveryReconciliation & {
    readSourceGeneration: () => Promise<string>;
  };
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
    if ((await params.verifyImage("before")) !== params.expectedImage) {
      return await refuse();
    }
    const reconcile = params.reconcile;
    const liveGeneration = await reconcile?.readSourceGeneration();
    const renewal = reconcile?.onlineRenewal;
    if (
      renewal &&
      (liveGeneration !== reconcile.sourceGeneration ||
        !isForwardGatewayLeaseRenewal(renewal.before, renewal.after))
    ) {
      return await refuse();
    }
    const released =
      reconcile && liveGeneration !== reconcile.sourceGeneration ? reconcile.release : undefined;
    const agents =
      released?.agentRelease && liveGeneration === released.agentRelease.generation
        ? released.agentRelease
        : undefined;
    if (released && liveGeneration !== released.afterReleaseGeneration && !agents) {
      return await refuse();
    }
    for (const table of renewal
      ? ["state_leases"]
      : [
          ...(released ? ["state_leases"] : []),
          ...(agents ? ["agent_database_leases"] : []),
          ...POSTGRES_UPDATE_RECOVERY_METADATA_TABLES,
        ]) {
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
      if (
        !relation.source &&
        !relation.destination &&
        table !== "state_leases" &&
        table !== "agent_database_leases"
      ) {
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
      if (renewal && reconcile) {
        const key = "scope = 'gateway-owner' AND lease_key = 'global'";
        const tuple = async (tableName: string) => {
          const result = await client.query<{ tuple: string }>(
            `SELECT row_to_json(t)::text AS tuple FROM ${tableName} t WHERE ${key} LIMIT 2`,
          );
          return result.rows.length === 1 ? result.rows[0]?.tuple : undefined;
        };
        const prior = await tuple(destination),
          next = await tuple(source);
        if (!prior || !next) {
          return await refuse();
        }
        const oldRow: unknown = JSON.parse(prior),
          newRow: unknown = JSON.parse(next);
        if (
          !matchesRecoveryGatewayLease(oldRow, reconcile.release.owner, "live") ||
          !matchesRecoveryGatewayLease(newRow, reconcile.release.owner, "live") ||
          !isDeepStrictEqual(observeGatewayLeaseRenewal(oldRow), renewal.before) ||
          !isDeepStrictEqual(observeGatewayLeaseRenewal(newRow), renewal.after)
        ) {
          return await refuse();
        }
        assertCurrent();
        const updated = await client.query(
          `UPDATE ${destination} AS d SET heartbeat_at=s.heartbeat_at, updated_at=s.updated_at, expires_at=s.expires_at FROM ${source} AS s WHERE d.scope='gateway-owner' AND d.lease_key='global' AND s.scope=d.scope AND s.lease_key=d.lease_key AND row_to_json(d)::text=$1 AND row_to_json(s)::text=$2`,
          [prior, next],
        );
        if (updated.rowCount !== 1 || !(await equal())) {
          return await refuse();
        }
        continue;
      }
      if (table === "state_leases" && released) {
        const key = "scope = 'gateway-owner' AND lease_key = 'global'";
        const active = await client.query(`SELECT 1 FROM ${source} WHERE ${key} LIMIT 1`);
        const captured = await client.query<{ row: unknown }>(
          `SELECT row_to_json(t) AS row FROM ${destination} t WHERE ${key} LIMIT 2`,
        );
        if (
          active.rows.length ||
          captured.rows.length !== 1 ||
          !matchesRecoveryGatewayLease(captured.rows[0]?.row, released.owner, "dead")
        ) {
          return await refuse();
        }
        assertCurrent();
        const removed = await client.query(
          `DELETE FROM ${destination} WHERE ${key} AND owner = $1 RETURNING owner`,
          [released.owner.ownerId],
        );
        if (removed.rowCount !== 1 || !(await equal())) {
          return await refuse();
        }
        continue;
      }
      if (table === "agent_database_leases" && agents && released) {
        for (const claim of agents.claims) {
          const active = await client.query(`SELECT 1 FROM ${source} WHERE lease_id=$1 LIMIT 1`, [
            claim.leaseId,
          ]);
          const captured = await client.query<{ row: string }>(
            `SELECT row_to_json(t)::text AS row FROM ${destination} t WHERE lease_id=$1 AND owner_pid=$2 AND owner_start_time=$3 LIMIT 2`,
            [claim.leaseId, released.owner.pid, released.owner.startTime],
          );
          const row = captured.rows[0]?.row;
          if (
            active.rows.length ||
            captured.rows.length !== 1 ||
            !row ||
            !(await matchesBoundAgentClaim(client, sourceNamespace, released.owner, row, claim))
          ) {
            return await refuse();
          }
          assertCurrent();
          const removed = await client.query(
            `DELETE FROM ${destination} t WHERE lease_id=$1 AND row_to_json(t)::text=$2`,
            [claim.leaseId, row],
          );
          if (removed.rowCount !== 1) {
            return await refuse();
          }
        }
        if (!(await equal())) {
          return await refuse();
        }
        continue;
      }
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
    const image = await params.verifyImage("after");
    assertCurrent();
    await client.query("COMMIT");
    return image;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}
