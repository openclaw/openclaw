import { channel } from "node:diagnostics_channel";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync, StatementSync } from "node:sqlite";
import workerThreads from "node:worker_threads";
const output = process.env.OPENCLAW_TURN_TRACE;
if (output) {
  const traceArtifacts = new URL(import.meta.url).searchParams.get("artifacts") === "1";
  const record = (value) =>
    fs.appendFileSync(
      output,
      JSON.stringify({ ...value, at: performance.timeOrigin + performance.now() }) + "\n",
    );
  const traceTranscriptRange = (iterator, sql) => {
    if (
      !sql.includes('from "session_transcript_active_events" as "active"') ||
      !sql.includes('"active"."message_position" >=') ||
      !sql.includes('"event"."event_json"')
    ) {
      return;
    }
    let payloadRows = 0;
    let metadataRows = 0;
    let reported = false;
    const finish = () => {
      if (!reported) {
        reported = true;
        record({
          source: "native",
          transcriptRows: payloadRows,
          metadataRows,
          threadId: workerThreads.threadId,
        });
      }
    };
    const next = iterator.next;
    const close = iterator.return;
    iterator.next = function (...args) {
      const result = Reflect.apply(next, this, args);
      if (result.done) {
        finish();
      } else if (result.value.event_json != null || result.value.event_zstd != null) {
        payloadRows++;
      } else {
        metadataRows++;
      }
      return result;
    };
    // The cursor check stops after the first metadata row.
    iterator.return = function (...args) {
      try {
        return Reflect.apply(close, this, args);
      } finally {
        finish();
      }
    };
  };
  const observeSqlite = (sql, run) => {
    try {
      return run();
    } finally {
      record({
        engine: "sqlite",
        source: "native",
        threadId: workerThreads.threadId,
        sql,
      });
    }
  };
  for (const [prototype, methods] of [
    [StatementSync.prototype, ["all", "get", "run", "iterate"]],
    [DatabaseSync.prototype, ["exec"]],
  ]) {
    for (const method of methods) {
      prototype[method] = new Proxy(prototype[method], {
        apply(target, receiver, args) {
          if (method !== "iterate") {
            return observeSqlite(method === "exec" ? args[0] : receiver.sourceSQL, () =>
              Reflect.apply(target, receiver, args),
            );
          }
          const iterator = Reflect.apply(target, receiver, args);
          const next = iterator.next;
          let counted = false;
          iterator.next = function (...nextArgs) {
            const step = () => Reflect.apply(next, this, nextArgs);
            if (counted) {
              return step();
            }
            counted = true;
            return observeSqlite(receiver.sourceSQL, step);
          };
          if (traceArtifacts) {
            traceTranscriptRange(iterator, receiver.sourceSQL);
          }
          return iterator;
        },
      });
    }
  }
  const OriginalWorker = workerThreads.Worker;
  workerThreads.Worker = class extends OriginalWorker {
    constructor(filename, options = {}) {
      const execArgv = options.execArgv ?? process.execArgv;
      super(filename, {
        ...options,
        execArgv: execArgv.includes(import.meta.url)
          ? execArgv
          : [...execArgv, "--import", import.meta.url],
      });
    }
  };
  syncBuiltinESMExports();
  channel("openclaw.database.statement").subscribe((value) => {
    record({ ...value, source: "diagnostic" });
  });
}
