import childProcess from "node:child_process";
import { channel } from "node:diagnostics_channel";
// Task-local timing receipts from the real computation workers and Node children.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { threadId } from "node:worker_threads";

const output = process.env.OPENCLAW_PREPARED_STARTUP_TRACE;
const now = () => performance.timeOrigin + performance.now();
function record(name, startMs, fields = {}) {
  if (!output) {
    return;
  }
  try {
    fs.appendFileSync(
      output,
      JSON.stringify({
        name,
        startMs,
        elapsedMs: now() - startMs,
        pid: process.pid,
        parentPid: process.ppid,
        threadId,
        ...fields,
      }) + "\n",
    );
  } catch {
    process.stderr.write("[prepared-startup] observer could not record a subprocess step\n");
  }
}
channel("openclaw.workspace.capture.step").subscribe((event) => {
  const { step, elapsedMs, contentHashCount, memoHitCount, statCount } = event;
  record(step, now() - elapsedMs, { contentHashCount, memoHitCount, statCount });
});
const transactions = new WeakMap();
function sql(database, text, run) {
  const verb = /^\s*(BEGIN|COMMIT|ROLLBACK)\b/iu.exec(text)?.[1]?.toUpperCase();
  if (verb === "BEGIN") {
    transactions.set(database, { startMs: now(), statements: 0 });
  }
  const active = transactions.get(database);
  if (active) {
    active.statements++;
  }
  try {
    return run();
  } finally {
    if (active && (verb === "COMMIT" || verb === "ROLLBACK")) {
      const location = database.location();
      record(
        location?.includes("gateway-state") ? "Gateway DB transaction" : "node DB transaction",
        active.startMs,
        { statements: active.statements, outcome: verb },
      );
      transactions.delete(database);
    }
  }
}
// oxlint-disable-next-line typescript/unbound-method -- Reflect.apply restores each database receiver below.
const prepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (text, ...args) {
  const statement = Reflect.apply(prepare, this, [text, ...args]);
  const run = statement.run.bind(statement);
  statement.run = (...values) => sql(this, text, () => run(...values));
  return statement;
};
// oxlint-disable-next-line typescript/unbound-method -- Reflect.apply restores each database receiver below.
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (text) {
  return sql(this, text, () => Reflect.apply(exec, this, [text]));
};
const spawnSync = childProcess.spawnSync;
childProcess.spawnSync = new Proxy(spawnSync, {
  apply(target, receiver, args) {
    const start = now();
    try {
      return Reflect.apply(target, receiver, args);
    } finally {
      const command = String(args[0]).split(/[\\/]/u).at(-1);
      const verb =
        command === "git"
          ? args[1]?.find(
              (arg, index, argv) =>
                !arg.startsWith("-") && (index === 0 || !["-c", "-C"].includes(argv[index - 1])),
            )
          : undefined;
      record(`child ${command}${verb ? ` ${verb}` : ""}`, start);
    }
  },
});
syncBuiltinESMExports();
