import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import type { Client, QueryConfig } from "pg";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  bindDatabasePostgresOwnerLock,
  getDatabaseEngineInput,
} from "./database-engine/context.js";
import type { DatabaseEngineInput, PostgresOwnerLock } from "./database-engine/types.js";
import { GatewayStateOwnerContentionError } from "./gateway-state-owner-errors.js";
import { createNamedPostgresClient } from "./postgres-application-name.js";

export type GatewayPostgresOwner = {
  release(this: void): Promise<void>;
};

const HEARTBEAT_MS = 10_000;
const TIMEOUT_MS = 10_000;
const APPLICATION = "openclaw-gateway-owner";
type OwnerQuery = QueryConfig<string[]> & { query_timeout: number };
const log = createSubsystemLogger("gateway");
let reportedHolder: string | undefined;

function ownerLockKey(schemaPrefix: string): string {
  return createHash("sha256")
    .update(`openclaw.gateway-owner:${schemaPrefix}`)
    .digest()
    .readBigInt64BE()
    .toString();
}

async function readHolder(client: Client, key: string, timeoutMs: number) {
  const query: OwnerQuery = {
    text: `SELECT a.pid, a.application_name FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
     WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1
       AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
       AND ((l.classid::bigint << 32) | l.objid::bigint) = $1::bigint`,
    values: [key],
    query_timeout: timeoutMs,
  };
  const { rows } = await client.query<{ pid: number; application_name: string }>(query);
  const holder = rows[0];
  const match = holder?.application_name?.match(new RegExp(`^${APPLICATION}:(\\d+):(.*)$`));
  return holder
    ? {
        pid: match ? Number(match[1]) : undefined,
        detail: match
          ? `Gateway pid ${match[1]} on host ${match[2]} holds it (PostgreSQL backend ${holder.pid}).`
          : `PostgreSQL backend ${holder.pid} holds it.`,
      }
    : undefined;
}

async function acquireGatewayPostgresOwner(
  input: Exclude<DatabaseEngineInput, undefined>,
  onLost: (error: Error) => void,
  timing: { heartbeatMs: number; timeoutMs: number },
): Promise<GatewayPostgresOwner> {
  const key = ownerLockKey(input.schemaPrefix);
  const { Client } = await import("pg");
  const { client } = createNamedPostgresClient(Client, {
    connectionString: input.connection,
    application_name: `${APPLICATION}:${process.pid}:${hostname()}`,
    connectionTimeoutMillis: timing.timeoutMs,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  });
  let unbindOwnerLock: (() => void) | undefined;
  const endSession = () => {
    unbindOwnerLock?.();
    unbindOwnerLock = undefined;
    return Promise.race([
      client.end().catch(() => undefined),
      sleep(timing.timeoutMs, undefined, { ref: false }),
    ]);
  };
  let held = false;
  let lost = false;
  let lossError: Error | undefined;
  const lose = (error: Error) => {
    if (lost) {
      return;
    }
    lost = true;
    lossError = error;
    void endSession();
    if (held) {
      held = false;
      onLost(
        new Error(
          `PostgreSQL Gateway ownership was lost (${error.message}); state work is refused and the Gateway stops. Check the PostgreSQL connection, then restart the Gateway.`,
          { cause: error },
        ),
      );
    }
  };
  client.on("error", lose);
  client.on("end", () => lose(new Error("the ownership session ended")));
  try {
    await client.connect();
    const acquire = "SELECT pg_catalog.pg_try_advisory_lock($1::bigint) AS acquired";
    const query: OwnerQuery = {
      text: input.reader
        ? `${acquire}, pg_catalog.current_database() AS database, pid,
             (extract(epoch FROM backend_start) * 1000000)::bigint::text AS "backendStartMicros"
           FROM pg_catalog.pg_stat_get_activity(pg_catalog.pg_backend_pid())`
        : "SELECT pg_try_advisory_lock($1::bigint) AS acquired",
      values: [key],
      query_timeout: timing.timeoutMs,
    };
    const { rows } = await client.query<{ acquired: boolean } & Omit<PostgresOwnerLock, "key">>(
      query,
    );
    const row = rows[0];
    if (!row?.acquired) {
      const holder = await readHolder(client, key, timing.timeoutMs);
      throw new GatewayStateOwnerContentionError(
        `PostgreSQL schema prefix ${input.schemaPrefix}`,
        undefined,
        holder?.detail,
        holder?.pid === undefined ? undefined : { pid: holder.pid },
      );
    }
    if (lossError) {
      throw lossError;
    }
    if (input.reader) {
      unbindOwnerLock = bindDatabasePostgresOwnerLock(input, {
        key,
        database: row.database,
        pid: row.pid,
        backendStartMicros: row.backendStartMicros,
      });
    }
    held = true;
  } catch (error) {
    lost = true;
    await endSession();
    throw error;
  }
  const heartbeat = setInterval(() => {
    if (lost) {
      clearInterval(heartbeat);
      return;
    }
    const query: OwnerQuery = { text: "SELECT 1", query_timeout: timing.timeoutMs };
    client.query(query).catch((error: unknown) =>
      lose(
        new Error(`heartbeat failed: ${error instanceof Error ? error.message : String(error)}`, {
          cause: error,
        }),
      ),
    );
  }, timing.heartbeatMs);
  heartbeat.unref();
  return {
    async release() {
      held = false;
      clearInterval(heartbeat);
      lost = true;
      await endSession();
    },
  };
}

export async function acquireConfiguredGatewayPostgresOwner(params: {
  onContention: (target: string) => void;
  onLost: (error: Error) => void;
  heartbeatMs?: number;
  timeoutMs?: number;
}): Promise<GatewayPostgresOwner | undefined> {
  const input = getDatabaseEngineInput("state");
  if (input?.ownership !== "installation") {
    return undefined;
  }
  try {
    const owner = await acquireGatewayPostgresOwner(input, params.onLost, {
      heartbeatMs: params.heartbeatMs ?? HEARTBEAT_MS,
      timeoutMs: params.timeoutMs ?? TIMEOUT_MS,
    });
    reportedHolder = undefined;
    return owner;
  } catch (error) {
    if (error instanceof GatewayStateOwnerContentionError) {
      params.onContention(error.databasePath);
      const holder = `${error.databasePath}:${error.holderDetail}`;
      if (error.holderDetail && holder !== reportedHolder) {
        reportedHolder = holder;
        log.warn(`Gateway state ownership is held in ${error.databasePath}: ${error.holderDetail}`);
      }
    }
    throw error;
  }
}
