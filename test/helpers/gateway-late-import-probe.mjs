import fs from "node:fs";
import { createRequire, registerHooks, syncBuiltinESMExports } from "node:module";
import { isMainThread, threadId } from "node:worker_threads";

const log = process.env.OPENCLAW_TEST_LATE_IMPORT_LOG;
if (log) {
  const marker = `${log}.sigterm`;
  const seen = new Set();
  let afterSigterm = false;
  const gateway = isMainThread && process.argv[2] === "gateway";
  if (gateway) {
    process.prependListener("SIGTERM", () => {
      afterSigterm = true;
      fs.writeFileSync(marker, "");
    });
  }
  if (isMainThread) {
    if (process.argv[2] === "update" && process.argv[3] === "plugins") {
      process.env.OPENCLAW_TEST_HOLD_SQLITE_READ = "1";
    } else if (
      process.env.OPENCLAW_TEST_HOLD_SQLITE_READ &&
      process.argv[2] === "--openclaw-sqlite-readonly-child"
    ) {
      fs.writeFileSync(`${log}.plugin-maintenance-read`, "");
      const turn = new Int32Array(new SharedArrayBuffer(4));
      const deadline = Date.now() + 240_000;
      while (!fs.existsSync(marker) && Date.now() < deadline) {
        Atomics.wait(turn, 0, 0, 10);
      }
    }
    const workerThreads = createRequire(import.meta.url)("node:worker_threads");
    const Worker = workerThreads.Worker;
    const self = import.meta.url;
    workerThreads.Worker = class extends Worker {
      constructor(url, options = {}) {
        super(url, {
          ...options,
          execArgv: [...(options.execArgv ?? process.execArgv), "--import", self],
        });
      }
    };
    syncBuiltinESMExports();
  }
  const loadedBeforeSigterm = new Set();
  registerHooks({
    resolve(specifier, context, next) {
      afterSigterm ||= !gateway && fs.existsSync(marker);
      const parent = context.parentURL ?? null;
      const key = JSON.stringify([threadId, parent, specifier]);
      if (afterSigterm && !seen.has(key) && !specifier.startsWith("node:")) {
        const fromLoadedModule = parent !== null && loadedBeforeSigterm.has(parent);
        fs.appendFileSync(
          log,
          `${JSON.stringify([threadId, parent, specifier, fromLoadedModule])}\n`,
        );
      }
      seen.add(key);
      const resolved = next(specifier, context);
      if (!afterSigterm) {
        loadedBeforeSigterm.add(resolved.url);
      }
      return resolved;
    },
  });
}
