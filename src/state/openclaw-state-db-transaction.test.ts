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
