import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const cli = fileURLToPath(new URL("../scripts/telegram-tdlib.mjs", import.meta.url));

test("the offline probe uses the trusted skill package from another working directory", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "telegram-tdlib-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const options = {
    cwd,
    encoding: "utf8",
    env: { HOME: cwd, TELEGRAM_USER_DRIVER_TDLIB_PATH: join(cwd, "unrelated-library") },
    timeout: 10000,
  };
  const result = spawnSync(process.execPath, [cli, "--json"], options);
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr);
  const tdlib = require("./node_modules/prebuilt-tdlib");
  assert.deepEqual(JSON.parse(result.stdout), {
    path: tdlib.getTdjson(),
    version: tdlib.getTdlibInfo().version,
  });

  const invalid = spawnSync(process.execPath, [cli, "--json", "extra"], options);
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stdout, "");
});
