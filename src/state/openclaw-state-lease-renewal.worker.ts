import type { ExpressionBuilder } from "kysely";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import { runWithSqliteBusyTimeout } from "../infra/sqlite-busy-timeout.js";
import { withSqliteDatabaseWriteScope } from "../infra/sqlite-database-admission.js";
import { runSqliteSingleStatementSync } from "../infra/sqlite-transaction.js";
import type { DB } from "./openclaw-state-db.generated.js";
import { LEASE_CONTENTION_RETRY_MS } from "./openclaw-state-lease-heartbeat-shared.js";
import { stateLeaseWriteScope } from "./openclaw-state-lease-store.js";
import type { OpenClawStateLeaseIdentity } from "./openclaw-state-lease.types.js";

export type StateLeaseRenewalOutcome =
  | { expiresAt: number | undefined }
  | { error: unknown; retryAt: number };
export type StateLeaseRenewal = {
  identity: OpenClawStateLeaseIdentity;
  leaseMs: number;
  intervalMs: number;
  isActive(): boolean;
  execute<T>(operation: () => T): T;
  complete(outcome: StateLeaseRenewalOutcome): void;
};

function identityKey(identity: OpenClawStateLeaseIdentity): string {
  return JSON.stringify([identity.scope, identity.key, identity.owner]);
}

export function createStateLeaseRenewalScheduler(getDatabase: () => EngineConnection) {
  const pending = new Map<StateLeaseRenewal, { deadline: number; retry: boolean }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;

  const arm = () => {
    if (running) {
      return;
    }
    clearTimeout(timer);
    timer = undefined;
    if (pending.size > 0) {
      let next = Infinity;
      for (const { deadline } of pending.values()) {
        next = Math.min(next, deadline);
      }
      timer = setTimeout(run, Math.max(1, next - Date.now()));
      timer.unref();
    }
  };

  function run() {
    timer = undefined;
    const now = Date.now();
    const due: StateLeaseRenewal[] = [];
    for (const [entry, { deadline }] of pending) {
      if (deadline <= now) {
        pending.delete(entry);
        if (entry.isActive()) {
          due.push(entry);
        }
      }
    }
    const first = due[0];
    if (!first) {
      arm();
      return;
    }
    running = true;
    try {
      const expiries = first.execute(() => {
        const db = getDatabase();
        const query = getNodeSqliteKysely<Pick<DB, "state_leases">>(db);
        const matchingOwners = (eb: ExpressionBuilder<Pick<DB, "state_leases">, "state_leases">) =>
          eb.or(
            due.map((entry) =>
              eb.and([
                eb("scope", "=", entry.identity.scope),
                eb("lease_key", "=", entry.identity.key),
                eb("owner", "=", entry.identity.owner),
              ]),
            ),
          );
        const update = () => {
          const renewedAt = Date.now();
          return executeSqliteQuerySync(
            db,
            query
              .updateTable("state_leases")
              .set((eb) => {
                const predicate = (entry: StateLeaseRenewal) =>
                  eb.and([
                    eb("scope", "=", entry.identity.scope),
                    eb("lease_key", "=", entry.identity.key),
                    eb("owner", "=", entry.identity.owner),
                  ]);
                let expiry = eb
                  .case()
                  .when(predicate(first))
                  .then(eb.val(renewedAt + first.leaseMs));
                for (const entry of due.slice(1)) {
                  expiry = expiry.when(predicate(entry)).then(eb.val(renewedAt + entry.leaseMs));
                }
                return {
                  expires_at: expiry.else(eb.ref("expires_at")).end(),
                  heartbeat_at: renewedAt,
                  updated_at: renewedAt,
                };
              })
              .where("expires_at", ">", renewedAt)
              .where(matchingOwners)
              .returning(["scope", "lease_key", "owner", "expires_at"]),
          ).rows;
        };
        const renew = () =>
          withSqliteDatabaseWriteScope(
            db,
            due.map((entry) => stateLeaseWriteScope(entry.identity)),
            () =>
              isPostgresSqlConnection(db)
                ? db.runTransaction(
                    () => {
                      executeSqliteQuerySync(
                        db,
                        query
                          .selectFrom("state_leases")
                          .select(["scope", "lease_key", "owner"])
                          .where(matchingOwners)
                          .orderBy("scope")
                          .orderBy("lease_key")
                          .forUpdate(),
                      );
                      return update();
                    },
                    { concurrent: true },
                  )
                : runSqliteSingleStatementSync(db, update),
          );
        const rows = isPostgresSqlConnection(db)
          ? renew()
          : runWithSqliteBusyTimeout(db, 0, renew, { lockFailureReporting: "suppress" });
        return new Map(
          rows.map((row) => [
            identityKey({ scope: row.scope, key: row.lease_key, owner: row.owner }),
            row.expires_at ?? undefined,
          ]),
        );
      });
      for (const entry of due) {
        entry.complete({ expiresAt: expiries.get(identityKey(entry.identity)) });
      }
    } catch (error) {
      const retryAt = Date.now() + LEASE_CONTENTION_RETRY_MS;
      for (const entry of due) {
        entry.complete({ error, retryAt });
      }
    } finally {
      running = false;
      arm();
    }
  }

  return {
    schedule(entry: StateLeaseRenewal, expiresAt: number, retryAt?: number) {
      let deadline = Math.min(expiresAt, retryAt ?? expiresAt - entry.leaseMs + entry.intervalMs);
      if (retryAt === undefined) {
        for (const [sibling, item] of pending) {
          if (!item.retry && sibling.intervalMs === entry.intervalMs) {
            deadline = Math.min(deadline, item.deadline);
          }
        }
      }
      pending.set(entry, { deadline, retry: retryAt !== undefined });
      arm();
    },
    cancel(entry: StateLeaseRenewal) {
      pending.delete(entry);
      arm();
    },
  };
}
