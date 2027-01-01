import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as backoff from "../infra/backoff.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { SqliteWorkerError } from "../infra/sqlite-worker-error.js";
import { readDatabasePathIdentitySync } from "../infra/sqlite-worker-identity.js";
import {
  createSqliteWorkerOperationAdmission,
  withSqliteWorkerOperationAdmission,
} from "../infra/sqlite-worker-operation-admission.js";
import { runWithSqliteWorkerStateContext } from "../infra/sqlite-worker-state-context.js";
import { requireNativeSqliteDatabase } from "../test-utils/native-sqlite.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "./openclaw-state-db.js";
import { acquireOpenClawStateLease } from "./openclaw-state-lease-acquisition.js";
import {
  createLeaseHeartbeatState,
  leaseHeartbeatState,
} from "./openclaw-state-lease-heartbeat-shared.js";
import { releaseOpenClawStateLease } from "./openclaw-state-lease-storage.js";
import {
  acquireOpenClawStateLeaseInTransaction,
  readOpenClawStateLease,
} from "./openclaw-state-lease-store.js";
import { executeOpenClawStateLeaseCommand } from "./openclaw-state-lease-worker.js";

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const logger = actual.createSubsystemLogger(subsystem);
      return subsystem === "state/lease" || subsystem === "sqlite/transaction"
        ? { ...logger, warn }
        : logger;
    },
  };
});

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

it.each(["holder", "sqlite"] as const)(
  "reports one wait across changing holders and SQLite contention (%s first)",
  async (first) => {
    vi.spyOn(backoff, "sleepWithAbort").mockResolvedValue(undefined);
    warn.mockClear();
    const acquired = vi.fn();
    for (const label of ["first waiter", "second waiter"]) {
      let attempt = 0;
      await acquireOpenClawStateLease({
        label,
        waitMs: 5_000,
        assertCurrent: () => {},
        acquired,
        acquire: async () => {
          attempt++;
          if (attempt === 5) {
            return { kind: "acquired", expiresAt: 60_000 };
          }
          if (attempt === (first === "sqlite" ? 1 : 3)) {
            throw Object.assign(new Error("database is locked"), { errcode: 5 });
          }
          return {
            kind: "held",
            holder: { owner: `owner-${attempt}`, epoch: attempt, expiresAt: 60_000 },
          };
        },
      });
    }
    expect(acquired).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      expect.stringContaining("Waiting for first waiter"),
      expect.stringContaining("Waiting for second waiter"),
    ]);
  },
);

it.each(["retry", "expired", "lost", "io", "cleanup", "unknown"] as const)(
  "handles a lease error from another worker module copy (%s)",
  async (mode) => {
    const sleep = vi.spyOn(backoff, "sleepWithAbort").mockResolvedValue(undefined);
    const cause = Object.assign(new Error("native failure"), {
      code: "ERR_SQLITE_ERROR",
      errcode: mode === "io" ? 10 : 5,
    });
    if (mode === "unknown") {
      cause.cause = new SqliteWorkerError("unsettled", "outcome-unknown");
    }
    const failure = Object.assign(
      new Error("worker failure", {
        cause: mode === "cleanup" ? new AggregateError([cause], "cleanup") : cause,
      }),
      {
        name: "OpenClawStateLeaseError",
        code: mode === "lost" ? "OPENCLAW_STATE_LEASE_LOST" : "OPENCLAW_STATE_LEASE_STORAGE_FAILED",
      },
    );
    const acquired = vi.fn();
    let attempts = 0;
    const result = acquireOpenClawStateLease({
      label: "plugin lifecycle lease",
      waitMs: mode === "expired" ? 0 : 10_000,
      assertCurrent: () => {},
      acquired,
      acquire: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw failure;
        }
        return { kind: "acquired", expiresAt: 60_000 };
      },
    });
    if (mode === "retry") {
      await result;
      expect(acquired).toHaveBeenCalledExactlyOnceWith(60_000);
      expect(sleep).toHaveBeenCalledTimes(1);
      expect(attempts).toBe(2);
    } else {
      if (mode === "expired") {
        await expect(result).rejects.toMatchObject({
          outcome: { kind: "store-unavailable", reason: "sqlite-busy" },
          cause: failure,
        });
      } else {
        await expect(result).rejects.toBe(failure);
      }
      expect(acquired).not.toHaveBeenCalled();
      expect(sleep).not.toHaveBeenCalled();
      expect(attempts).toBe(1);
    }
  },
);

function leaseFixture(beforeCommit = () => {}) {
  const env = { OPENCLAW_STATE_DIR: dirs.make("lease-diagnostics-") };
  const database = openOpenClawStateDatabase({ env });
  const db = requireNativeSqliteDatabase(database.db);
  const identity = { scope: "synthetic", key: "release", owner: "original-owner" };
  runOpenClawStateWriteTransaction(
    ({ db: connection }) => acquireOpenClawStateLeaseInTransaction(connection, identity, 30_000),
    { database, env },
  );
  const observation = createLeaseHeartbeatState();
  const admission = createSqliteWorkerOperationAdmission(
    (request, grant) => {
      if (request.stage === "commit") {
        beforeCommit();
      }
      grant();
    },
    { kind: "state-lease-expiry", identity, observation: observation.buffer },
  );
  vi.spyOn(Atomics, "wait").mockImplementation(() => {
    admission.service();
    return "ok";
  });
  const release = (databaseIdentity = readDatabasePathIdentitySync(database.path).key) =>
    runWithSqliteWorkerStateContext({ environment: env }, () =>
      withSqliteWorkerOperationAdmission({ port: admission.port }, () =>
        executeOpenClawStateLeaseCommand(
          {
            type: "stateLease.release",
            input: { identity, operationLabel: "test.lease.release", databaseIdentity },
          },
          database,
        ),
      ),
    );
  return { env, database, db, identity, admission, release, observation };
}

