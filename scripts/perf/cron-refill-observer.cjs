const { appendFileSync } = require("node:fs");
const { DatabaseSync, StatementSync } = require("node:sqlite");
const trace = process.env.OPENCLAW_CRON_REFILL_TRACE;

if (trace) {
  const dbFor = new WeakMap();
  const tx = new WeakMap();
  const { exec, prepare } = DatabaseSync.prototype;
  const { all, run } = StatementSync.prototype;
  DatabaseSync.prototype.prepare = function (...args) {
    const stmt = Reflect.apply(prepare, this, args);
    dbFor.set(stmt, this);
    return stmt;
  };
  DatabaseSync.prototype.exec = function (sql) {
    const result = exec.call(this, sql);
    if (sql.startsWith("BEGIN")) {
      tx.set(this, { begin: performance.now(), rows: [], events: [] });
    } else if (sql === "COMMIT" || sql === "ROLLBACK") {
      const data = tx.get(this);
      tx.delete(this);
      if (sql === "COMMIT" && data?.events.length) {
        const end = performance.now();
        data.at = performance.timeOrigin + end;
        data.writeMs = end - data.begin;
        appendFileSync(trace, JSON.stringify(data) + "\n");
      }
    }
    return result;
  };
  StatementSync.prototype.all = function (...args) {
    const rows = Reflect.apply(all, this, args);
    const data = tx.get(dbFor.get(this));
    if (
      data &&
      this.sourceSQL.includes('from "cron_run_receipts"') &&
      this.sourceSQL.includes('order by "started_at_ms"')
    ) {
      data.receipts = rows.length;
    }
    if (
      data &&
      this.sourceSQL.includes('as "cron_rows"') &&
      this.sourceSQL.includes('"job_json"')
    ) {
      data.rows.push(rows.length);
    }
    return rows;
  };
  StatementSync.prototype.run = function (...args) {
    const result = Reflect.apply(run, this, args);
    const data = tx.get(dbFor.get(this));
    const id = args.at(-1);
    if (
      data &&
      result.changes &&
      typeof id === "string" &&
      id.startsWith("refill-") &&
      this.sourceSQL.startsWith('update "cron_jobs" set "state_json"')
    ) {
      const state = JSON.parse(args[0]);
      if (state.queuedAtMs === undefined) {
        const action =
          state.runningAtMs !== undefined
            ? state.conditionCheckReceiptId
              ? "check"
              : "run"
            : state.triggerState?.checked === true
              ? "checked"
              : state.lastRunStatus;
        data.events.push({ id, action });
      }
    }
    return result;
  };
}
