import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  conformanceWorkerResult,
  createConformanceWorker,
} from "../database-engine/conformance.test-support.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import { resolveRuntimeWorkerUrl } from "../runtime-worker-url.js";
import {
  captureSqliteDatabaseAdmissions,
  readSqliteDatabaseWriteTokenForPath,
  readSqliteDatabaseScopedWriteTokenForPath,
  retainSqliteDatabaseWriteScopesForPath,
  trackSqliteDatabaseAdmissionWorker,
} from "../sqlite-database-admission.js";
import {
  createSqliteWorkerOperationAdmission,
  observeSqliteWorkerCommittedFacts,
} from "../sqlite-worker-operation-admission.js";
import { postgresLockTestEntrypoint } from "./locks-runtime.test-support.js";
import type { PostgresLockWorkerInput } from "./locks-worker.test-support.js";
import { usePostgresTestHarness } from "./postgres.test-support.js";

const { connection, client: admin, directories, prefix } = usePostgresTestHarness("locks");
type Event = "ready" | "admission" | "statement" | "read" | "transaction" | "done";
type Message = {
  event: Event;
  before?: string;
  after?: string;
  value?: number;
  outcomes?: Array<number | undefined>;
  batchExecutions?: number;
  error?: string;
};

function launch(options: Omit<PostgresLockWorkerInput, "connection" | "gates">) {
  const gates = new Int32Array(new SharedArrayBuffer(16));
  const events = {
    ready: Promise.withResolvers<Message>(),
    admission: Promise.withResolvers<Message>(),
    statement: Promise.withResolvers<Message>(),
    read: Promise.withResolvers<Message>(),
    transaction: Promise.withResolvers<Message>(),
    done: Promise.withResolvers<Message>(),
  };
  const url = resolveRuntimeWorkerUrl(postgresLockTestEntrypoint);
  const worker = createConformanceWorker(
    url,
    { ...options, connection, gates: gates.buffer },
    { connection: connection! },
  );
  if (options.mode === "receipt") {
    trackSqliteDatabaseAdmissionWorker(worker);
  }
  const stopped = new Promise<void>((resolve) => {
    worker.once("exit", () => resolve());
  });
  const admission =
    options.mode === "receipt"
      ? createSqliteWorkerOperationAdmission((_request, grant) => grant())
      : undefined;
  const publications: unknown[] = [];
  if (admission) {
    observeSqliteWorkerCommittedFacts(admission, ({ facts }) => publications.push(facts));
    worker.postMessage({ receiptPort: admission.port }, [admission.port]);
  }
  const fail = (error: Error) => Object.values(events).forEach((event) => event.reject(error));
  for (const event of Object.values(events)) {
    void event.promise.catch(() => {});
  }
  worker.on("message", (message: Message) =>
    message.error ? fail(new Error(message.error)) : events[message.event].resolve(message),
  );
  worker.on("error", fail);
  const exited = conformanceWorkerResult<Message>(worker, "PostgreSQL regression");
  void exited.catch(() => {});
  return {
    wait: (event: Event) => events[event].promise,
    exited,
    stopped,
    finish: () => admission?.finish(),
    receipts() {
      admission?.service();
      expect(admission?.failure).toBeUndefined();
      return publications;
    },
    settlement() {
      admission?.service();
      expect(admission?.failure).toBeUndefined();
      return admission?.settlement;
    },
    release(index: number) {
      Atomics.store(gates, index, 1);
      Atomics.notify(gates, index);
    },
  };
}

