import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const target = process.env.OPENCLAW_BENCH_INTEGRITY_DB;
if (target && process.argv[1]?.endsWith("/sqlite-integrity.worker.ts")) {
  // oxlint-disable-next-line typescript/unbound-method -- The probe forwards the original receiver with .call.
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql) {
    const statement = prepare.call(this, sql);
    if (sql === "PRAGMA integrity_check;" && this.location() === target) {
      const all = statement.all.bind(statement);
      statement.all = (...args) => {
        const start = Number(process.hrtime.bigint()) / 1e6;
        const rows = all(...args);
        const end = Number(process.hrtime.bigint()) / 1e6;
        const ok = rows.length === 1 && rows[0].integrity_check === "ok";
        writeFileSync(target + ".scan.json", JSON.stringify({ start, end, ok }), { flag: "wx" });
        return rows;
      };
    }
    return statement;
  };
}
