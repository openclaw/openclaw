import { getEnvironmentData, setEnvironmentData } from "node:worker_threads";

const key = "openclaw.test.sqliteWorkerFault";
const { entry, enabled: buffer, observed: observedBuffer, rules } = getEnvironmentData(key);
setEnvironmentData(key, undefined);
if (process.versions.bun) {
  const { ensureSqliteLibrarySelected } = await import("../../src/infra/bun-sqlite-library.ts");
  ensureSqliteLibrarySelected();
}
const { DatabaseSync, StatementSync } = await import("node:sqlite");
const enabled = new Int32Array(buffer);
const observed = observedBuffer ? new Int32Array(observedBuffer) : undefined;
const afterCommit = new WeakMap();
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (sql) {
  const result = Reflect.apply(exec, this, [sql]);
  const index = afterCommit.get(this);
  if (index !== undefined && /^\s*commit\s*;?\s*$/iu.test(sql)) {
    afterCommit.delete(this);
    Atomics.store(enabled, index, 0);
    if (observed) {
      Atomics.store(observed, index, 2);
    }
    process.exit(1);
  }
  if (/^\s*rollback\b/iu.test(sql)) {
    afterCommit.delete(this);
  }
  return result;
};
const statements = new WeakMap();
const prepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (sql) {
  const statement = prepare.call(this, sql);
  statements.set(statement, {
    database: this,
    sql: sql.trimStart().toLowerCase().replaceAll('"', ""),
  });
  return statement;
};
const faults = rules.map((rule) =>
  Object.assign({}, rule, { match: new RegExp(rule.pattern, rule.flags) }),
);
function install(statement, args) {
  const prepared = statements.get(statement);
  if (!prepared) {
    return () => {};
  }
  const selected = faults.filter((fault, index) => {
    const supplied = new Set(
      args.flatMap((value) =>
        value && typeof value === "object" && !ArrayBuffer.isView(value)
          ? Object.values(value)
          : [value],
      ),
    );
    const parametersMatch =
      !fault.parametersInclude || fault.parametersInclude.every((value) => supplied.has(value));
    if (!Atomics.load(enabled, index) || !fault.match.test(prepared.sql) || !parametersMatch) {
      return false;
    }
    if ("exitAfterCommit" in fault) {
      afterCommit.set(prepared.database, index);
      return false;
    }
    if ("exitOnMatch" in fault) {
      if (Atomics.sub(enabled, index, 1) === 1) {
        if (observed) {
          Atomics.store(observed, index, 1);
        }
        process.exit(1);
      }
      return false;
    }
    return true;
  });
  // TEMP triggers affect the actual write without invalidating the admitted main schema.
  for (const fault of selected) {
    prepared.database.exec(fault.sql);
  }
  return () => {
    for (const fault of selected.toReversed()) {
      prepared.database.exec(`DROP TRIGGER temp.${fault.name}`);
    }
  };
}
for (const method of ["run", "get", "all"]) {
  const original = StatementSync.prototype[method];
  StatementSync.prototype[method] = function (...args) {
    const restore = install(this, args);
    try {
      return Reflect.apply(original, this, args);
    } finally {
      restore();
    }
  };
}
const iterate = StatementSync.prototype.iterate;
StatementSync.prototype.iterate = function* (...args) {
  const restore = install(this, args);
  try {
    const iterator = Reflect.apply(iterate, this, args);
    try {
      yield* iterator;
    } finally {
      // yield* does not close its delegate when next() throws; reset the native statement.
      iterator.return?.();
    }
  } finally {
    restore();
  }
};
await import(entry);
