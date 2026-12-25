import { randomUUID } from "node:crypto";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { observeSqliteReadSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import * as sqlite from "../infra/node-sqlite.js";
import { revokeSqliteDatabaseAdmissionsForPath } from "../infra/sqlite-database-admission.js";
import * as integrityWorker from "../infra/sqlite-integrity-worker.js";
import { extractSqliteTableSchema } from "../infra/sqlite-schema-sql.js";
import {
  AGENT_DATABASE_MAINTENANCE_LEASE,
  claimOpenClawAgentDatabaseLease,
  prepareOpenClawAgentDatabaseWorkerLease as prepareWorkerLease,
  releaseOpenClawAgentDatabaseLease as releaseAgentLease,
  runWithAgentDatabaseMaintenanceAuthority as withMaintenanceAuthority,
} from "./openclaw-agent-db-lease.js";
import { useAgentDatabaseDirectories } from "./openclaw-agent-db-lifecycle.test-support.js";
import { withAgentDatabaseMaintenanceLease as withMaintenance } from "./openclaw-agent-db-maintenance-lease.js";
import { migrateOpenClawAgentDatabaseForMaintenance as migrateAgentDb } from "./openclaw-agent-db-maintenance.js";
import {
  closeOpenClawAgentDatabasesForTest,
  getOpenClawAgentDatabaseIfOpen as getOpenAgentDb,
  openOpenClawAgentDatabase as openAgentDb,
} from "./openclaw-agent-db.js";
import { createOpenClawDatabaseMaintenanceScope } from "./openclaw-state-db-async-lifecycle.js";
import { runExistingOpenClawStateWriteTransaction as writeExistingState } from "./openclaw-state-db-existing-write.js";
import * as stateReads from "./openclaw-state-db-readonly.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";
import { withOpenClawStateLease, type OpenClawStateLeaseContext } from "./openclaw-state-lease.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";

const roots = useAgentDatabaseDirectories(() => {
  vi.restoreAllMocks();
});

function fixture() {
  const root = roots.make("agent-maintenance-");
  const env = { OPENCLAW_STATE_DIR: root };
  const database = openAgentDb({ agentId: "worker", env });
  const options = { agentId: "worker", pathname: database.path };
  database.db.exec(`
    INSERT INTO cache_entries (scope,key,value_json,expires_at,updated_at)
      VALUES ('maintenance','retained','{"retained":true}',100,1);
  `);
  closeOpenClawAgentDatabasesForTest();
  const state = openOpenClawStateDatabase({ env });
  return {
    env,
    options,
    state,
    leases: () => state.db.prepare("SELECT lease_id FROM agent_database_leases").all(),
    owners: () => state.db.prepare("SELECT owner FROM state_leases").all(),
    prepare: () =>
      prepareWorkerLease({ agentId: "worker", path: database.path, env }, state, randomUUID()),
  };
}

function withDatabase<T>(
  pathname: string,
  run: (database: ReturnType<typeof sqlite.openNodeSqliteDatabase>) => T,
  readOnly = false,
) {
  using database = sqlite.openNodeSqliteDatabase(pathname, { readOnly });

  return run(database);
}

function observeWritableOpen(pathname: string, observe: (database: DatabaseSync) => void) {
  const open = sqlite.openNodeSqliteDatabase;
  return vi.spyOn(sqlite, "openNodeSqliteDatabase").mockImplementation((location, options) => {
    const database = open(location, options);
    if (location === pathname && options?.readOnly !== true) {
      observe(database);
    }
    return database;
  });
}

function readIndexState(pathname: string) {
  return withDatabase(
    pathname,
    (database) => ({
      index: database
        .prepare("SELECT sql FROM sqlite_schema WHERE name='idx_agent_cache_expiry'")
        .get(),
      integrity: database.prepare("PRAGMA integrity_check;").all(),
      retained: database.prepare("SELECT value_json FROM cache_entries").all(),
    }),
    true,
  );
}

function leaseOptions(env: NodeJS.ProcessEnv) {
  return {
    ...AGENT_DATABASE_MAINTENANCE_LEASE,
    database: { scope: "shared" as const, options: { env } },
    leaseMs: 60_000,
    waitMs: 5_000,
  };
}

describe("asynchronous agent database maintenance admission", () => {
  it("checks maintenance authority on the held transaction without opening separate readers", async () => {
    const f = fixture();
    await withMaintenance({ env: f.env, schemaPolicy: "existing" }, async (maintenance) => {
      writeExistingState(
        ({ db }) => {
          const reads = vi.spyOn(stateReads, "withOpenClawStateDatabaseReadOnly");
          try {
            maintenance.assertOwnedInTransaction(db);
            expect(reads).not.toHaveBeenCalled();
          } finally {
            reads.mockRestore();
          }
        },
        { env: f.env },
        {
          schemaSql: extractSqliteTableSchema(OPENCLAW_STATE_SCHEMA_SQL, "schema_meta"),
          operationLabel: "maintenance authority regression",
        },
      );
    });
  });

  it("refuses prepared claims and delegated opens before publishing a native handle during maintenance", async () => {
    const f = fixture();
    const before = readIndexState(f.options.pathname);
    const options = { agentId: "worker", env: f.env };
    const prepared = f.prepare();
    const leaseId = prepared.claim();
    const registered = vi.fn();
    let native: DatabaseSync | undefined;
    observeWritableOpen(f.options.pathname, (database) => (native = database));
    try {
      await withOpenClawStateLease(leaseOptions(f.env), (maintenance) =>
        withMaintenanceAuthority(maintenance, resolveOpenClawStateSqlitePath(f.env), async () => {
          expect(() => f.prepare().claim()).toThrow(/maintenance is in progress/);
          expect(() =>
            openAgentDb(
              options,
              { ...prepared, claim: () => leaseId },
              { starting: registered, committed: registered },
            ),
          ).toThrow(/maintenance is in progress/);
          expect(native?.isOpen).toBe(false);
          expect(registered).not.toHaveBeenCalled();
          expect(getOpenAgentDb(options)).toBeUndefined();
          expect(f.leases()).toEqual([]);
        }),
      );
    } finally {
      releaseAgentLease(leaseId, { env: f.env });
    }
    expect(readIndexState(f.options.pathname)).toEqual(before);
  });

  it.each(["closed", "outside", "copied"] as const)(
    "requires the exact active maintenance scope when its context is %s",
    async (scope) => {
      const f = fixture();
      const scan = vi.spyOn(integrityWorker, "assertSqliteIntegrityInWorker");
      const reject = async (maintenance: OpenClawStateLeaseContext) => {
        const open = vi.spyOn(sqlite, "openNodeSqliteDatabase");
        await expect(migrateAgentDb(f.options, maintenance)).rejects.toThrow(
          "Agent database migration requires stopped-writer maintenance; stop active agents and run openclaw doctor --fix.",
        );
        expect(open).not.toHaveBeenCalled();
        expect(scan).not.toHaveBeenCalled();
      };
      if (scope === "closed") {
        const retained = await withMaintenance({ env: f.env }, async (maintenance) => maintenance);
        scan.mockClear();
        await reject(retained);
      } else if (scope === "copied") {
        await withMaintenance({ env: f.env }, (maintenance) => reject({ ...maintenance }));
      } else {
        const ready = createDeferred<OpenClawStateLeaseContext>();
        const release = createDeferred();
        const running = withMaintenance({ env: f.env }, async (maintenance) => {
          ready.resolve(maintenance);
          await release.promise;
        });
        try {
          const maintenance = await ready.promise;
          maintenance.assertOwned();
          await reject(maintenance);
        } finally {
          release.resolve();
          await running;
        }
      }
      expect(scan).not.toHaveBeenCalled();
    },
  );
});

it.each(["quick", "full", "unspecified", "no-scope"] as const)(
  "applies %s integrity coverage when draining a real maintenance lease",
  async (mode) => {
    const { env, options, state } = fixture();
    const leaseId = claimOpenClawAgentDatabaseLease({
      agentId: options.agentId,
      path: options.pathname,
      env,
    });
    await withOpenClawStateLease(
      {
        ...leaseOptions(env),
        leaseMs: 30_000,
        waitMs: 0,
      },
      (authority) =>
        withMaintenanceAuthority(authority, state.path, async () => {
          const scope =
            mode === "no-scope"
              ? undefined
              : createOpenClawDatabaseMaintenanceScope({
                  sqliteIntegrityCheck: mode === "unspecified" ? undefined : mode,
                  assertDatabaseAccess: (pathname) => expect(pathname).toBe(state.path),
                });
          const release = () => {
            releaseAgentLease(leaseId, { env }, "read-only");
          };
          scope?.own({}, "agent-resources", release);
          revokeSqliteDatabaseAdmissionsForPath(state.path);
          const reads = observeSqliteReadSql(StatementSync.prototype);
          try {
            if (scope) {
              await scope.close();
            } else {
              release();
            }
            if (mode === "quick") {
              expect(reads.queries).toContain("PRAGMA quick_check;");
              for (const table of ["schema_meta", "state_leases", "agent_database_leases"]) {
                expect(reads.queries).toContain(`PRAGMA integrity_check('${table}');`);
              }
              expect(reads.queries).not.toContain("PRAGMA integrity_check;");
            } else if (mode === "full") {
              expect(reads.queries).not.toContain("PRAGMA quick_check;");
              expect(
                reads.queries.filter((query) => query === "PRAGMA integrity_check;"),
              ).toHaveLength(1);
            } else {
              expect(
                reads.queries.filter((query) => /^PRAGMA (quick|integrity)_check/u.test(query)),
              ).toEqual([]);
            }
            expect(state.db.prepare("SELECT lease_id FROM agent_database_leases").all()).toEqual(
              [],
            );
          } finally {
            reads.restore();
            await scope?.close();
          }
        }),
    );
  },
);
