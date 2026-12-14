import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const target = process.env.OPENCLAW_BENCH_INTEGRITY_DB;
if (target && process.argv[1]?.endsWith("/sqlite-integrity.worker.ts")) {
  const prepare = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "prepare").value;
  DatabaseSync.prototype.prepare = function (...args) {
    const statement = Reflect.apply(prepare, this, args);
    if (args[0] === "PRAGMA integrity_check;" && this.location() === target) {
      const all = statement.all.bind(statement);
      statement.all = (...params) => {
        const start = Number(process.hrtime.bigint()) / 1e6;
        const rows = all(...params);
        const end = Number(process.hrtime.bigint()) / 1e6;
        const ok = rows.length === 1 && rows[0].integrity_check === "ok";
        writeFileSync(target + ".scan.json", JSON.stringify({ start, end, ok }), { flag: "wx" });
        return rows;
      };
    }
    return statement;
  };
}