describe.skipIf(!connection)("PostgreSQL transaction lock ordering", () => {
  const workers: ReturnType<typeof launch>[] = [];
  const anchors: ReturnType<typeof openNodeSqliteDatabase>[] = [];
  afterEach(async () => {
    await admin.query("ROLLBACK");
    await admin.query("SELECT pg_advisory_unlock_all()");
    const closing = workers.splice(0);
    for (const worker of closing) {
      for (const index of [0, 1, 2, 3]) {
        worker.release(index);
      }
    }
    try {
      const exits = await Promise.allSettled(closing.map((worker) => worker.exited));
      await Promise.all(closing.map((worker) => worker.stopped));
      const failed = exits.find((exit) => exit.status === "rejected");
      if (failed?.status === "rejected") {
        throw failed.reason;
      }
    } finally {
      for (const worker of closing) {
        await worker.finish();
      }
      for (const anchor of anchors.splice(0)) {
        anchor.close();
      }
    }
  });

  const rows = async (sql: string) => (await admin.query(sql)).rows;
  async function lockIsFree(key: string) {
    const result = await admin.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_lock($1::bigint) AS acquired",
      [key],
    );
    const acquired = result.rows[0]?.acquired;
    if (acquired) {
      await admin.query("SELECT pg_advisory_unlock($1::bigint)", [key]);
    }
    return acquired;
  }

  async function fixture() {
    const storeId = randomUUID();
    const schema = `${prefix}_${storeId.replaceAll("-", "")}`;
    const databasePath = path.join(directories.make("postgres-locks-"), "anchor.sqlite");
    const anchor = openNodeSqliteDatabase(databasePath);
    anchors.push(anchor);
    anchor.exec("CREATE TABLE anchor (id TEXT)");
    await admin.query(`CREATE SCHEMA "${schema}"; CREATE TABLE "${schema}".events (id TEXT)`);
    return {
      path: databasePath,
      schema,
      storeId,
      admissions: captureSqliteDatabaseAdmissions(undefined, { location: databasePath }),
      key: createHash("sha256").update(storeId).digest().readBigInt64BE().toString(),
    };
  }

  it("envelopes a single statement with the store lock and advances its anchor token", async () => {
    const identity = await fixture();
    await admin.query("BEGIN");
    await admin.query("SELECT pg_advisory_xact_lock($1::bigint)", [identity.key]);
    await admin.query(`INSERT INTO "${identity.schema}".events VALUES ('first')`);
    const before = readSqliteDatabaseWriteTokenForPath(identity.path);
    const writer = launch({ ...identity, mode: "single", id: "second", holdStatement: true });
    workers.push(writer);
    await writer.wait("ready");
    writer.release(0);
    await admin.query("COMMIT");
    await writer.wait("statement");
    expect(await lockIsFree(identity.key)).toBe(false);
    writer.release(2);
    const committed = await writer.wait("done");
    expect(before).toBeDefined();
    expect(readSqliteDatabaseWriteTokenForPath(identity.path)).not.toBe(before);
    expect(committed.before).toBeDefined();
    expect(committed.after).not.toBe(committed.before);
    expect(await rows(`SELECT id FROM "${identity.schema}".events ORDER BY id`)).toEqual([
      { id: "first" },
      { id: "second" },
    ]);
  });

  it.each([
    { sameScope: false, rollback: undefined },
    { sameScope: true, rollback: undefined },
    { sameScope: false, rollback: "statement" },
    { sameScope: true, rollback: "statement" },
    { sameScope: false, rollback: "commit" },
    { sameScope: true, rollback: "commit" },
  ] as const)(
    "isolates out-of-order shared-writer receipts and cache tokens ($sameScope, $rollback)",
    async ({ sameScope, rollback }) => {
      const identity = await fixture();
      await admin.query(
        `ALTER TABLE "${identity.schema}".events ADD UNIQUE (id) DEFERRABLE INITIALLY DEFERRED`,
      );
      const scopes = ["first", "second", "untouched"];
      const releaseScopes = retainSqliteDatabaseWriteScopesForPath(identity.path, scopes);
      assert(releaseScopes);
      try {
        identity.admissions = captureSqliteDatabaseAdmissions(undefined, {
          location: identity.path,
        });
        const token = (scope: string) =>
          readSqliteDatabaseScopedWriteTokenForPath(identity.path, scope);
        const before = scopes.map(token);
        expect(before).toEqual(scopes.map(() => expect.any(String)));
        const first = launch({
          ...identity,
          mode: "receipt",
          id: "first",
          receiptScope: "first",
          holdStatement: true,
          holdRead: true,
          rollback,
          lockTimeoutMs: 1_000,
        });
        const second = launch({
          ...identity,
          mode: "receipt",
          id: "second",
          receiptScope: sameScope ? "first" : "second",
          holdStatement: true,
          holdRead: true,
          lockTimeoutMs: 1_000,
        });
        workers.push(first, second);
        await Promise.all([first.wait("ready"), second.wait("ready")]);
        first.release(0);
        await first.wait("read");
        second.release(0);
        await second.wait("read");
        expect(first.receipts()).toEqual([]);
        expect(second.receipts()).toEqual([]);
        expect(first.settlement()).toBeUndefined();
        expect(second.settlement()).toBeUndefined();
        expect(scopes.map(token)).toEqual(before);
        expect(await rows(`SELECT id FROM "${identity.schema}".events`)).toEqual([]);

        second.release(2);
        await second.wait("transaction");
        await expect.poll(() => second.receipts()).toEqual([{ id: "second" }]);
        expect(first.receipts()).toEqual([]);
        expect(first.settlement()).toBeUndefined();
        expect(second.settlement()).toBeUndefined();
        const afterSecond = scopes.map(token);
        expect(afterSecond[sameScope ? 0 : 1]).toEqual(expect.any(String));
        expect(afterSecond[sameScope ? 0 : 1]).not.toBe(before[sameScope ? 0 : 1]);
        expect(afterSecond[sameScope ? 1 : 0]).toBe(before[sameScope ? 1 : 0]);
        expect(afterSecond[2]).toBe(before[2]);
        expect(await rows(`SELECT id FROM "${identity.schema}".events`)).toEqual([
          { id: "second" },
        ]);

        second.release(3);
        await second.wait("done");
        await expect
          .poll(() => second.settlement())
          .toEqual({
            kind: "completed",
            committed: { facts: { id: "second" } },
          });
        await second.exited;
        await second.stopped;
        expect(scopes.map(token)).toEqual(afterSecond);
        first.release(2);
        await first.wait("transaction");
        await expect.poll(() => first.receipts()).toEqual(rollback ? [] : [{ id: "first" }]);
        expect(first.settlement()).toBeUndefined();
        expect(token("first")).toEqual(expect.any(String));
        expect(token("first")).not.toBe(before[0]);
        expect(token("first")).not.toBe(afterSecond[0]);
        expect(token("second")).toBe(afterSecond[1]);
        expect(token("untouched")).toBe(before[2]);
        const afterFirst = scopes.map(token);
        first.release(3);
        await first.wait("done");
        await expect
          .poll(() => first.settlement())
          .toEqual(
            rollback
              ? { kind: "completed" }
              : { kind: "completed", committed: { facts: { id: "first" } } },
          );
        await first.exited;
        await first.stopped;
        expect(scopes.map(token)).toEqual(afterFirst);
        expect(first.receipts()).toEqual(rollback ? [] : [{ id: "first" }]);
        expect(second.receipts()).toEqual([{ id: "second" }]);
        expect(await rows(`SELECT id FROM "${identity.schema}".events ORDER BY id`)).toEqual(
          rollback ? [{ id: "second" }] : [{ id: "first" }, { id: "second" }],
        );
      } finally {
        releaseScopes();
      }
    },
  );

  it("publishes a raw autocommit without participating in the managed store fence", async () => {
    const identity = await fixture();
    await admin.query("BEGIN");
    await admin.query("SELECT pg_advisory_xact_lock($1::bigint)", [identity.key]);
    const writer = launch({ ...identity, mode: "raw", id: "raw", lockTimeoutMs: 1_000 });
    workers.push(writer);
    await writer.wait("ready");
    writer.release(0);
    const outcome = await writer.wait("done");
    expect(outcome.after).not.toBe(outcome.before);
    expect(await rows(`SELECT id FROM "${identity.schema}".events`)).toEqual([{ id: "raw" }]);
  });

  it("admits concurrent worker writers before locking, so host admission cannot deadlock them", async () => {
    const identity = await fixture();
    const first = launch({ ...identity, mode: "worker", id: "first", holdAdmission: true });
    const second = launch({ ...identity, mode: "worker", id: "second" });
    workers.push(first, second);
    await Promise.all([first.wait("ready"), second.wait("ready")]);
    first.release(0);
    await first.wait("admission");
    const freeDuringAdmission = await lockIsFree(identity.key);
    if (!freeDuringAdmission) {
      first.release(1);
    }
    second.release(0);
    const secondCommit = await second.wait("done");
    const afterSecondCommit = readSqliteDatabaseWriteTokenForPath(identity.path);
    first.release(1);
    const firstCommit = await first.wait("done");
    expect(freeDuringAdmission).toBe(true);
    expect(secondCommit).toMatchObject({ before: expect.any(String), after: expect.any(String) });
    expect(secondCommit.after).not.toBe(secondCommit.before);
    expect(afterSecondCommit).toBe(secondCommit.after);
    expect(firstCommit).toMatchObject({ before: expect.any(String), after: expect.any(String) });
    expect(firstCommit.after).not.toBe(firstCommit.before);
    expect(firstCommit.after).not.toBe(secondCommit.after);
    expect(readSqliteDatabaseWriteTokenForPath(identity.path)).toBe(firstCommit.after);
    expect(await rows(`SELECT count(*)::int AS count FROM "${identity.schema}".events`)).toEqual([
      { count: 2 },
    ]);
  });

  it("locks deferred transactions before reading so concurrent increments cannot lose updates", async () => {
    const identity = await fixture();
    await admin.query(
      `CREATE TABLE "${identity.schema}".counter (value INTEGER); INSERT INTO "${identity.schema}".counter VALUES (0)`,
    );
    const first = launch({
      ...identity,
      mode: "deferred",
      id: "first",
      holdStatement: true,
      holdRead: true,
    });
    const second = launch({ ...identity, mode: "deferred", id: "second" });
    workers.push(first, second);
    await Promise.all([first.wait("ready"), second.wait("ready")]);
    first.release(0);
    await first.wait("statement");
    const lockedBeforeRead = (await lockIsFree(identity.key)) === false;
    first.release(2);
    const firstRead = await first.wait("read");
    second.release(0);
    await second.wait("admission");
    first.release(3);
    await Promise.all([first.wait("done"), second.wait("done")]);
    expect(lockedBeforeRead).toBe(true);
    expect(firstRead.value).toBe(0);
    expect((await second.wait("read")).value).toBe(1);
    expect(await rows(`SELECT value FROM "${identity.schema}".counter`)).toEqual([{ value: 2 }]);
  });

  it("lets independent atomic writers commit while a sibling holds its transaction", async () => {
    const identity = await fixture();
    const first = launch({ ...identity, mode: "concurrent", id: "first", holdStatement: true });
    const second = launch({ ...identity, mode: "concurrent", id: "second", lockTimeoutMs: 1_000 });
    workers.push(first, second);
    await Promise.all([first.wait("ready"), second.wait("ready")]);
    first.release(0);
    await first.wait("statement");
    expect(await lockIsFree(identity.key)).toBe(false);
    second.release(0);
    const committedSecond = await second.wait("done");
    expect(await rows(`SELECT id FROM "${identity.schema}".events`)).toEqual([{ id: "second" }]);
    expect(committedSecond.after).not.toBe(committedSecond.before);
    first.release(2);
    const committedFirst = await first.wait("done");
    expect(committedFirst.after).not.toBe(committedSecond.after);
    expect(await rows(`SELECT id FROM "${identity.schema}".events ORDER BY id`)).toEqual([
      { id: "first" },
      { id: "second" },
    ]);
  });

  it("commits in another namespace while an exclusive store writer remains held", async () => {
    const firstIdentity = await fixture();
    const secondIdentity = await fixture();
    expect(firstIdentity.key).not.toBe(secondIdentity.key);
    const first = launch({
      ...firstIdentity,
      mode: "managed",
      id: "first",
      holdStatement: true,
    });
    const second = launch({
      ...secondIdentity,
      mode: "concurrent",
      id: "second",
      lockTimeoutMs: 1_000,
    });
    workers.push(first, second);
    await Promise.all([first.wait("ready"), second.wait("ready")]);
    first.release(0);
    await first.wait("statement");
    const firstToken = readSqliteDatabaseWriteTokenForPath(firstIdentity.path);
    expect(firstToken).toEqual(expect.any(String));
    expect(await lockIsFree(firstIdentity.key)).toBe(false);
    second.release(0);
    const committedSecond = await second.wait("done");
    await second.exited;
    await second.stopped;
    expect(committedSecond).toMatchObject({
      before: expect.any(String),
      after: expect.any(String),
    });
    expect(committedSecond.after).not.toBe(committedSecond.before);
    expect(readSqliteDatabaseWriteTokenForPath(secondIdentity.path)).toBe(committedSecond.after);
    expect(readSqliteDatabaseWriteTokenForPath(firstIdentity.path)).toBe(firstToken);
    expect(await lockIsFree(firstIdentity.key)).toBe(false);
    expect(await rows(`SELECT id FROM "${firstIdentity.schema}".events`)).toEqual([]);
    expect(await rows(`SELECT id FROM "${secondIdentity.schema}".events`)).toEqual([
      { id: "second" },
    ]);
    first.release(2);
    const committedFirst = await first.wait("done");
    await first.exited;
    await first.stopped;
    expect(committedFirst.before).toBe(firstToken);
    expect(committedFirst.after).toEqual(expect.any(String));
    expect(committedFirst.after).not.toBe(firstToken);
    expect(readSqliteDatabaseWriteTokenForPath(firstIdentity.path)).toBe(committedFirst.after);
    expect(readSqliteDatabaseWriteTokenForPath(secondIdentity.path)).toBe(committedSecond.after);
    expect(await rows(`SELECT id FROM "${firstIdentity.schema}".events`)).toEqual([
      { id: "first" },
    ]);
    expect(await rows(`SELECT id FROM "${secondIdentity.schema}".events`)).toEqual([
      { id: "second" },
    ]);
  });

  it("keeps a later shared writer behind an already queued exclusive writer", async () => {
    const identity = await fixture();
    await admin.query("BEGIN");
    await admin.query("SELECT pg_advisory_xact_lock_shared($1::bigint)", [identity.key]);
    const exclusive = launch({
      ...identity,
      mode: "single",
      id: "exclusive",
      holdStatement: true,
    });
    const shared = launch({ ...identity, mode: "concurrent", id: "shared" });
    workers.push(exclusive, shared);
    await Promise.all([exclusive.wait("ready"), shared.wait("ready")]);
    exclusive.release(0);
    const blockedExclusive = () =>
      admin.query<{ pid: number }>(
        "SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND mode = 'ExclusiveLock' AND NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))",
      );
    await expect.poll(async () => (await blockedExclusive()).rows).toHaveLength(1);
    const exclusivePid = (await blockedExclusive()).rows[0]?.pid;
    assert(exclusivePid !== undefined);
    shared.release(0);
    const blockedShared = () =>
      admin.query<{ pid: number }>(
        "SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND mode = 'ShareLock' AND NOT granted AND $1 = ANY(pg_blocking_pids(pid))",
        [exclusivePid],
      );
    await expect.poll(async () => (await blockedShared()).rows).toHaveLength(1);
    expect(await rows(`SELECT id FROM "${identity.schema}".events`)).toEqual([]);
    await admin.query("COMMIT");
    await exclusive.wait("statement");
    expect((await blockedShared()).rows).toHaveLength(1);
    expect(await rows(`SELECT id FROM "${identity.schema}".events`)).toEqual([]);
    exclusive.release(2);
    await Promise.all([exclusive.wait("done"), shared.wait("done")]);
    expect(await rows(`SELECT id FROM "${identity.schema}".events ORDER BY id`)).toEqual([
      { id: "exclusive" },
      { id: "shared" },
    ]);
  });

  it("keeps both increments when atomic writers update the same row", async () => {
    const identity = await fixture();
    await admin.query(
      `CREATE TABLE "${identity.schema}".counter (value INTEGER); INSERT INTO "${identity.schema}".counter VALUES (0)`,
    );
    const first = launch({ ...identity, mode: "increment", id: "first", holdStatement: true });
    const second = launch({
      ...identity,
      mode: "increment",
      id: "second",
      holdStatement: true,
      lockTimeoutMs: 1_000,
    });
    workers.push(first, second);
    await Promise.all([first.wait("ready"), second.wait("ready")]);
    first.release(0);
    await first.wait("statement");
    second.release(0);
    await second.wait("statement");
    first.release(2);
    second.release(2);
    await Promise.all([first.wait("done"), second.wait("done")]);
    expect(await rows(`SELECT value FROM "${identity.schema}".counter`)).toEqual([{ value: 2 }]);
  });

  it.each([
    { held: "exclusive", mode: "concurrent" },
    { held: "shared", mode: "single" },
    { held: "shared", mode: "managed" },
    { held: "shared", mode: "maintenance" },
  ] as const)(
    "preserves the $held-lock exclusion boundary for $mode writes",
    async ({ held, mode }) => {
      const identity = await fixture();
      await admin.query("BEGIN");
      const lock = held === "shared" ? "pg_advisory_xact_lock_shared" : "pg_advisory_xact_lock";
      await admin.query(`SELECT ${lock}($1::bigint)`, [identity.key]);
      const writer = launch({
        ...identity,
        mode,
        id: "blocked",
        lockTimeoutMs: 100,
      });
      workers.push(writer);
      await writer.wait("ready");
      writer.release(0);
      await expect(writer.wait("done")).rejects.toThrow(/lock timeout/);
      await expect(writer.exited).rejects.toThrow(/lock timeout/);
      await writer.stopped;
      workers.splice(workers.indexOf(writer), 1);
      expect(await rows(`SELECT id FROM "${identity.schema}".events`)).toEqual([]);
    },
  );

  it.each(["advisory", "row"] as const)(
    "does not revive a lease that expires while waiting for %s locks",
    async (held) => {
      const identity = await fixture();
      await admin.query(`CREATE TABLE "${identity.schema}".state_leases (
        scope TEXT NOT NULL, lease_key TEXT NOT NULL, owner TEXT NOT NULL,
        expires_at BIGINT, heartbeat_at BIGINT, updated_at BIGINT, payload_json TEXT,
        PRIMARY KEY (scope, lease_key)
      )`);
      const writer = launch({
        ...identity,
        mode: "renewal",
        id: "expiry-wait",
        lockTimeoutMs: 5_000,
        renewals: [
          { scope: "test", key: "short", owner: "held", leaseMs: 300_000 },
          { scope: "test", key: "long", owner: "held", leaseMs: 300_000 },
        ],
      });
      workers.push(writer);
      await writer.wait("ready");
      const expiresAt = Date.now() + 1_000;
      await admin.query(
        `INSERT INTO "${identity.schema}".state_leases VALUES
          ('test', 'short', 'held', $1, 0, 0, 'short-payload'),
          ('test', 'long', 'held', $2, 0, 0, 'long-payload')`,
        [expiresAt, expiresAt + 300_000],
      );
      await admin.query("BEGIN");
      if (held === "advisory") {
        await admin.query("SELECT pg_advisory_xact_lock($1::bigint)", [identity.key]);
      } else {
        await admin.query(
          `SELECT lease_key FROM "${identity.schema}".state_leases WHERE lease_key = 'short' FOR UPDATE`,
        );
      }
      writer.release(0);
      await expect
        .poll(async () => {
          const result = await admin.query<{ blocked: boolean }>(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked",
          );
          return result.rows[0]?.blocked;
        })
        .toBe(true);
      expect(Date.now()).toBeLessThan(expiresAt);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, Math.max(1, expiresAt - Date.now() + 25));
      });
      await admin.query("COMMIT");
      const outcome = await writer.wait("done");
      expect(outcome.batchExecutions).toBe(1);
      expect(outcome.outcomes).toEqual([undefined, expect.any(Number)]);
      const extended = outcome.outcomes?.[1];
      assert(extended !== undefined);
      expect(extended - 300_000).toBeGreaterThan(expiresAt);
      expect(
        await rows(`SELECT lease_key, expires_at, heartbeat_at, updated_at, payload_json
          FROM "${identity.schema}".state_leases ORDER BY lease_key`),
      ).toEqual([
        {
          lease_key: "long",
          expires_at: String(extended),
          heartbeat_at: String(extended - 300_000),
          updated_at: String(extended - 300_000),
          payload_json: "long-payload",
        },
        {
          lease_key: "short",
          expires_at: String(expiresAt),
          heartbeat_at: "0",
          updated_at: "0",
          payload_json: "short-payload",
        },
      ]);
    },
  );

  it("settles a mixed lease batch beside a shared writer without changing ineligible leases", async () => {
    const identity = await fixture();
    const expiry = Date.now() + 300_000;
    await admin.query(`CREATE TABLE "${identity.schema}".state_leases (
      scope TEXT NOT NULL, lease_key TEXT NOT NULL, owner TEXT NOT NULL,
      expires_at BIGINT, heartbeat_at BIGINT, updated_at BIGINT, payload_json TEXT,
      PRIMARY KEY (scope, lease_key)
    )`);
    await admin.query(
      `INSERT INTO "${identity.schema}".state_leases VALUES
        ('test', 'current', 'held', $1, 0, 0, 'current-payload'),
        ('other', 'current', 'held', $1, 0, 0, 'other-payload'),
        ('test', 'replaced', 'successor', $1, 17, 19, 'replaced-payload'),
        ('test', 'expired', 'held', 1, 23, 29, 'expired-payload')`,
      [expiry],
    );
    await admin.query("BEGIN");
    await admin.query("SELECT pg_advisory_xact_lock_shared($1::bigint)", [identity.key]);
    const renewing = launch({
      ...identity,
      mode: "renewal",
      id: "batch",
      lockTimeoutMs: 1_000,
      renewals: [
        { scope: "test", key: "current", owner: "held", leaseMs: 300_000 },
        { scope: "other", key: "current", owner: "held", leaseMs: 600_000 },
        { scope: "test", key: "replaced", owner: "held", leaseMs: 300_000 },
        { scope: "test", key: "expired", owner: "held", leaseMs: 300_000 },
        { scope: "test", key: "missing", owner: "held", leaseMs: 300_000 },
      ],
    });
    workers.push(renewing);
    await renewing.wait("ready");
    renewing.release(0);
    const outcome = await renewing.wait("done");
    expect(outcome.batchExecutions).toBe(1);
    expect(outcome.outcomes).toEqual([
      expect.any(Number),
      expect.any(Number),
      undefined,
      undefined,
      undefined,
    ]);
    const current = outcome.outcomes?.[0];
    const other = outcome.outcomes?.[1];
    assert(current !== undefined && other !== undefined);
    expect(current).toBeGreaterThanOrEqual(expiry);
    expect(other - current).toBe(300_000);
    expect(outcome.after).not.toBe(outcome.before);
    expect(
      await rows(`SELECT scope, lease_key, owner, expires_at, heartbeat_at, updated_at, payload_json
        FROM "${identity.schema}".state_leases ORDER BY scope, lease_key`),
    ).toEqual([
      {
        scope: "other",
        lease_key: "current",
        owner: "held",
        expires_at: String(other),
        heartbeat_at: String(other - 600_000),
        updated_at: String(other - 600_000),
        payload_json: "other-payload",
      },
      {
        scope: "test",
        lease_key: "current",
        owner: "held",
        expires_at: String(current),
        heartbeat_at: String(current - 300_000),
        updated_at: String(current - 300_000),
        payload_json: "current-payload",
      },
      {
        scope: "test",
        lease_key: "expired",
        owner: "held",
        expires_at: "1",
        heartbeat_at: "23",
        updated_at: "29",
        payload_json: "expired-payload",
      },
      {
        scope: "test",
        lease_key: "replaced",
        owner: "successor",
        expires_at: String(expiry),
        heartbeat_at: "17",
        updated_at: "19",
        payload_json: "replaced-payload",
      },
    ]);
  });

  it("renews owned leases beside a concurrent writer without reviving other owners", async () => {
    const identity = await fixture();
    const expiry = Date.now() + 300_000;
    await admin.query(`CREATE TABLE "${identity.schema}".state_leases (
      scope TEXT NOT NULL, lease_key TEXT NOT NULL, owner TEXT NOT NULL,
      expires_at BIGINT, heartbeat_at BIGINT, updated_at BIGINT, payload_json TEXT,
      PRIMARY KEY (scope, lease_key)
    )`);
    await admin.query(
      `INSERT INTO "${identity.schema}".state_leases VALUES
        ('test', 'current', 'held', $1, 0, 0, 'preserved'),
        ('test', 'replaced', 'successor', $1, 0, 0, 'preserved'),
        ('test', 'expired', 'held', 1, 0, 0, 'preserved')`,
      [expiry],
    );
    await admin.query("BEGIN");
    await admin.query("SELECT pg_advisory_xact_lock_shared($1::bigint)", [identity.key]);
    const renewing = ["current", "replaced", "expired"].map((id) =>
      launch({ ...identity, mode: "renewal", id, lockTimeoutMs: 1_000 }),
    );
    workers.push(...renewing);
    await Promise.all(renewing.map((writer) => writer.wait("ready")));
    renewing.forEach((writer) => writer.release(0));
    const outcomes = await Promise.all(renewing.map((writer) => writer.wait("done")));
    expect(outcomes.map((outcome) => outcome.value)).toEqual([
      expect.any(Number),
      undefined,
      undefined,
    ]);
    expect(outcomes[0]?.value).toBeGreaterThanOrEqual(expiry);
    expect(
      await rows(
        `SELECT lease_key, owner, payload_json FROM "${identity.schema}".state_leases ORDER BY lease_key`,
      ),
    ).toEqual([
      { lease_key: "current", owner: "held", payload_json: "preserved" },
      { lease_key: "expired", owner: "held", payload_json: "preserved" },
      { lease_key: "replaced", owner: "successor", payload_json: "preserved" },
    ]);
  });
});
