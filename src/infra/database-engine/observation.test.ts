import { channel } from "node:diagnostics_channel";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { isMainThread, threadId } from "node:worker_threads";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createSuiteLogPathTracker } from "../../logging/log-test-helpers.js";
import { flushLogger, resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { loggingState } from "../../logging/state.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  observeConnection,
  observeDatabaseOperation,
  observeDatabaseRequest,
} from "./observation.js";

const statementChannel = channel("openclaw.database.statement");
const slowStatementChannel = channel("openclaw.database.slow_statement");
const requestChannel = channel("openclaw.database.request");
const cleanups: Array<() => void> = [];
const logPaths = createSuiteLogPathTracker("openclaw-database-observation-");
beforeAll(() => logPaths.setup());
afterAll(() => logPaths.cleanup());
afterEach(async () => {
  await flushLogger();
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
  setLoggerOverride(null);
  loggingState.rawConsole = null;
  resetLogger();
  vi.restoreAllMocks();
});

function database() {
  const db = observeConnection(new DatabaseSync(":memory:"));
  cleanups.push(() => db.close());
  return db;
}

function capture(target: typeof statementChannel) {
  const events: unknown[] = [];
  const subscriber = (event: unknown) => events.push(event);
  target.subscribe(subscriber);
  cleanups.push(() => target.unsubscribe(subscriber));
  return events;
}
const completion = (engine: string, outcome = "ok") => ({
  engine,
  threadId,
  outcome,
  durationMs: expect.any(Number),
});

