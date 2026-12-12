import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { isMainThread } from "node:worker_threads";

const fixture = process.env.GATEWAY_COLD_STORAGE_FIXTURE_DIR;
if (fixture) {
  const flag = (name) => path.join(fixture, name);
  const transactions = new WeakSet();
  const cursors = new WeakMap();
  let pausedTransaction;
  const exec = DatabaseSync.prototype.exec;
  const prepare = DatabaseSync.prototype.prepare;
  const iterate = StatementSync.prototype.iterate;
  const writeFile = fs.writeFileSync;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  DatabaseSync.prototype.exec = function (sql) {
    const result = exec.call(this, sql);
    if (!isMainThread && this.location()?.endsWith("openclaw-agent.sqlite")) {
      if (/^BEGIN IMMEDIATE\b/i.test(sql)) {
        transactions.add(this);
      } else if (!this.isTransaction) {
        transactions.delete(this);
        if (this === pausedTransaction) {
          pausedTransaction = undefined;
          if (/^ROLLBACK\b/i.test(sql)) {
            writeFile(flag("rolled-back"), "");
          }
        }
      }
    }
    return result;
  };
  DatabaseSync.prototype.prepare = function (sql) {
    const statement = prepare.call(this, sql);
    if (transactions.has(this) && /has_optional_references.*from "session_nodes"/i.test(sql)) {
      cursors.set(statement, this);
    }
    return statement;
  };
  StatementSync.prototype.iterate = function (...args) {
    const cursor = iterate.apply(this, args);
    const database = cursors.get(this);
    if (!database || fs.existsSync(flag("entered"))) {
      return cursor;
    }
    const next = cursor.next.bind(cursor);
    let first = true;
    cursor.next = () => {
      if (!first) {
        writeFile(flag("continued"), "");
        return next();
      }
      first = false;
      const row = next();
      if (!row.done) {
        pausedTransaction = database;
        writeFile(flag("entered"), "");
        const deadline = Date.now() + 30_000;
        while (!fs.existsSync(flag("release")) && Date.now() < deadline) {
          Atomics.wait(wait, 0, 0, 10);
        }
      }
      return row;
    };
    return cursor;
  };
  fs.writeFileSync = function (file, ...args) {
    const result = writeFile.call(this, file, ...args);
    if (
      typeof file === "string" &&
      file.endsWith(".sqlite.seal") &&
      fs.existsSync(flag("release"))
    ) {
      writeFile(flag(path.basename(file)), "");
    }
    return result;
  };
}
