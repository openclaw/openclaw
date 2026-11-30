import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

const [root, phase] = process.argv.slice(2);
const included = path.join(root, "included");
fs.mkdirSync(included);
fs.writeFileSync(
  path.join(included, "seed.test.mjs"),
  "import {it} from 'vitest'; it('seed',()=>{});",
);
const readdir = fs.readdir;
const created = Promise.withResolvers();
const during = path.join(included, "during.test.mjs");
function addFailingTest() {
  fs.writeFileSync(
    during,
    "import {it,expect} from 'vitest'; it('during scan',()=>expect(2).toBe(1));",
  );
  created.resolve();
}
let watcher;
let held = false;
let timer;
fs.readdir = function (dir, ...args) {
  const [options, callback] = args;
  if (!held && typeof dir === "string" && path.resolve(dir) === included) {
    // Chokidar requests names; the test glob requests Dirents.
    if (phase === "watcher scan" && options?.withFileTypes === false) {
      held = true;
      timer = setTimeout(() => {
        addFailingTest();
        readdir.call(this, dir, options, callback);
      }, 1000);
      return;
    }
    if (phase === "test glob" && watcher && options?.withFileTypes) {
      held = true;
      return readdir.call(this, dir, options, (err, entries) => {
        if (err) {
          return callback(err);
        }
        const onAdd = (file) => {
          if (path.resolve(file) !== during) {
            return;
          }
          watcher.off("add", onAdd);
          callback(null, entries);
        };
        watcher.on("add", onAdd);
        addFailingTest();
      });
    }
  }
  return readdir.call(this, dir, ...args);
};
syncBuiltinESMExports();

const { createVitest } = await import("vitest/node");
const ctx = await createVitest(
  {
    root,
    config: false,
    watch: true,
    reporters: [],
    maxWorkers: 1,
    include: ["included/*.test.mjs"],
  },
  { server: { watch: { usePolling: true } } },
);
try {
  watcher = ctx.vite.watcher;
  const { testModules } = await ctx.start();
  await created.promise;
  assert.deepEqual(testModules.map((m) => [path.basename(m.moduleId), m.state()]).toSorted(), [
    ["during.test.mjs", "failed"],
    ["seed.test.mjs", "passed"],
  ]);
  process.exitCode = 0; // Only the expected failing test makes the probe pass.
} finally {
  clearTimeout(timer);
  fs.readdir = readdir;
  syncBuiltinESMExports();
  await ctx.close();
}
