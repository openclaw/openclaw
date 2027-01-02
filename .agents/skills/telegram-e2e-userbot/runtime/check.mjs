import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { openTelegramClient } from "../scripts/telegram-client.mjs";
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
    const client = openTelegramClient();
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

test(
  "renewable proof authority stops an open client permanently at the next request",
  {
    skip: process.platform !== "linux",
    timeout: 10_000,
  },
  async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "telegram-authority-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const file = join(cwd, "deadline");
    const publish = (deadline) => {
      writeFileSync(file + ".pending", String(deadline), { mode: 0o600 });
      renameSync(file + ".pending", file);
    };
    const env = {
      TELEGRAM_PROOF_PARENT_PID: String(process.ppid),
      TELEGRAM_PROOF_AUTHORITY_FILE: file,
    };
    assert.throws(() => openTelegramClient({ env }), /authority expired/u);
    publish(Date.now() + 15_000);
    const client = openTelegramClient({ env });
    const version = () => client.invoke({ _: "getOption", name: "version" });
    try {
      assert.equal(
        (await version()).value,
        require("./node_modules/prebuilt-tdlib").getTdlibInfo().version,
      );
      assert.equal(client.requestCount, 1);
      publish(Date.now() + 30_000);
      await version();
      assert.equal(client.requestCount, 2);
      for (const expires of [Date.now() - 1, Date.now() + 30_000]) {
        publish(expires);
        assert.throws(version, /authority expired/u);
        assert.equal(client.requestCount, 2);
      }
    } finally {
      await client.close();
    }
  },
);
