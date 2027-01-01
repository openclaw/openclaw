#!/usr/bin/env node
// Usage: node scripts/perf/dispatcher-retention-gateway.mjs CHECKOUT LABEL OUTPUT_DIR [EXPECTED_ALIVE]
// Build each checkout with pnpm build:runtime and use this same probe for both.
// The default is zero. Pass 16 only to record the known leaking baseline.
// Keep the output private: the heap snapshot and log contain process data.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { constants } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stopProcessGroup } from "../e2e/lib/stop-process-group.mjs";
import { listenOnLoopback } from "../lib/loopback-listen.ts";

async function run() {
  const [checkout, label, output, expected = "0", ...extra] = process.argv.slice(2);
  if (!checkout || !label || !output || extra.length || !["0", "16"].includes(expected)) {
    throw new Error("usage: dispatcher-retention-gateway.mjs CHECKOUT LABEL OUTPUT_DIR [0|16]");
  }
  assert.notEqual(process.platform, "win32", "This proof requires POSIX process groups");
  const root = realpathSync(checkout);
  mkdirSync(output, { recursive: true });
  const out = realpathSync(output);
  const result = path.join(out, `${label}-gateway.json`);
  assert.ok(!existsSync(result), `Measurement already exists: ${result}`);
  const state = path.join(out, `${label}-state`);
  mkdirSync(state, { recursive: true });
  const config = path.join(state, "openclaw.json");
  writeFileSync(
    config,
    JSON.stringify({
      browser: { enabled: false },
      update: { checkOnStart: false },
      discovery: { mdns: { mode: "off" } },
      gateway: {
        mode: "local",
        bind: "loopback",
        auth: { mode: "none" },
        controlUi: { enabled: false },
        tailscale: { mode: "off" },
      },
      plugins: { enabled: false },
      cron: { enabled: false },
    }),
  );

  const server = createServer();
  await listenOnLoopback(server);
  const { port } = server.address();
  await server[Symbol.asyncDispose]();
  const entry = path.join(root, "dist/entry.js");
  const dispatcherModule = path.join(root, "dist/plugin-sdk/reply-runtime.js");
  const snapshot = path.join(out, `${label}-gateway.heapsnapshot`);
  const preload = fileURLToPath(new URL("./dispatcher-retention-measure.mjs", import.meta.url));
  const env = {
    PATH: process.env.PATH,
    LANG: process.env.LANG,
    LC_ALL: process.env.LC_ALL,
    TMPDIR: process.env.TMPDIR,
    USER: process.env.USER,
    HOME: state,
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_CONFIG_PATH: config,
    OPENCLAW_RETENTION_ENTRY: dispatcherModule,
    OPENCLAW_RETENTION_READY_URL: `http://127.0.0.1:${port}/readyz`,
    OPENCLAW_RETENTION_OUTPUT: result,
    PROBE_SNAPSHOT: snapshot,
  };
  const log = openSync(path.join(out, `${label}-gateway.log`), "w");
  const interrupted = new AbortController();
  const interrupt = (signal) => {
    process.exitCode = 128 + constants.signals[signal];
    interrupted.abort(new Error(`Interrupted by ${signal}`));
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  let child;
  try {
    child = spawn(
      process.execPath,
      [
        "--expose-gc",
        "--import",
        preload,
        entry,
        "gateway",
        "run",
        "--allow-unconfigured",
        "--port",
        String(port),
        "--bind",
        "loopback",
      ],
      { cwd: root, env, detached: true, stdio: ["ignore", log, log] },
    );
    await once(child, "spawn");
    const deadline = performance.now() + 180_000;
    while (!existsSync(result)) {
      assert.ok(
        child.exitCode === null && child.signalCode === null && performance.now() < deadline,
        `No measurement; gateway exit=${child.exitCode ?? child.signalCode}; see ${label}-gateway.log`,
      );
      await delay(200, undefined, { signal: interrupted.signal });
    }
    const data = JSON.parse(readFileSync(result, "utf8"));
    assert.ok(!Object.hasOwn(data, "error"), data.error);
    assert.equal(data.pid, child.pid);
    assert.equal(data.isMainThread, true);
    assert.equal(data.threadId, 0);
    assert.equal(data.entry, entry);
    assert.equal(data.dispatcherModule, dispatcherModule);
    data.parentVerifiedGatewayPid = child.pid;
    // The parent records checkout provenance with the caller's Git configuration.
    data.head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    // Record the observation even when the baseline violates the requested expectation.
    writeFileSync(result, JSON.stringify(data, null, 2) + "\n");
    console.log(JSON.stringify(data));
    assert.equal(data.alive, Number(expected));
    assert.ok(statSync(snapshot).size > 0, "Empty Gateway heap snapshot");
  } finally {
    try {
      if (child?.pid) {
        await stopProcessGroup(child, { graceMs: 15_000 });
      }
    } finally {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
      closeSync(log);
    }
  }
}

try {
  await run();
} catch (error) {
  console.error(error);
  process.exitCode ||= 1;
}
if (process.exitCode) {
  console.error(`[dispatcher-retention-gateway] FAILED (exit ${process.exitCode})`);
}
