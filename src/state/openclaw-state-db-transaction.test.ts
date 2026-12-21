import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { stageSqliteTransactionState } from "../infra/sqlite-post-commit.js";
import { runManagedStateTransaction } from "./openclaw-state-db-transaction.js";

it("commits an ordinary shared-state transaction", () => {
  using database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE entries (value TEXT NOT NULL)");
  const withCommit = vi.fn((commit: () => void) => commit());

  runManagedStateTransaction(
    database,
    () => database.prepare("INSERT INTO entries (value) VALUES (?)").run("cli"),
    { withCommit },
  );

  expect(withCommit).toHaveBeenCalledOnce();
  expect(database.prepare("SELECT value FROM entries").all()).toEqual([{ value: "cli" }]);
});

it.each([
  { singleStatement: undefined, refuses: false },
  { singleStatement: undefined, refuses: true },
  { singleStatement: true, refuses: false },
  { singleStatement: true, refuses: true },
  { singleStatement: "concurrent", refuses: false },
  { singleStatement: "concurrent", refuses: true },
] as const)(
  "honors managed SQLite commit authority (mode=$singleStatement, refuses=$refuses)",
  ({ singleStatement, refuses }) => {
    using database = new DatabaseSync(":memory:");
    database.exec("CREATE TABLE entries (value INTEGER NOT NULL)");
    const refusal = new Error("managed commit authority revoked");
    const publication = vi.fn();
    const rollback = vi.fn();
    const withCommit = vi.fn((commit: () => void) => {
      expect(database.isTransaction).toBe(true);
      expect(publication).not.toHaveBeenCalled();
      if (refuses) {
        throw refusal;
      }
      commit();
    });
    const run = () =>
      runManagedStateTransaction(
        database,
        () => {
          database.prepare("INSERT INTO entries (value) VALUES (?)").run(7);
          stageSqliteTransactionState(database, { commit: publication, rollback });
          return 7;
        },
        { singleStatement, withCommit },
      );
    if (refuses) {
      expect(run).toThrow(refusal);
    } else {
      expect(run()).toBe(7);
    }
    expect(withCommit).toHaveBeenCalledOnce();
    expect(database.isTransaction).toBe(false);
    expect(database.prepare("SELECT value FROM entries").all()).toEqual(
      refuses ? [] : [{ value: 7 }],
    );
    expect(publication).toHaveBeenCalledTimes(refuses ? 0 : 1);
    expect(rollback).toHaveBeenCalledTimes(refuses ? 1 : 0);
  },
);

it.each([true, "concurrent"] as const)(
  "keeps unguarded SQLite %s writes in autocommit",
  (singleStatement) => {
    using database = new DatabaseSync(":memory:");
    database.exec("CREATE TABLE entries (value INTEGER NOT NULL)");
    const operation = vi.fn(() => {
      expect(database.isTransaction).toBe(false);
      database.prepare("INSERT INTO entries (value) VALUES (?)").run(7);
      return 7;
    });
    expect(runManagedStateTransaction(database, operation, { singleStatement })).toBe(7);
    expect(operation).toHaveBeenCalledOnce();
    expect(database.prepare("SELECT value FROM entries").all()).toEqual([{ value: 7 }]);
  },
);

it("refuses a nested commit guard before running a write it cannot protect", () => {
  using database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE entries (value INTEGER NOT NULL)");
  const insert = vi.fn(() => database.exec("INSERT INTO entries VALUES (1)"));
  runManagedStateTransaction(
    database,
    () => {
      expect(() =>
        runManagedStateTransaction(database, insert, {
          singleStatement: "concurrent",
          withCommit: () => {
            throw new Error("refused");
          },
        }),
      ).toThrow(/nested.*commit guard/i);
      expect(insert).not.toHaveBeenCalled();
    },
    {},
  );
  expect(database.prepare("SELECT value FROM entries").all()).toEqual([]);
});

it("does not forward extra lock options from a legacy guarded statement", () => {
  using anchor = new DatabaseSync(":memory:");
  const runTransaction = vi.fn(() => 7);
  const database = Object.assign(anchor, {
    [Symbol.for("openclaw.postgres-sync-connection")]: true,
    anchor,
    runTransaction,
  });
  const options = {
    singleStatement: true,
    withCommit: (commit: () => void) => commit(),
    concurrent: true,
    sessionId: "unexpected",
  } as const;
  const operation = () => 7;
  expect(runManagedStateTransaction(database, operation, options)).toBe(7);
  expect(runTransaction).toHaveBeenCalledWith(operation, { withCommit: options.withCommit });
});
