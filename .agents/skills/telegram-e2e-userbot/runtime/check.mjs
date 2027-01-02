import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { recordSelectedChat } from "../scripts/telegram-recorder.mjs";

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

test(
  "the prepared TDLib client ends a recording on close before authorization",
  { timeout: 15_000 },
  async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "telegram-recorder-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const tdlib = require("./node_modules/prebuilt-tdlib");
    const tdl = require("./node_modules/tdl");
    tdl.configure({ tdjson: tdlib.getTdjson(), useOldTdjsonInterface: true, verbosityLevel: 0 });
    const client = tdl.createBareClient();
    const updates = client.iterUpdates();
    const recording = recordSelectedChat({
      client,
      chatId: 7,
      seconds: 10,
      recordPath: join(cwd, "events.ndjson"),
    });
    try {
      const state = await client.invoke({ _: "getAuthorizationState" });
      assert.equal(state._, "authorizationStateWaitTdlibParameters");
      assert.equal((await updates.next()).done, false);
    } finally {
      await updates.return();
      await client.close();
    }
    const result = await recording;
    assert.equal(client.isClosed(), true);
    assert.equal(result.recordingComplete, false);
    assert.match(result.recordingError, /TDLib closed/u);
    assert.deepEqual(result.sentMessageIds, []);
    assert.deepEqual(result.timeline, []);
  },
);
