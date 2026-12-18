import fs from "node:fs";
import path from "node:path";
import { withRuntimePreload } from "./runtime-preload.js";

export function writePrivateUpdateHandoffChildGuard(databasePath: string, directory: string) {
  const guard = path.join(directory, "private-handoff-guard.cjs");
  fs.writeFileSync(
    guard,
    `const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { fileURLToPath, pathToFileURL } = require("node:url");
const { syncBuiltinESMExports } = require("node:module");
const sqlite = require("node:sqlite");
const expected = ${JSON.stringify(databasePath)};
const root = ${JSON.stringify(fs.realpathSync(path.dirname(directory)))};
Object.assign(process.env, { TMPDIR: root, TMP: root, TEMP: root });
const relativePath = (from, to) => path.relative(path.toNamespacedPath(from), path.toNamespacedPath(to));
const original = sqlite.DatabaseSync;
sqlite.DatabaseSync = new Proxy(original, {
  construct(target, args, newTarget) {
    const input = String(args[0]);
    let location = input;
    if (input.startsWith("file:")) {
      const queryAt = input.indexOf("?");
      const pathname = queryAt < 0 ? input : input.slice(0, queryAt);
      const query = queryAt < 0 ? "" : input.slice(queryAt);
      assert(["", "?mode=rw", "?mode=ro&immutable=1", "?mode=ro&readonly_shm=1"].includes(query), "Unexpected SQLite URI options");
      location = process.platform === "win32" ? decodeURIComponent(pathname.slice(5)) : fileURLToPath(pathname);
      const canonical = process.platform === "win32"
        ? "file:" + encodeURIComponent(path.toNamespacedPath(path.resolve(location)))
        : pathToFileURL(path.resolve(location)).href;
      assert.equal(pathname, canonical, "Non-canonical SQLite URI refused");
    }
    if (location !== ":memory:") {
      assert(!location.replaceAll(path.sep, "/").split("/").includes(".."), "SQLite parent traversal refused");
      const absolute = path.resolve(location);
      let ancestor = absolute;
      let entry = fs.lstatSync(ancestor, { throwIfNoEntry: false });
      while (!entry) {
        ancestor = path.dirname(ancestor);
        entry = fs.lstatSync(ancestor, { throwIfNoEntry: false });
      }
      assert(!entry.isSymbolicLink() || fs.existsSync(ancestor), "Dangling SQLite alias refused");
      const physical = fs.realpathSync(ancestor);
      const relative = relativePath(root, absolute);
      const physicalRelative = relativePath(root, physical);
      const within = (value) => !path.isAbsolute(value) && value !== ".." && !value.startsWith(".." + path.sep);
      assert(relative !== "" && within(relative), "SQLite must stay in its owned fixture: " + JSON.stringify({ database: relative, temporaryRoot: relativePath(root, process.env.TMPDIR || process.env.TMP || process.env.TEMP || process.cwd()), stateRoot: process.env.OPENCLAW_STATE_DIR ? relativePath(root, process.env.OPENCLAW_STATE_DIR) : null }));
      assert(within(physicalRelative), "SQLite alias escaped its owned fixture");
    }
    if (path.basename(location) === "managed-update-handoffs.sqlite") {
      assert.equal(relativePath(expected, path.resolve(location)), "");
      assert.equal(relativePath(path.dirname(expected), fs.realpathSync(path.dirname(location))), "");
      if (fs.existsSync(location)) assert.equal(relativePath(expected, fs.realpathSync(location)), "");
    }
    return Reflect.construct(target, args, newTarget);
  },
});
syncBuiltinESMExports();
globalThis[Symbol.for("openclaw.test.privateHandoffGuard")] = expected;\n`,
    { mode: 0o600 },
  );
  return (env: NodeJS.ProcessEnv) =>
    withRuntimePreload({ ...env, OPENCLAW_TEST_PRIVATE_HANDOFF_PATH: databasePath }, guard);
}
