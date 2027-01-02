import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { withEngineStoreAdmission } from "../database-engine/admission-scope.js";
import { postgresStoreNamespace } from "../database-engine/postgres-schema.js";
import type { PostgresStatementBatch } from "../diagnostic-process-types.js";
import {
  readSqliteDatabasePendingScopedWriteToken as pendingToken,
  readSqliteDatabaseScopedWriteToken as token,
  withSqliteDatabaseWriteScope,
} from "../sqlite-database-admission.js";
import { currentSqliteOperationTiming, withSqliteReaderOwner } from "../sqlite-reader-lifecycle.js";
import { PostgresSyncConnection } from "./connection.js";
import { usePostgresTestHarness } from "./postgres.test-support.js";
import { observeStatementEvents } from "./sql.test-support.js";

const harness = usePostgresTestHarness("reuse");
const { connection, prefix: schema, client: admin } = harness;

describe.skipIf(!connection)("PostgreSQL exclusive idle connection reuse", () => {
  const anchor = new DatabaseSync(":memory:");
  const opened: PostgresSyncConnection[] = [];
  const run = withEngineStoreAdmission;
  function open(
    dsn = connection!,
    namespace = schema,
    options: ConstructorParameters<typeof PostgresSyncConnection>[4] = { reuse: true },
    storeId = schema,
  ) {
    const db = run(() => new PostgresSyncConnection(dsn, namespace, anchor, storeId, options));
    opened.push(db);
    return db;
  }
  const pid = (db: PostgresSyncConnection) =>
    run(() => db.prepare("SELECT pg_backend_pid() AS pid").get()!.pid);
  const exec = (db: PostgresSyncConnection, sql: string) => run(() => db.exec(sql));
  const rows = (db: PostgresSyncConnection, sql: string) => run(() => db.prepare(sql).all());
  const get = (db: PostgresSyncConnection, sql: string) => run(() => db.prepare(sql).get());
  const query = (db: PostgresSyncConnection, sql: string) => run(() => db.query(sql).rows);
  const close = (db: PostgresSyncConnection) => run(() => db.close());
  const transaction = <T>(db: PostgresSyncConnection, body: () => T, readOnly = false) =>
    run(() => db.runTransaction(body, undefined, readOnly));
  const readOnly = (db: PostgresSyncConnection, sql: string) =>
    transaction(db, () => db.query(sql), true);
  const scoped = (db: PostgresSyncConnection, scope: string, body: () => void) =>
    transaction(db, () => withSqliteDatabaseWriteScope(db, [scope], body));
  const tokens = (db: PostgresSyncConnection) => [token(db, "first"), token(db, "second")];
  const backendRows = async (backendPid: unknown) =>
    (await admin.query("SELECT pid FROM pg_stat_activity WHERE pid = $1", [backendPid])).rows;

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA "${schema}"; CREATE TABLE "${schema}".entries (id integer)`);
  });
  afterEach(() => opened.splice(0).forEach(close));
  harness.onClose(() => anchor.close());

  it("accounts for advisory lock attempts separately from SQL and commit", async () => {
    const db = open(connection!, schema, { lockTimeoutMs: 20 });
    const write = (key?: string) =>
      run(() =>
        db.runTransaction(() => db.prepare("DELETE FROM entries WHERE id = ?").run(42), {
          postgresSessionKey: key,
        }),
      );
    const owner = { ownerKind: "main", operation: "session.turn.commit" } as const;
    await admin.query("BEGIN");
    try {
      await admin.query("SELECT pg_advisory_xact_lock($1::bigint)", [db.advisoryLockKey]);
      withSqliteReaderOwner(owner, () => {
        using observed = observeStatementEvents();
        expect(() => write()).toThrow(/lock timeout/i);
        const transactions = currentSqliteOperationTiming()!.transactions;
        expect(transactions.lockWaitMs).toBeUndefined();
        const totals = transactions.postgresTiming!;
        expect(totals.lockWaitMs).toBeGreaterThan(0);
        expect(totals.commitMs).toBeUndefined();
        expect(observed.events).toEqual([
          expect.objectContaining({ durationMs: totals.lockWaitMs, outcome: "error" }),
          expect.objectContaining({ durationMs: totals.statementMs, sql: "ROLLBACK" }),
        ]);
      });
    } finally {
      await admin.query("ROLLBACK");
    }
    withSqliteReaderOwner(owner, () => {
      using observed = observeStatementEvents();
      write("fixture-key");
      const transactions = currentSqliteOperationTiming()!.transactions;
      expect(transactions.lockWaitMs).toBeUndefined();
      expect(transactions.commitMs).toBeUndefined();
      const totals = transactions.postgresTiming!;
      expect(observed.events).toEqual([
        expect.objectContaining({ durationMs: totals.lockWaitMs, outcome: "ok" }),
        expect.objectContaining({
          durationMs: totals.statementMs,
          sql: "DELETE FROM entries WHERE id = ?",
        }),
        expect.objectContaining({ durationMs: totals.commitMs, sql: "COMMIT" }),
      ]);
    });
  });

  it("reuses an idle backend, but overlapping transactions have exclusive connections", () => {
    const first = open();
    const firstPid = pid(first);
    close(first);
    expect(first.isOpen).toBe(false);
    expect(() => exec(first, "SELECT 1")).toThrow("closed");
    const writer = open();
    expect(pid(writer)).toBe(firstPid);
    exec(writer, "BEGIN; INSERT INTO entries VALUES (1)");
    writer.releaseIdleTransport();
    expect(pid(writer)).toBe(firstPid);
    const reader = open();
    expect(pid(reader)).not.toBe(firstPid);
    expect(get(reader, "SELECT count(*)::int AS count FROM entries")).toEqual({ count: 0 });
    close(writer);
    expect(get(reader, "SELECT count(*)::int AS count FROM entries")).toEqual({ count: 0 });
  });

  it("expires quiet backends while preserving burst reuse and checked-out connections", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const first = open();
      const firstPid = pid(first);
      close(first);
      vi.advanceTimersByTime(2 * 60_000);
      const borrowed = open();
      expect(pid(borrowed)).toBe(firstPid);
      vi.advanceTimersByTime(2 * 60_000);
      expect(get(borrowed, "SELECT 7::int AS value")).toEqual({ value: 7 });
      close(borrowed);
      vi.advanceTimersByTime(3 * 60_000);
      await expect.poll(() => backendRows(firstPid), { timeout: 10_000, interval: 50 }).toEqual([]);
      const reopened = open();
      expect(pid(reopened)).not.toBe(firstPid);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["plain", "cte"] as const)("settles only certified %s write scopes", (kind) => {
    const db = open();
    const table = `scoped_${kind}`;
    exec(db, `CREATE TABLE ${table} (id integer)`);
    const [before, second] = tokens(db);
    let pending: string | undefined;
    scoped(db, "second", () => {
      if (kind === "plain") {
        db.prepare(`INSERT INTO ${table} VALUES (?)`).run(7);
      } else {
        expect(
          db.query(
            `WITH inserted AS (INSERT INTO ${table} VALUES (7) RETURNING id) SELECT id FROM inserted`,
          ).rows,
        ).toEqual([{ id: 7 }]);
      }
      pending = pendingToken(db, "second");
      expect(pendingToken(db, "first")).toBe(before);
      const reader = open();
      reader.close();
      expect(token(db, "second")).toBe(second);
    });
    expect(pending).not.toBe(second);
    expect(tokens(db)).toEqual([before, pending]);

    transaction(db, () => db.prepare(`SELECT count(*) FROM ${table}`).get());
    transaction(db, () => {});
    expect(tokens(db)).toEqual([before, pending]);

    const unscoped =
      kind === "plain"
        ? [
            `INSERT INTO ${table} VALUES (8); SELECT 1`,
            `WITH changed AS (UPDATE ${table} SET id = id + 1 RETURNING *) SELECT * FROM changed`,
          ]
        : [`SELECT source."id" INTO cte_copy FROM ${table} AS source`, "SELECT 1. INTO cte_number"];
    for (const sql of unscoped) {
      const previous = tokens(db);
      const write = () => db.exec(sql);
      if (kind === "plain") {
        transaction(db, write);
      } else {
        scoped(db, "second", write);
      }
      tokens(db).forEach((value, index) => expect(value).not.toBe(previous[index]));
    }
  });

  it("keeps read snapshots pure when columns use qualified SQL keywords", () => {
    const db = open();
    exec(db, 'CREATE TABLE keyword_entries ("update" integer, "into" integer)');
    exec(db, "INSERT INTO keyword_entries VALUES (7, 8)");
    const before = token(db, "first");
    expect(
      readOnly(db, "SELECT t.update, t . /* column */ into FROM keyword_entries AS t").rows,
    ).toEqual([{ update: 7, into: 8 }]);
    expect(token(db, "first")).toBe(before);
  });

  it("rejects mutation hints in read snapshots without settling a sibling writer", () => {
    const writer = open();
    const reader = open();
    exec(writer, "CREATE TABLE snapshot_entries (merge integer)");
    const before = token(writer, "entry");
    let pending: string | undefined;
    scoped(writer, "entry", () => {
      writer.prepare("INSERT INTO snapshot_entries VALUES (?)").run(7);
      pending = pendingToken(writer, "entry");
      expect(pending).not.toBe(before);
      expect(() => readOnly(reader, "SELECT merge FROM snapshot_entries")).toThrow(
        "PostgreSQL read snapshot cannot execute a mutation",
      );
      expect(token(writer, "entry")).toBe(before);
      expect(pendingToken(writer, "entry")).toBe(pending);
    });
    expect(token(writer, "entry")).toBe(pending);
    expect(query(reader, "SELECT * FROM snapshot_entries")).toEqual([{ merge: 7 }]);
  });

  it("releases evicted idle backends and their session locks", async () => {
    const dsn = new URL(connection!);
    const independent = () => {
      dsn.searchParams.set("application_name", randomUUID());
      return open(dsn.href);
    };
    const first = independent();
    const firstPid = pid(first);
    const lockKey = Number.parseInt(randomUUID().replaceAll("-", "").slice(0, 12), 16);
    run(() => first.prepare("SELECT pg_advisory_lock(?)").get(lockKey));
    close(first);
    for (let index = 0; index < 2; index++) {
      const next = independent();
      close(next);
    }

    await admin.query("BEGIN");
    try {
      await admin.query("SET LOCAL lock_timeout = '5s'");
      await admin.query("SELECT pg_advisory_xact_lock($1)", [lockKey]);
    } finally {
      await admin.query("ROLLBACK");
    }
    await expect.poll(() => backendRows(firstPid), { timeout: 10_000, interval: 50 }).toEqual([]);
  });

  it.each(["retained", "pooled"])(
    "reconnects a terminated idle %s backend before caller SQL",
    async (kind) => {
      using now = vi.spyOn(Date, "now").mockReturnValue(0);
      const first = open();
      const { result: killedPid, batch: before } = traced(() => pid(first));
      if (kind === "pooled") {
        close(first);
      }
      await admin.query("SELECT pg_terminate_backend($1)", [killedPid]);
      now.mockReturnValue(2 * 60 * 60_000);
      const recovered = kind === "pooled" ? open() : first;
      const { result: newPid, batch: after } = traced(() => pid(recovered));
      expect(newPid).not.toBe(killedPid);
      expect(before.statements).toMatchObject([{ backendPid: killedPid }]);
      expect(after.statements).toMatchObject([{ backendPid: newPid }]);
      expect(get(recovered, "SELECT current_schema() AS schema")).toEqual({ schema });
    },
  );

  it("refuses a lost transaction without committing or replaying its writes", async () => {
    const writer = open();
    const killedPid = pid(writer);
    exec(writer, "CREATE TABLE interrupted_entries (id integer)");
    exec(writer, "BEGIN; INSERT INTO interrupted_entries VALUES (1)");
    await admin.query("SELECT pg_terminate_backend($1)", [killedPid]);
    expect(() => exec(writer, "COMMIT")).toThrow("outcome unknown");
    expect(writer.isOpen).toBe(false);
    expect(get(open(), "SELECT count(*)::int AS count FROM interrupted_entries")).toEqual({
      count: 0,
    });
  });

  it("settles committed batches and retains transactions opened later in a batch", () => {
    const db = open();
    exec(db, "CREATE TABLE batch_entries (id integer)");
    const before = token(db, "first");
    exec(db, "BEGIN; INSERT INTO batch_entries VALUES (1); COMMIT");
    expect(db.isTransaction).toBe(false);
    const committed = token(db, "first");
    expect(committed).not.toBe(before);
    expect(rows(db, "SELECT id FROM batch_entries")).toEqual([{ id: 1 }]);

    const uncommittedPid = pid(db);
    exec(db, "SELECT 1; BEGIN; INSERT INTO batch_entries VALUES (2)");
    expect(db.isTransaction).toBe(true);
    expect(token(db, "first")).toBe(committed);
    close(db);
    const reader = open();
    expect(pid(reader)).not.toBe(uncommittedPid);
    expect(rows(reader, "SELECT id FROM batch_entries")).toEqual([{ id: 1 }]);
  });

  it("switches namespaces but does not reuse across connection settings", () => {
    const first = open();
    const originalPid = pid(first);
    close(first);
    const differentNamespace = open(connection!, "public");
    expect(pid(differentNamespace)).toBe(originalPid);
    expect(get(differentNamespace, "SELECT current_schema() AS schema")).toEqual({
      schema: "public",
    });
    close(differentNamespace);
    const dsn = new URL(connection!);
    dsn.searchParams.set("application_name", "reuse-independent");
    const differentSettings = open(dsn.href);
    expect(pid(differentSettings)).not.toBe(originalPid);
  });

  it("switches A to B to A with prepared statements and the matching recovery namespace", async () => {
    const namespaces = [`${schema}_a`, `${schema}_b_"quoted,part`];
    for (const [index, namespace] of namespaces.entries()) {
      const quoted = `"${namespace.replaceAll('"', '""')}"`;
      await admin.query(
        `CREATE SCHEMA ${quoted}; CREATE TABLE ${quoted}.entries (id integer);
         CREATE TABLE ${quoted}.openclaw_schema_meta (store text, version integer, store_id text)`,
      );
      await admin.query(`INSERT INTO ${quoted}.entries VALUES ($1)`, [index + 1]);
      await admin.query(`INSERT INTO ${quoted}.openclaw_schema_meta VALUES ('test', 1, $1)`, [
        namespace,
      ]);
    }
    const dsn = new URL(connection!);
    dsn.searchParams.set("application_name", randomUUID());
    let backend: unknown;
    let generation: string | undefined;
    for (const index of [0, 1, 0]) {
      const namespace = namespaces[index]!;
      const db = open(dsn.href, namespace, { reuse: true }, namespace);
      backend ??= pid(db);
      expect(pid(db)).toBe(backend);
      expect(run(() => db.prepare("SELECT id FROM entries WHERE id > ?").all(0))).toEqual([
        { id: index + 1 },
      ]);
      expect(get(db, "SELECT count(*)::int AS n FROM pg_prepared_statements")!.n).toBe(1);
      const current = transaction(db, () => db.readRecoveryGeneration(), true);
      if (index === 0) {
        generation ??= current;
        expect(current).toBe(generation);
      } else {
        expect(current).not.toBe(generation);
      }
      close(db);
    }
  });

  it("inherits commit durability while applying settings with a quoted, comma-containing schema name", async () => {
    const namespace = `${schema}_"first,second`;
    const quoted = `"${namespace.replaceAll('"', '""')}"`;
    await admin.query(`CREATE SCHEMA ${quoted}`);
    const defaults = await admin.query<{ synchronous_commit: string }>(
      "SELECT current_setting('synchronous_commit') AS synchronous_commit",
    );
    const db = open(connection!, namespace, { lockTimeoutMs: 321, statementTimeoutMs: 654 });
    const settings = query(
      db,
      `SELECT
      current_setting('synchronous_commit') AS synchronous_commit,
      current_setting('lock_timeout') AS lock_timeout,
      current_setting('statement_timeout') AS statement_timeout,
      current_setting('search_path') AS search_path, current_schema() AS schema`,
    );
    expect(settings).toEqual([
      {
        synchronous_commit: defaults.rows[0]?.synchronous_commit,
        lock_timeout: "321ms",
        statement_timeout: "654ms",
        search_path: quoted,
        schema: namespace,
      },
    ]);
  });

  it("asks the server to detect a vanished Gateway within minutes over TCP", async (context) => {
    const keepalives = `SELECT host(inet_server_addr()) AS server,
      current_setting('tcp_keepalives_idle') AS idle,
      current_setting('tcp_keepalives_interval') AS interval,
      current_setting('tcp_keepalives_count') AS count`;
    const [{ server, ...runtime } = {}] = query(open(), keepalives);
    if (server === null) {
      context.skip("PostgreSQL ignores TCP keepalive settings on Unix-socket connections");
    }
    // A server reports 0 on every session for an option its platform cannot set
    // (Windows has no TCP_KEEPCNT), so the admin session shows which ones apply.
    const platform = (await admin.query<Record<string, string>>(keepalives)).rows[0]!;
    const wanted: Record<string, string> = { idle: "60", interval: "30", count: "4" };
    expect(runtime).toEqual(
      Object.fromEntries(
        Object.entries(wanted).map(([key, value]) => [key, platform[key] === "0" ? "0" : value]),
      ),
    );
  });

  function openTracedAgent() {
    const db = open(connection!, schema, { reuse: false });
    db.traceStore = "agent";
    return db;
  }

  function traced<T>(operation: () => T) {
    const batch: PostgresStatementBatch = { statements: [], dropped: 0 };
    const result = withSqliteReaderOwner({ ownerKind: "main", operation: "select" }, () => {
      currentSqliteOperationTiming()!.transactions.postgres = {
        trace: {
          traceparent: "00-11111111111111111111111111111111-2222222222222222-01",
          comment: false,
        },
        batch,
      };
      return operation();
    });
    return { result, batch };
  }

  it("keeps bindings and read snapshots unchanged with statement tracing", () => {
    const db = openTracedAgent();
    exec(db, "CREATE TEMP TABLE session_Key_contract (id integer)");
    const reads = () =>
      transaction(
        db,
        () => [
          db.prepare("SELECT ARRAY[ARRAY[1], ?::integer[]]::text AS v").get("{2}")?.v,
          db.prepare('SELECT ARRAY[update]::text AS v FROM (VALUES (1)) AS fixture("update")').get()
            ?.v,
          db.prepare('SELECT ınsert AS v FROM (VALUES (7)) AS fixture("ınsert")').get()?.v,
          db.prepare("SELECT * FROM session_Key_contract").all(),
        ],
        true,
      );
    const expected = ["{{1},{2}}", "{1}", 7, []];
    expect(reads()).toEqual(expected);
    const { result, batch } = traced(reads);
    expect(result).toEqual(expected);
    expect(
      batch.statements
        .filter(({ operation }) => operation === "SELECT")
        .map(({ collection }) => collection),
    ).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("reports only known statement targets in a legacy store namespace", () => {
    const db = openTracedAgent();
    exec(
      db,
      "CREATE TEMP TABLE session_nodes (id integer); CREATE TEMP TABLE private_123 (id integer)",
    );
    const { batch } = traced(() =>
      run(() => {
        db.exec("BEGIN");
        db.prepare('insert into"session_nodes" (id) values (?)').run(73);
        db.prepare(
          "SELECT 'FROM session_inbox' AS label, id FROM /* source */ session_nodes WHERE id = ?",
        ).get(73);
        db.exec(
          'WITH input AS (SELECT 1 AS id) UPDATE "session_nodes" SET id = input.id FROM input',
        );
        db.exec('DELETE FROM pg_temp."session_nodes" WHERE id = 42');
        db.exec('WITH "session_nodes" AS (SELECT 1 AS id) SELECT * FROM session_nodes');
        db.exec("WITH session_nodes AS (SELECT 1 AS id) SELECT * FROM pg_temp.session_nodes");
        db.exec("SELECT * FROM private_123");
        db.exec("SELECT E'prefix'\n'\\' FROM session_nodes -- suffix'");
        db.exec('WITH U&"session\\005fnodes" AS (SELECT 1) SELECT * FROM session_nodes');
        db.exec(
          "SELECT $$FROM session_nodes$$, $é$ FROM session_nodes $é$; /* FROM session_nodes */ UPDATE session_nodes SET id = 2",
        );
        db.exec(
          "CREATE FUNCTION pg_temp.probe() RETURNS int LANGUAGE SQL BEGIN ATOMIC SELECT 1; END; SELECT * FROM session_nodes; COMMIT",
        );
      }),
    );
    expect(batch.statements.map(({ operation, collection }) => [operation, collection])).toEqual([
      ["BEGIN", undefined],
      ["INSERT", "session_nodes"],
      ["SELECT", "session_nodes"],
      ["UPDATE", "session_nodes"],
      ["DELETE", "session_nodes"],
      ["SELECT", undefined],
      ["SELECT", "session_nodes"],
      ["SELECT", undefined],
      ["SELECT", undefined],
      ["SELECT", undefined],
      ["SELECT", undefined],
      ["UPDATE", "session_nodes"],
      ["CREATE", undefined],
      ["SELECT", undefined],
      ["COMMIT", undefined],
    ]);
    for (const statement of batch.statements) {
      expect(statement).toMatchObject({ store: "agent", namespace: schema });
    }
    expect(JSON.stringify(batch)).not.toMatch(/private_123|session_inbox/);
  });

  it("keeps tables on failed single statements but not compound or rejected batches", () => {
    const db = openTracedAgent();
    exec(
      db,
      "CREATE TEMP TABLE session_nodes (id integer); CREATE TEMP TABLE session_pending_inputs (id integer); CREATE TEMP TABLE session_nodesé (id integer)",
    );
    const { batch } = traced(() => {
      exec(
        db,
        "SELECT 1; -- note\rSELECT * FROM session_nodes;\nSELECT * FROM session_pending_inputs",
      );
      exec(db, "SELECT * FROM session_nodesé");
      exec(
        db,
        "SELECT ARRAY['[ok]']; SELECT ARRAY[payload ? 'id'] FROM (VALUES ('{}'::jsonb)) AS events(payload); SELECT * FROM session_nodes",
      );
      exec(
        db,
        `CREATE RULE probe_rule AS ON INSERT TO session_nodesé DO ALSO (
        INSERT INTO session_pending_inputs VALUES (1);
        INSERT INTO session_pending_inputs VALUES (2)
      ); SELECT * FROM session_nodes; SELECT * FROM session_pending_inputs`,
      );
      expect(() => exec(db, "SELECT * FROM session_nodes; SELECT * FROM")).toThrow(/syntax error/);
      expect(() => exec(db, "SELECT 'FROM session_nodes")).toThrow(/unterminated/);
      for (const sql of [
        "WITH input AS (SELECT 0 AS n) SELECT 1 / n FROM input",
        "INSERT INTO session_pending_inputs VALUES (1 / 0);",
        "INSERT INTO session_pending_inputs VALUES (1 / (length(';') - 1))",
        "WITH input AS (SELECT 0 AS n) INSERT INTO session_nodes SELECT 1 / n FROM input",
      ]) {
        expect(() => exec(db, sql)).toThrow(/division by zero/);
      }
    });
    expect(
      batch.statements.map(({ operation, outcome, collection }) => [
        operation,
        outcome,
        collection,
      ]),
    ).toEqual([
      ["SELECT", "ok", undefined],
      ["SELECT", "ok", "session_nodes"],
      ["SELECT", "ok", "session_pending_inputs"],
      ["SELECT", "ok", undefined],
      ["SELECT", "ok", undefined],
      ["SELECT", "ok", undefined],
      ["SELECT", "ok", "session_nodes"],
      ["CREATE", "ok", undefined],
      ["SELECT", "ok", undefined],
      ["SELECT", "ok", undefined],
      ["SELECT", "error", undefined],
      ["SELECT", "error", undefined],
      ["SELECT", "error", undefined],
      ["INSERT", "error", "session_pending_inputs"],
      ["INSERT", "error", "session_pending_inputs"],
      ["INSERT", "error", "session_nodes"],
    ]);
  });

  it("keeps operations but omits uncertain tables for escaped values and aliases", () => {
    const db = openTracedAgent();
    exec(db, "CREATE TEMP TABLE session_nodes (id integer); SET standard_conforming_strings = off");
    const { batch } = traced(() => {
      expect(() =>
        exec(
          db,
          "WITH input AS (SELECT E'prefix'\n'\\') UPDATE -- suffix' AS label)\nINSERT INTO session_nodes SELECT 1 / 0 FROM input",
        ),
      ).toThrow(/division by zero/);
      exec(db, "SELECT 'prefix\\' FROM session_nodes -- suffix'");
      expect(() =>
        exec(
          db,
          'WITH input AS (SELECT 0 AS n) INSERT INTO session_nodes SELECT 1 / n AS U&"v" FROM input',
        ),
      ).toThrow(/division by zero/);
    });
    expect(
      batch.statements.map(({ operation, outcome, collection }) => [
        operation,
        outcome,
        collection,
      ]),
    ).toEqual([
      ["OTHER", "error", undefined],
      ["SELECT", "ok", undefined],
      ["INSERT", "error", undefined],
    ]);
  });

  it("retains the table on the last sampled statement of a partially dropped batch", () => {
    const db = openTracedAgent();
    exec(db, "CREATE TEMP TABLE session_nodes (id integer)");
    const { batch } = traced(() => {
      exec(db, "SELECT 1;".repeat(1023));
      exec(db, "SELECT * FROM session_nodes; SELECT 2");
    });
    expect(batch.dropped).toBe(1);
    expect(batch.statements).toHaveLength(1024);
    expect(batch.roundTrips).toBe(2);
    const retainedMs = batch.statements.reduce((sum, statement) => sum + statement.durationMs, 0);
    expect(batch.statementMs).toBeGreaterThan(retainedMs);
    expect(batch.bridgeMs).toBeGreaterThanOrEqual(batch.statementMs!);
    expect(batch.statements.at(-1)).toMatchObject({
      operation: "SELECT",
      collection: "session_nodes",
    });
  });

  it("parses each parameterized SQL text once per connection and survives DDL elsewhere", async () => {
    const own = `${schema}_named`;
    const other = `${schema}_named_other`;
    await admin.query(
      `CREATE SCHEMA "${own}"; CREATE TABLE "${own}".t (id integer); INSERT INTO "${own}".t VALUES (1);` +
        `CREATE SCHEMA "${other}"; CREATE TABLE "${other}".t (id integer); INSERT INTO "${other}".t VALUES (2)`,
    );
    const db = open(connection!, own);
    const select = (sql: string) => run(() => db.prepare(sql).all(0));
    const prepared = () => get(db, "SELECT count(*)::int AS n FROM pg_prepared_statements")!.n;
    for (let i = 0; i < 3; i++) {
      expect(select("SELECT id FROM t WHERE id > ?")).toEqual([{ id: 1 }]);
    }
    expect(prepared()).toBe(1);
    const elsewhere = transaction(db, () => {
      db.exec(`SET LOCAL search_path TO "${other}"`);
      return db.prepare("SELECT id FROM t WHERE id > ?").all(0);
    });
    expect(elsewhere).toEqual([{ id: 2 }]);

    expect(select("SELECT * FROM t WHERE id > ?")).toEqual([{ id: 1 }]);
    await admin.query(`ALTER TABLE "${own}".t ADD COLUMN note text`);
    const { result, batch } = traced(() => select("SELECT * FROM t WHERE id > ?"));
    expect(result).toEqual([{ id: 1, note: null }]);
    expect(batch.statements.map(({ operation, outcome }) => [operation, outcome])).toEqual([
      ["SELECT", "error"],
      ["SELECT", "ok"],
    ]);
    await admin.query(`ALTER TABLE "${own}".t DROP COLUMN note`);
    const all = () => transaction(db, () => db.prepare("SELECT * FROM t WHERE id > ?").all(0));
    expect(all).toThrow(expect.objectContaining({ code: "0A000" }));
    expect(all()).toEqual([{ id: 1 }]);
    expect(prepared()).toBe(2);
    run(() => db.exec("ALTER TABLE t ADD COLUMN own int"));
    expect(prepared()).toBe(0);
    expect(all()).toEqual([{ id: 1, own: null }]);
  });

  const namespace = (family: string, prefix = "test_agent") =>
    postgresStoreNamespace(prefix, family, randomUUID());

  it("keeps the instance label and updates the store when reusing a backend", async () => {
    const initial = await admin.query<{ application_name: string }>("SHOW application_name");
    const inherited = initial.rows[0]!.application_name;
    const name = (db: PostgresSyncConnection) =>
      get(db, "SELECT current_setting('application_name') AS name")!.name;
    for (const [index, configured] of [
      undefined,
      "gw-east",
      `openclaw:state:${process.pid}`,
      "a".repeat(80),
    ].entries()) {
      const dsn = new URL(connection!);
      if (configured) {
        dsn.searchParams.set("application_name", configured);
      }
      const label = dsn.searchParams
        .getAll("application_name")
        .at(-1)
        ?.replace(/[^ -~]/gu, encodeURIComponent);
      const expected = (family: string, prefix: string) => {
        const suffix = `:${family}:${process.pid}`;
        return label ? label.slice(0, 63 - suffix.length) + suffix : inherited || prefix + suffix;
      };
      const options = { reuse: true, statementTimeoutMs: 54_321 + index };
      const state = open(dsn.href, namespace("state"), options);
      const backend = pid(state);
      expect(name(state)).toBe(expected("state", "test_agent"));
      close(state);
      for (const [target, family, prefix] of [
        [namespace("agent", "installation_b"), "agent", "installation_b"],
        [namespace("team-reports"), "team-reports", "test_agent"],
        [namespace("state", "openclaw"), "state", "openclaw"],
        [namespace("unknown"), "other", "test_agent"],
        ["public", "other", "openclaw"],
      ] as const) {
        const db = open(dsn.href, target, options);
        if (index !== 0) {
          db.traceStore = family;
        }
        expect(pid(db)).toBe(backend);
        const { result, batch } = traced(() => name(db));
        expect(result).toBe(expected(family, prefix));
        expect(batch.statements).toMatchObject([
          { operation: "SELECT", store: family, outcome: "ok" },
        ]);
        expect(batch.statements[0]?.namespace).toBe(
          index !== 0 && family !== "other" ? target : undefined,
        );
        close(db);
      }
    }
  });

  it("keeps the entire store and pid in PostgreSQL activity for a long non-ASCII label", () => {
    const dsn = new URL(connection!);
    dsn.searchParams.set("application_name", "west-" + "é".repeat(40));
    const db = open(dsn.href, namespace("team-reports"));
    const { name, bytes } = get(
      db,
      "SELECT application_name AS name, octet_length(application_name) AS bytes FROM pg_stat_activity WHERE pid = pg_backend_pid()",
    )!;
    expect(name).toMatch(new RegExp(`^west-%C3%A9.+:team-reports:${process.pid}$`));
    expect(bytes).toBeLessThanOrEqual(63);
  });

  it("does not reclaim a custom name that matches the next store", () => {
    const options = { reuse: true, statementTimeoutMs: 54_324 };
    const original = namespace("state");
    const state = open(connection!, original, options);
    const backend = pid(state);
    const custom = `test_agent:agent:${process.pid}`;
    run(() => state.prepare("SELECT set_config('application_name', ?, false)").get(custom));
    close(state);
    const agent = open(connection!, namespace("agent"), options);
    expect(pid(agent)).toBe(backend);
    close(agent);
    const reopened = open(connection!, original, options);
    expect(pid(reopened)).toBe(backend);
    expect(get(reopened, "SHOW application_name")).toEqual({ application_name: custom });
  });

  it("lets maintenance statements outlive the runtime statement limit and client cutoff", () => {
    const db = open(connection!, schema, { statementTimeoutMs: 1000 });
    const sleep = () => db.query("SELECT 7 AS value FROM pg_sleep(12)").rows;
    expect(run(() => db.runTransaction(sleep, { maintenance: true }))).toEqual([{ value: 7 }]);
    expect(get(db, "SHOW statement_timeout")).toEqual({ statement_timeout: "1s" });
  }, 60_000);
});
