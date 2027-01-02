import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once, on } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { checkConfig, savedConfig, startFixture } from "./remote-connection-fixture.mjs";

const visible = { nativeConnectAuth: true, gatewayMatches: true, cleanUrl: true };
const previous = "first-fixture-value";
const rotated = "second-fixture-value";

test("bad arguments fail before desktop setup or profile creation", () => {
  const cli = join(import.meta.dirname, "remote-connection-smoke.mjs");
  const help = spawnSync(process.execPath, [cli, "--help"], { encoding: "utf8", timeout: 10000 });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--artifacts-dir DIR/u);
  for (const flags of [[], ["--source", "other"], ["--credential", "other"], ["--driver"]]) {
    const invalid = spawnSync(
      process.execPath,
      [cli, process.execPath, ...(flags.length ? ["--artifacts-dir", ".", ...flags] : [])],
      { encoding: "utf8", timeout: 10000 },
    );
    assert.equal(invalid.status, 2);
    assert.match(invalid.stderr, /Usage: /u);
    assert.equal(invalid.stdout, "");
  }
});

test("missing desktop prerequisites are usage errors", () => {
  const invalid = spawnSync(
    process.execPath,
    [
      join(import.meta.dirname, "remote-connection-smoke.mjs"),
      process.execPath,
      "--artifacts-dir",
      ".",
    ],
    { env: {}, encoding: "utf8", timeout: 10000 },
  );
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /FAIL: Run (?:inside xvfb-run|as a non-root user)/u);
  assert.equal(invalid.stdout, "");
});

