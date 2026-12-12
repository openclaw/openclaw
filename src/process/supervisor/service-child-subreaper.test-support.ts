import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { inspectChildWaitState } from "@openclaw/proc-safe/reaper";
import { installKillGroupSeccompFilter } from "@openclaw/proc-safe/test-support";
import { acquireLinuxChildSubreaper } from "./linux-child-subreaper.js";
import { assertProcessGroupControl } from "./service-child-group-ownership.js";
import { createServiceChildRelayAdapter } from "./service-child-relay-host.js";

function waitForAdoptedChildExit(pid: number) {
  return new Promise<void>((resolve) => {
    const observe = () => {
      // SIGCHLD can still be queued for another child, including the exited root.
      if (inspectChildWaitState(pid).kind === "running") {
        return;
      }
      process.off("SIGCHLD", observe);
      resolve();
    };
    process.on("SIGCHLD", observe);
  });
}

// A focused kernel contract, not an emulation of a sandbox service or provider.
// The full stock mandatory filter is exercised separately in isolated acceptance.
installKillGroupSeccompFilter();
assert.throws(() => process.kill(0, 0), { code: "EPERM" });
assert.throws(assertProcessGroupControl, /Process-group ownership is unavailable/u);
const receipts = [];
for (const label of ["A", "B"]) {
  const { adapter, ready } = await createServiceChildRelayAdapter({
    command: process.execPath,
    args: ["-e", "process.stdout.write(" + JSON.stringify(label + "-final-output") + ")"],
    stdinMode: "pipe-closed",
    oomScoreWrapperSelected: false,
  });
  await ready;
  let stdout = "";
  adapter.onStdout((chunk) => {
    stdout += chunk;
  });
  const result = await adapter.wait();
  await adapter.waitForExtinction();
  receipts.push({
    label,
    ...result,
    stdout,
    extinct: adapter.confirmExtinction(),
    owner: adapter.treeOwnership,
  });
  adapter.dispose();
}
// Drive repeated observation synchronously after a one-shot TERM handler has
// acknowledged its signal. No wall-clock sleep can hide a duplicate TERM.
const signalOwner = acquireLinuxChildSubreaper();
const cooperative = spawn(
  process.execPath,
  [
    "-e",
    'process.on("message", () => {}); process.once("SIGTERM", () => { process.once("message", () => process.send("graceful", () => process.exit(23))); process.send("term-received"); }); process.send("ready");',
  ],
  { stdio: ["ignore", "ignore", "inherit", "ipc"] },
);
assert.ok(cooperative.pid);
signalOwner.retainSpawnedChild(cooperative.pid, cooperative);
const messages: unknown[] = [];
cooperative.on("message", (message: unknown) => messages.push(message));
const cooperativeClosed = once(cooperative, "close");
await once(cooperative, "message");
const termReceived = once(cooperative, "message");
assert.equal(signalOwner.drain("SIGTERM"), false);
assert.equal((await termReceived)[0], "term-received");
signalOwner.drain("SIGTERM");
signalOwner.drain("SIGTERM");
await new Promise<void>((resolve) => {
  cooperative.send("finish", () => resolve());
});
assert.deepEqual(await cooperativeClosed, [23, null]);
assert.deepEqual(messages, ["ready", "term-received", "graceful"]);
assert.equal(signalOwner.drain(), true);
receipts.push({
  label: "graceful-term",
  code: 23,
  signal: null,
  stdout: "",
  extinct: true,
  owner: "linux-subreaper",
});

// The root exits first, leaving its child to the dedicated owner. Wait for this
// child's native exit state before asserting that the drain proves extinction.
const realtimeOwner = acquireLinuxChildSubreaper();
const realtimeRoot = spawn(
  process.execPath,
  [
    "-e",
    `const { spawn } = require("node:child_process");
     const child = spawn(process.execPath, ["-e", 'require("node:net").createServer().listen(String.fromCharCode(0) + "openclaw-realtime-" + process.pid)'], {
       stdio: ["ignore", "inherit", "inherit"],
     });
     process.stdout.write(String(child.pid) + "\\n");
     child.unref();`,
  ],
  { stdio: ["ignore", "pipe", "inherit"] },
);
assert.ok(realtimeRoot.pid);
realtimeOwner.retainSpawnedChild(realtimeRoot.pid, realtimeRoot);
const realtimeRootExit = once(realtimeRoot, "exit");
const realtimeRootClosed = once(realtimeRoot, "close");
const realtimePid = await new Promise<number>((resolve) => {
  let output = "";
  realtimeRoot.stdout.on("data", (chunk) => {
    output += chunk;
    if (output.includes("\n")) {
      resolve(Number(output.trim()));
    }
  });
});
assert.ok(Number.isSafeInteger(realtimePid) && realtimePid > 0);
assert.deepEqual(await realtimeRootExit, [0, null]);
const realtimeExited = waitForAdoptedChildExit(realtimePid);
// Signal listeners are unref'd; the fixture's parent keeps this stdin pipe open.
process.stdin.resume();
try {
  // Node/Linux can ignore SIGRTMIN (34); SIGRTMIN+1 must actually terminate this child.
  process.kill(realtimePid, 35);
  await realtimeExited;
} finally {
  process.stdin.pause();
}
assert.equal(realtimeOwner.drain(), true);
assert.equal(existsSync("/proc/" + realtimePid), false);
assert.deepEqual(await realtimeRootClosed, [0, null]);
receipts.push({ label: "realtime-signal", signalNumber: 35, extinct: true });