it.each(["transaction", "commit"] as const)(
  "rolls back lease renewal when the host stalls at %s admission",
  async (delayedStage) => {
    const { env, database, identity, admission, observation } = leaseFixture();
    using peer = new DatabaseSync(database.path);
    peer.exec("PRAGMA busy_timeout=0");
    let now = process.hrtime.bigint();
    vi.spyOn(process.hrtime, "bigint").mockImplementation(() => now);
    admission.observeRequests(({ stage }) => {
      if (stage === delayedStage) {
        now += 1_000_000_000n;
      }
    });
    const renew = () =>
      runWithSqliteWorkerStateContext({ environment: env }, () =>
        withSqliteWorkerOperationAdmission(admission, () =>
          executeOpenClawStateLeaseCommand(
            {
              type: "stateLease.renew",
              input: { identity, operationLabel: "state.lease", leaseMs: 60_000 },
            },
            database,
          ),
        ),
      );
    try {
      const original = readOpenClawStateLease(peer, identity);
      expect(renew).toThrow(expect.objectContaining({ code: "admission-timeout" }));
      peer.exec("BEGIN IMMEDIATE; COMMIT");
      expect(readOpenClawStateLease(peer, identity)).toEqual(original);
      expect(observation[leaseHeartbeatState.expiresAt]).toBe(0n);
    } finally {
      await admission.finish();
      await closeOpenClawStateDatabaseAsync();
    }
  },
);

it.each(["native", "existing", "worker"] as const)(
  "keeps %s lease try-locks quiet without hiding ordinary transaction contention",
  async (kind) => {
    const { env, database, identity, admission, release: workerRelease } = leaseFixture();
    const peer = new DatabaseSync(database.path);
    const release = () =>
      kind === "worker"
        ? workerRelease()
        : releaseOpenClawStateLease({
            ...identity,
            leaseLabel: "state lease",
            operationLabel: "test.lease.release",
            database: {
              scope: "shared",
              schemaPolicy: kind === "existing" ? "existing" : undefined,
              options: { env, path: database.path },
            },
          });
    try {
      peer.exec("BEGIN IMMEDIATE");
      warn.mockClear();
      expect(release).toThrow(expect.objectContaining({ errcode: 5 }));
      expect(warn).not.toHaveBeenCalled();
      expect(readOpenClawStateLease(database.db, identity)?.owner).toBe(identity.owner);
      expect(() =>
        runOpenClawStateWriteTransaction(() => undefined, { database, env }, { busyTimeoutMs: 0 }),
      ).toThrow(expect.objectContaining({ errcode: 5 }));
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "SQLite transaction lock wait failed",
        expect.objectContaining({ step: "begin", failureKind: "lock-contention" }),
      );
      peer.exec("ROLLBACK");
      release();
      expect(readOpenClawStateLease(peer, identity)).toBeUndefined();
    } finally {
      await admission.finish();
      peer.close();
      await closeOpenClawStateDatabaseAsync();
    }
  },
);

it.each([
  ["released", undefined],
  ["admission-refused", "original-owner"],
  ["identity-mismatch", "original-owner"],
  ["replacement-owner", "replacement-owner"],
] as const)(
  "settles worker lease release at its final admission (%s)",
  async (outcome, expectedOwner) => {
    const refused = new Error("Lease cleanup owner refused its final grant");
    const {
      database,
      db,
      identity,
      admission,
      release: workerRelease,
    } = leaseFixture(() => {
      if (outcome === "admission-refused") {
        throw refused;
      }
      if (outcome === "replacement-owner") {
        db.prepare("UPDATE state_leases SET owner = ? WHERE scope = ? AND lease_key = ?").run(
          "replacement-owner",
          identity.scope,
          identity.key,
        );
      }
    });
    let databaseIdentity = readDatabasePathIdentitySync(database.path).key;
    if (outcome === "identity-mismatch") {
      const otherPath = path.join(dirs.make("lease-other-file-"), "state.sqlite");
      new DatabaseSync(otherPath).close();
      databaseIdentity = readDatabasePathIdentitySync(otherPath).key;
    }
    const release = () => workerRelease(databaseIdentity);
    try {
      if (outcome === "admission-refused") {
        expect(release).toThrow("SQLite transaction admission was refused");
        expect(admission.failure).toBe(refused);
      } else if (outcome === "identity-mismatch") {
        expect(release).toThrow("SQLite database file identity changed before existing-only open");
      } else {
        release();
      }
      expect(readOpenClawStateLease(db, identity)?.owner).toBe(expectedOwner);
    } finally {
      await admission.finish();
      await closeOpenClawStateDatabaseAsync();
    }
  },
);

it("still reports commit contention after nonblocking admission succeeds", () => {
  const pathname = path.join(dirs.make("lease-commit-diagnostics-"), "state.sqlite");
  using db = new DatabaseSync(pathname);
  db.exec("PRAGMA busy_timeout=0; CREATE TABLE entries (value TEXT)");
  using peer = new DatabaseSync(pathname);
  peer.exec("BEGIN");
  peer.prepare("SELECT * FROM entries").all();
  warn.mockClear();
  expect(() =>
    runSqliteImmediateTransactionSync(db, () => db.exec("INSERT INTO entries VALUES ('new')"), {
      beginLockFailureReporting: "suppress",
      busyTimeoutMs: 0,
    }),
  ).toThrow(expect.objectContaining({ errcode: 5 }));
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    "SQLite transaction lock wait failed",
    expect.objectContaining({ step: "commit", failureKind: "lock-contention" }),
  );
  peer.exec("ROLLBACK");
  expect(db.prepare("SELECT * FROM entries").all()).toEqual([]);
});