async function setup(t, source = "file", credential = "token") {
  const root = mkdtempSync(join(tmpdir(), "reconnect-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = await startFixture();
  t.after(() => fixture.close());
  const configPath = join(root, "openclaw.json");
  const original = savedConfig(source, credential, fixture.url);
  writeFileSync(configPath, JSON.stringify(original));
  const launch = fixture.start({
    source,
    credential,
    original,
    configPath,
    label: "after",
    phase: "rotated",
    values: [previous, rotated],
  });
  const http = fixture.url.replace(/^ws:/u, "http:");
  const page = async () => {
    const response = await fetch(http);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.ok(html.includes("page: " + launch.page));
    assert.ok(!html.includes(rotated) && !html.includes(previous));
  };
  await page();
  const post = (changes = {}) =>
    fetch(http + "verify", {
      method: "POST",
      body: JSON.stringify({ phase: "rotated", page: launch.page, ...visible, ...changes }),
    });
  return { fixture, launch, page, post, configPath, original };
}

async function client(fixture) {
  const socket = new WebSocket(fixture.url);
  const messages = on(socket, "message", { close: ["close"] });
  const receive = async () => JSON.parse((await messages.next()).value[0].toString());
  const send = (method, params = {}) =>
    socket.send(JSON.stringify({ type: "req", id: method, method, params }));
  assert.equal((await receive()).event, "connect.challenge");
  return { socket, send, receive };
}

async function startup(fixture, credential) {
  const peer = await client(fixture);
  peer.send("connect", { role: "operator", auth: { [credential]: rotated } });
  const hello = (await peer.receive()).payload;
  assert.equal(hello.protocol, 4);
  assert.equal(hello.auth.method, credential);
  peer.send("agents.list");
  assert.equal((await peer.receive()).payload.defaultId, "main");
  peer.send("config.get");
  assert.equal((await peer.receive()).event, "config.changed");
  assert.equal((await peer.receive()).id, "config.get");
  return peer;
}

for (const [source, credential] of [
  ["file", "token"],
  ["env", "password"],
]) {
  test(
    source + " needs the installed session's refresh and a live page",
    { timeout: 10000 },
    async (t) => {
      const { fixture, launch, page, post } = await setup(t, source, credential);
      const peer = await startup(fixture, credential);
      assert.equal(launch.matched, null);
      peer.send("config.get");
      assert.equal((await peer.receive()).id, "config.get");
      const report = await (await post()).json();
      assert.equal(report.passed, true);
      assert.equal(report.heading, "PASS: rotated reconnect (page 1)");
      assert.equal(Object.values(report.checks).filter(Boolean).length, 7);
      assert.ok(!JSON.stringify(report).includes(rotated));
      const first = launch.result;
      assert.ok(launch.current(first));
      await page();
      assert.ok(!launch.current(first));
      assert.equal((await post({ page: 1 })).status, 410);
      assert.equal((await post({ phase: "initial" })).status, 400);
      assert.equal((await (await post()).json()).page, 2);
      const serverClosed = once(launch.ready, "close");
      peer.socket.close();
      await serverClosed;
      assert.equal(launch.matched, null);
      assert.ok(!launch.current(launch.result));
    },
  );
}

test(
  "a stale value after a passing page invalidates capture and survives reload",
  { timeout: 10000 },
  async (t) => {
    const { fixture, launch, page, post } = await setup(t);
    const peer = await startup(fixture, "token");
    peer.send("config.get");
    await peer.receive();
    assert.ok((await (await post()).json()).passed);
    const rejected = await client(fixture);
    const failed = once(launch, "change");
    rejected.send("connect", { role: "operator", auth: { token: previous } });
    await failed;
    assert.ok(!launch.current(launch.result));
    await page();
    const report = await (await post()).json();
    assert.equal(report.code, "NATIVE_AUTH_MISMATCH");
    assert.equal(report.first_failure.checks.credential_matches, false);
    assert.ok(!JSON.stringify(report).includes(previous));
  },
);

test(
  "missing refresh, stale page, and dashboard failures do not become a pass",
  { timeout: 10000 },
  async (t) => {
    const { fixture, launch, page, post } = await setup(t);
    const peer = await startup(fixture, "token");
    const closed = once(peer.socket, "close");
    peer.socket.close();
    await closed;
    assert.equal(launch.matched, null);
    assert.equal(launch.verifyPage(visible).code, "NATIVE_STARTUP_TIMEOUT");
    await page();
    const replacement = await startup(fixture, "token");
    replacement.send("config.get");
    await replacement.receive();
    const report = await (await post({ cleanUrl: false })).json();
    assert.equal(report.page_code, "DASHBOARD_MISMATCH");
    assert.equal(report.first_failure.code, "NATIVE_STARTUP_TIMEOUT");
    assert.equal(report.passed, false);
  },
);

test("report separates unreadable, replaced, persisted and otherwise changed configuration", async (t) => {
  const { launch, configPath, original } = await setup(t);
  const expected = {
    reference_retained: true,
    resolved_bytes_absent: true,
    config_unchanged: true,
  };
  assert.deepEqual(checkConfig(launch), expected);
  for (const raw of [previous, rotated]) {
    writeFileSync(configPath, JSON.stringify({ ...original, extra: raw }));
    assert.deepEqual(checkConfig(launch), {
      ...expected,
      resolved_bytes_absent: false,
      config_unchanged: false,
    });
  }
  writeFileSync(configPath, JSON.stringify({ ...original, extra: 1 }));
  assert.deepEqual(checkConfig(launch), { ...expected, config_unchanged: false });
  writeFileSync(configPath, "{}");
  assert.deepEqual(checkConfig(launch), {
    ...expected,
    reference_retained: false,
    config_unchanged: false,
  });
  writeFileSync(configPath, "<unreadable>");
  assert.equal(checkConfig(launch), null);
});

test(
  "oversized pages and socket frames fail without leaving a ready client",
  { timeout: 10000 },
  async (t) => {
    const { fixture, launch, post } = await setup(t);
    assert.equal((await post({ padding: ".".repeat(8193) })).status, 400);
    const peer = await client(fixture);
    const closed = once(peer.socket, "close");
    peer.send("connect", { padding: ".".repeat(65536) });
    await closed;
    assert.equal(launch.ready, null);
  },
);