// A nested process owner can wait for its orphan's extinction before exiting.
// Reap the adopted child while retaining libuv's wait ownership of the live root.
const activeOwner = acquireLinuxChildSubreaper();
const orphanSource =
  'require("node:net").createServer().listen(String.fromCharCode(0) + "openclaw-active-orphan-" + process.pid, () => process.stdout.write("ready"));';
const intermediateSource = `const { spawn } = require("node:child_process");
  const child = spawn(process.execPath, ["-e", ${JSON.stringify(orphanSource)}], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  child.stdout.once("data", () => {
    child.stdout.destroy();
    process.stdout.write(String(child.pid));
    child.unref();
  });`;
const activeRoot = spawn(
  process.execPath,
  [
    "-e",
    `const { spawn } = require("node:child_process");
     const child = spawn(process.execPath, ["-e", ${JSON.stringify(intermediateSource)}], {
       stdio: ["ignore", "pipe", "inherit"],
     });
     let output = "";
     child.stdout.on("data", (chunk) => { output += chunk; });
     child.once("close", (code) => {
       if (code !== 0) process.exit(1);
       process.send(Number(output));
     });
     process.once("message", () => process.exit(37));`,
  ],
  { stdio: ["ignore", "ignore", "inherit", "ipc"] },
);
assert.ok(activeRoot.pid);
activeOwner.retainSpawnedChild(activeRoot.pid, activeRoot);
const activeRootClosed = once(activeRoot, "close");
try {
  const [orphanPid] = await once(activeRoot, "message");
  assert.ok(Number.isSafeInteger(orphanPid) && orphanPid > 0);
  const orphanStatus = readFileSync(`/proc/${orphanPid}/status`, "utf8");
  assert.equal(Number(orphanStatus.match(/^PPid:\s+(\d+)/m)?.[1]), process.pid);
  const orphanExited = waitForAdoptedChildExit(orphanPid);
  process.kill(orphanPid, "SIGTERM");
  await orphanExited;
  assert.equal(activeRoot.exitCode, null);
  assert.equal(activeRoot.signalCode, null);
  assert.equal(
    existsSync(`/proc/${orphanPid}`),
    false,
    "the adopted child must be reaped before its live root can finish",
  );
} finally {
  activeRoot.send("finish");
  assert.deepEqual(await activeRootClosed, [37, null]);
  assert.equal(activeOwner.drain(), true);
}
receipts.push({ label: "active-root-orphan", code: 37, signal: null, extinct: true });

const retryOwner = acquireLinuxChildSubreaper();
const orphanRoot = spawn(
  process.execPath,
  [
    "-e",
    `
  const { spawn } = require("node:child_process");
  const children = [0, 1].map(() => spawn(process.execPath, ["-e",
    'require("node:net").createServer().listen(String.fromCharCode(0) + "openclaw-retry-" + process.pid, () => process.send("ready"));'
  ], { stdio: ["ignore", "ignore", "inherit", "ipc"] }));
  Promise.all(children.map(child => new Promise(resolve => child.once("message", resolve)))).then(() => {
    process.stdout.write(children.map(child => child.pid).join(","));
    children.forEach(child => { child.disconnect(); child.unref(); });
  });
`,
  ],
  { stdio: ["ignore", "pipe", "inherit"] },
);
assert.ok(orphanRoot.pid);
retryOwner.retainSpawnedChild(orphanRoot.pid, orphanRoot);
let orphanPids = "";
orphanRoot.stdout.on("data", (chunk) => {
  orphanPids += chunk;
});
await once(orphanRoot, "close");
const reportedPids = orphanPids.split(",").map(Number);
const children = retryOwner.children();
assert.equal(children.length, 2);
assert.deepEqual(new Set(children), new Set(reportedPids));
const [deniedPid, laterPid] = children;
assert.ok(deniedPid && laterPid);
const realKill = process.kill.bind(process);
const attempted: number[] = [];
process.stdin.resume();
try {
  process.kill = (pid, signal) => {
    attempted.push(pid);
    if (pid === deniedPid) {
      throw Object.assign(new Error("denied"), { code: "EPERM" });
    }
    return realKill(pid, signal);
  };
  const laterExit = waitForAdoptedChildExit(laterPid);
  assert.throws(() => retryOwner.drain("SIGTERM"), /EPERM/);
  assert.ok(attempted.includes(laterPid), "one denied signal must not abandon later children");
  await laterExit;
  retryOwner.drain();
  assert.equal(
    existsSync(`/proc/${laterPid}`),
    false,
    "later child must be reaped despite denied sibling",
  );
  assert.equal(inspectChildWaitState(deniedPid).kind, "running");
  process.kill = realKill;
  const deniedExit = waitForAdoptedChildExit(deniedPid);
  assert.equal(retryOwner.drain("SIGTERM"), false);
  await deniedExit;
  assert.equal(retryOwner.drain(), true);
  assert.equal(existsSync(`/proc/${deniedPid}`), false);
} finally {
  process.kill = realKill;
  retryOwner.drain("SIGKILL");
  while (!retryOwner.drain()) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  process.stdin.pause();
}
receipts.push({ label: "denied-sibling-retry", extinct: true });

const failed = await createServiceChildRelayAdapter({
  command: "/openclaw-missing-command-" + process.pid,
  args: [],
  stdinMode: "pipe-closed",
  oomScoreWrapperSelected: false,
});
await assert.rejects(failed.ready, /ENOENT/u);
await failed.adapter.waitForExtinction();
receipts.push({
  label: "startup-failed",
  code: null,
  signal: null,
  stdout: "",
  extinct: failed.adapter.confirmExtinction(),
  owner: failed.adapter.treeOwnership,
});
failed.adapter.dispose();
assert.throws(() => process.kill(-2147483647, 0), { code: "EPERM" });
process.stdout.write(JSON.stringify(receipts));
