import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import {
  probeTelegramRuntime,
  spawnTelegramRecorder,
  telegramProofChild,
} from "../../scripts/mantis/telegram-proof-child.mts";

const skill = resolve(".agents/skills/telegram-e2e-userbot/scripts");
const linux = { skip: process.platform !== "linux", timeout: 20_000 };

test(
  "Mantis launches the prepared TDLib probe and enforces renewable authority at the native request",
  linux,
  async (t) => {
    const { stdout } = await probeTelegramRuntime(skill);
    const { version, path } = JSON.parse(stdout);
    assert.ok(version && path);
    const home = mkdtempSync(join(tmpdir(), "telegram-proof-child-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const authority = join(home, "review-deadline");
    const publish = (deadline) => {
      writeFileSync(authority + ".new", String(deadline), { mode: 0o600 });
      renameSync(authority + ".new", authority);
    };
    publish(Date.now() + 15_000);
    // Only the harmless local version request reaches the production TdClient.
    // Its request counter advances immediately before the native send.
    const program = `
import os, runpy, sys
driver = runpy.run_path(sys.argv[1], run_name="offline_test")
client = driver["TdClient"]({})
try:
    print("ready", os.getppid(), flush=True)
    for line in sys.stdin:
        assert line.strip() == "version"
        try:
            value = client.request({"@type":"getOption","name":"version"}, timeout=3)["value"]
        except driver["DriverError"] as error:
            value = str(error)
        print(client.extra, value, flush=True)
finally:
    client.destroy()
`;
    const env = {
      HOME: home,
      PATH: process.env.PATH,
      TELEGRAM_PROOF_AUTHORITY_FILE: authority,
      TELEGRAM_USER_DRIVER_TDLIB_PATH: path,
      PYTHONDONTWRITEBYTECODE: "1",
    };
    const child = spawn(
      ...telegramProofChild("python3", ["-IB", "-c", program, join(skill, "user-driver.py")], {
        env,
        timeout: 10_000,
      }),
    );
    const closed = once(child, "close");
    // Always close our own stdin. A pending readline in either process otherwise
    // keeps the cold fixture alive after its last response.
    t.after(async () => {
      child.stdin.end();
      await closed;
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    assert.equal((await lines.next()).value, `ready ${process.pid}`);
    async function versionAfter(deadline) {
      publish(deadline);
      child.stdin.write("version\n");
      return (await lines.next()).value;
    }
    assert.equal(await versionAfter(Date.now() + 15_000), `1 ${version}`);
    assert.equal(await versionAfter(Date.now() + 20_000), `2 ${version}`);
    assert.equal(await versionAfter(Date.now() - 1), "2 Trusted review authority expired.");
    assert.equal(await versionAfter(Date.now() + 20_000), "2 Trusted review authority expired.");
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
  },
);

test(
  "the actual Mantis recorder rejects an expired action deadline before publishing readiness",
  linux,
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "telegram-proof-recorder-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const ready = join(home, "ready.json"),
      tape = join(home, "events.ndjson"),
      summary = join(home, "summary.json");
    const recorder = spawnTelegramRecorder(
      skill,
      [
        "--scenario",
        join(home, "unused-scenario.json"),
        "--proof-dm-peer",
        "--ready-file",
        ready,
        "--record",
        tape,
        "--output",
        summary,
        "--seconds",
        "1",
      ],
      Date.now() - 1,
      { HOME: home, PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: "1" },
      AbortSignal.timeout(10_000),
    );
    let error = "";
    recorder.stderr.setEncoding("utf8").on("data", (chunk) => {
      error += chunk;
    });
    assert.deepEqual(await once(recorder, "close"), [1, null]);
    assert.match(error, /Trusted proof owner is no longer active/u);
    for (const file of [ready, tape, summary]) {
      assert.equal(existsSync(file), false);
    }
  },
);