describe("database engine observation", () => {
  it("observes pre-subscription statements, redacts trailing-backslash literals and never publishes bindings", () => {
    const db = database();
    const statement = db.prepare("SELECT ? AS v, 'C:\\' AS p, 'literal-secret' AS t, 42 AS n");
    const events = capture(statementChannel);
    expect(statement.get("binding-secret")).toEqual({
      v: "binding-secret",
      p: "C:\\",
      t: "literal-secret",
      n: 42,
    });
    expect(events).toEqual([
      { ...completion("sqlite"), sql: "SELECT ? AS v, ? AS p, ? AS t, ? AS n" },
    ]);
    expect(JSON.stringify(events)).not.toContain("secret");
  });

  it("counts exec, run, all and lazy iteration once each, including early iterator close", () => {
    const db = database();
    expect(observeConnection(db)).toBe(db);
    const events = capture(statementChannel);
    db.exec("CREATE TABLE entries (value TEXT)");
    db.prepare("INSERT INTO entries VALUES (?)").run("one");
    db.prepare("SELECT * FROM entries").all();
    for (const row of db.prepare("SELECT * FROM entries").iterate()) {
      expect(row).toEqual({ value: "one" });
      break;
    }
    expect(events).toHaveLength(4);
    expect(events.at(-1)).toMatchObject({ engine: "sqlite", outcome: "ok" });
    expect(() => db.exec("SELECT * FROM missing_entries")).toThrow("no such table");
    expect(events).toHaveLength(5);
    expect(events.at(-1)).toMatchObject({ engine: "sqlite", outcome: "error" });
  });

  it.each([false, true])(
    "preserves immediate iterator validation and binding capture (subscribed=%s)",
    (subscribed) => {
      const db = database();
      if (subscribed) {
        capture(statementChannel);
      }
      expect(db.prepare("SELECT 7 AS value").get()).toEqual({ value: 7 });
      const statement = db.prepare("SELECT ? AS value");
      expect(() => statement.iterate(1, 2)).toThrow("column index out of range");
      const binding = new Uint8Array([1]);
      const rows = statement.iterate(binding);
      binding[0] = 2;
      expect([...rows]).toEqual([{ value: new Uint8Array([1]) }]);
    },
  );

  it("releases a subscribed native iterator returned before its first next", () => {
    const db = new DatabaseSync(":memory:");
    cleanups.push(() => db.close());
    const statement = db.prepare("SELECT ? AS value");
    const native = statement.iterate(7);
    vi.spyOn(statement, "iterate").mockReturnValue(native);
    vi.spyOn(db, "prepare").mockReturnValue(statement);
    const events = capture(statementChannel);
    const observed = observeConnection(db).prepare("SELECT ? AS value").iterate(7);
    observed.return?.();
    expect(native.next()).toMatchObject({ done: true });
    expect(events).toEqual([]);
  });

  it("redacts PostgreSQL literals, nested comments and dollar strings without changing identifiers or placeholders", () => {
    const events = capture(statementChannel);
    observeDatabaseOperation(
      "postgres",
      "statement",
      `SELECT $1, E'escaped\\'secret', 'C:\\', 'private_value', $body$dollar secret$body$, "column2", 5 /* outer /* nested */ secret */ -- comment secret\n`,
      () => 1,
    );
    expect(events).toEqual([
      expect.objectContaining({
        engine: "postgres",
        sql: 'SELECT $1, ?, ?, ?, ?, "column2", ?',
        outcome: "ok",
      }),
    ]);
    expect(JSON.stringify(events)).not.toContain("secret");
  });

  it("publishes one worker request completion for each success or error without request payloads", async () => {
    const pending = Promise.resolve(8);
    expect(observeDatabaseRequest("sqlite", () => pending)).toBe(pending);
    await expect(pending).resolves.toBe(8);
    const events = capture(requestChannel);
    await expect(observeDatabaseRequest("postgres", async () => 7)).resolves.toBe(7);
    const failure = new Error("private failure payload");
    await expect(
      observeDatabaseRequest("sqlite", async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(events).toEqual([completion("postgres"), completion("sqlite", "error")]);
  });

  it("keeps slow SQLite and PostgreSQL diagnostics in logs and events, not the console", async () => {
    const file = logPaths.nextPath();
    setLoggerOverride({ level: "info", consoleLevel: "info", file });
    const consoleOutput = vi.fn();
    loggingState.rawConsole = {
      log: consoleOutput,
      info: consoleOutput,
      warn: consoleOutput,
      error: consoleOutput,
    };
    const nowSpy = vi.spyOn(performance, "now").mockReturnValue(1_000);
    const db = database();
    db.exec("CREATE TABLE slow_entries (value TEXT)");
    const slowEvents = capture(slowStatementChannel);

    // A 99ms statement must not emit a slow statement event.
    nowSpy.mockReturnValueOnce(1_000).mockReturnValueOnce(1_099);
    db.prepare("INSERT INTO slow_entries VALUES (?)").run("fast-secret");
    expect(slowEvents).toEqual([]);

    // A 100ms SQLite statement emits a sanitized event with changes.
    const insert = db.prepare("INSERT INTO slow_entries VALUES ('literal-secret')");
    nowSpy.mockReturnValueOnce(2_000).mockReturnValueOnce(2_100);
    insert.run();
    expect(slowEvents).toHaveLength(1);
    expect(slowEvents[0]).toMatchObject({
      engine: "sqlite",
      operation: "INSERT",
      sql: "INSERT INTO slow_entries VALUES (?)",
      durationMs: 100,
      changes: 1,
      outcome: "ok",
      threadId,
      isMainThread,
    });
    expect(JSON.stringify(slowEvents[0])).not.toContain("secret");

    // Slow SQLite iterate() also reports once finished.
    nowSpy
      .mockReturnValueOnce(3_000)
      .mockReturnValueOnce(3_110)
      .mockReturnValueOnce(3_200)
      .mockReturnValueOnce(3_205);
    const rows = [
      ...db.prepare("SELECT value FROM slow_entries WHERE value != 'iter-secret'").iterate(),
    ];
    expect(rows.length).toBeGreaterThan(0);
    expect(slowEvents).toHaveLength(2);
    expect(slowEvents[1]).toMatchObject({
      engine: "sqlite",
      operation: "SELECT",
      sql: "SELECT value FROM slow_entries WHERE value != ?",
      rows: rows.length,
      outcome: "ok",
    });
    expect(JSON.stringify(slowEvents[1])).not.toContain("secret");

    // Slow PostgreSQL statement (>= 100ms) emits sanitized event.
    nowSpy.mockReturnValueOnce(4_000).mockReturnValueOnce(4_150);
    observeDatabaseOperation("postgres", "statement", "SELECT $1, 'pg-secret'", () => 1);
    expect(slowEvents).toHaveLength(3);
    expect(slowEvents[2]).toMatchObject({
      engine: "postgres",
      operation: "SELECT",
      sql: "SELECT $1, ?",
      durationMs: 150,
      outcome: "ok",
      threadId,
      isMainThread,
    });
    expect(JSON.stringify(slowEvents[2])).not.toContain("secret");
    nowSpy.mockRestore();

    expect(consoleOutput).not.toHaveBeenCalled();
    await flushLogger();
    const contents = await readFile(file, "utf8");
    const records = contents
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(records).toMatchObject([
      { message: "slow database statement", "1": { engine: "sqlite", operation: "INSERT" } },
      { message: "slow database statement", "1": { engine: "sqlite", operation: "SELECT" } },
      { message: "slow database statement", "1": { engine: "postgres", operation: "SELECT" } },
    ]);
    expect(contents).not.toContain("secret");

    createSubsystemLogger("database").warn("Connection is unavailable");
    expect(consoleOutput).toHaveBeenCalledWith(
      expect.stringContaining("Connection is unavailable"),
    );
  });

  it("isolates cached SQL normalization by engine and handles large statements accurately", () => {
    const events = capture(statementChannel);
    const execSpy = vi.spyOn(RegExp.prototype, "exec");
    const sharedSql = `SELECT E'escaped\\'secret', U&'uni', 0x2a, 1.5e+2, \`col1\`, [col2] FROM t`;

    observeDatabaseOperation("postgres", "statement", sharedSql, () => 1);
    const afterFirstPostgres = execSpy.mock.calls.length;
    expect(afterFirstPostgres).toBeGreaterThan(0);

    observeDatabaseOperation("sqlite", "statement", sharedSql, () => 1);
    const afterFirstSqlite = execSpy.mock.calls.length;
    expect(afterFirstSqlite).toBeGreaterThan(afterFirstPostgres);

    observeDatabaseOperation("postgres", "statement", sharedSql, () => 1);
    expect(execSpy.mock.calls.length).toBe(afterFirstSqlite);

    observeDatabaseOperation("sqlite", "statement", sharedSql, () => 1);
    expect(execSpy.mock.calls.length).toBe(afterFirstSqlite);

    expect(events).toEqual([
      expect.objectContaining({
        engine: "postgres",
        sql: "SELECT ?, ?, ?, ?, `col1`, [col2] FROM t",
      }),
      expect.objectContaining({
        engine: "sqlite",
        sql: "SELECT E?secret?uni?",
      }),
      expect.objectContaining({
        engine: "postgres",
        sql: "SELECT ?, ?, ?, ?, `col1`, [col2] FROM t",
      }),
      expect.objectContaining({
        engine: "sqlite",
        sql: "SELECT E?secret?uni?",
      }),
    ]);

    const largeSql = `SELECT ${Array.from({ length: 2_500 }, () => "col_name = 'secret'").join(" OR ")}`;
    expect(largeSql.length).toBeGreaterThan(16_384);
    observeDatabaseOperation("sqlite", "statement", largeSql, () => 1);
    const afterFirstLarge = execSpy.mock.calls.length;
    expect(afterFirstLarge).toBeGreaterThan(afterFirstSqlite);

    observeDatabaseOperation("sqlite", "statement", largeSql, () => 1);
    expect(execSpy.mock.calls.length).toBeGreaterThan(afterFirstLarge);

    const largeEvent = events.at(-1) as { sql: string };
    expect(largeEvent.sql).not.toContain("secret");
    expect(largeEvent.sql.startsWith("SELECT col_name = ? OR col_name = ?")).toBe(true);
  });
});
