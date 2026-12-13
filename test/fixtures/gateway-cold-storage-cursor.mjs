import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { isMainThread } from "node:worker_threads";

const fixture = process.env.GATEWAY_COLD_STORAGE_FIXTURE_DIR;
if (fixture) {
  const flag = (name) => path.join(fixture, name);
  const archiveWrites = new WeakMap();
  const selections = new WeakMap();
  let pausedTransaction;
  const exec = DatabaseSync.prototype.exec;
  const prepare = DatabaseSync.prototype.prepare;
  const run = StatementSync.prototype.run;
  const all = StatementSync.prototype.all;
  const writeFile = fs.writeFileSync;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const waitForFlag = (name) => {
    const deadline = Date.now() + 30_000;
    while (!fs.existsSync(flag(name)) && Date.now() < deadline) {
      Atomics.wait(wait, 0, 0, 10);
    }
  };
  DatabaseSync.prototype.exec = function (sql) {
    const result = exec.call(this, sql);
    if (this === pausedTransaction && !this.isTransaction) {
      pausedTransaction = undefined;
      if (/^ROLLBACK\b/i.test(sql)) {
        writeFile(flag("rolled-back"), "");
      }
    }
    return result;
  };
  DatabaseSync.prototype.prepare = function (sql) {
    const statement = prepare.call(this, sql);
    if (
      process.env.GATEWAY_COLD_STORAGE_FIXTURE_SELECTION === "1" &&
      /from "session_windows" as "window" left join "session_transcript_cold_archives"/i.test(
        sql,
      ) &&
      this.location()?.endsWith("openclaw-agent.sqlite")
    ) {
      selections.set(statement, this);
    }
    if (
      !isMainThread &&
      /insert into "session_transcript_cold_archive(?:s|_chunks)"/i.test(sql) &&
      this.location()?.endsWith("openclaw-agent.sqlite")
    ) {
      archiveWrites.set(statement, this);
    }
    return statement;
  };
  StatementSync.prototype.all = function (...args) {
    const database = selections.get(this);
    if (database && !fs.existsSync(flag("selection-entered"))) {
      writeFile(flag("selection-entered"), String(process.pid));
      prepare
        .call(
          database,
          "WITH RECURSIVE counter(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM counter WHERE n < 80000000) SELECT sum(n) FROM counter",
        )
        .get();
      writeFile(flag("selection-returned"), "");
    }
    return all.apply(this, args);
  };
  StatementSync.prototype.run = function (...args) {
    const result = run.apply(this, args);
    const database = archiveWrites.get(this);
    if (database?.isTransaction && !fs.existsSync(flag("entered"))) {
      pausedTransaction = database;
      writeFile(flag("entered"), "");
      waitForFlag("release");
    } else if (database && database === pausedTransaction) {
      writeFile(flag("continued"), "");
    }
    return result;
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
