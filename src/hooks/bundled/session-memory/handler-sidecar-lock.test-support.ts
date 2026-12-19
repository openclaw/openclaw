import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { BroadcastChannel } from "node:worker_threads";
import { resetGlobalSingletonLifecycleState } from "../../../shared/global-singleton.js";
import { createInternalHookEvent } from "../../internal-hooks.js";
import handler from "./handler.js";

const root = process.argv[2];
assert(root, "a test workspace is required");
const events = new BroadcastChannel(root);
const sendEvent = events.postMessage.bind(events);
const filename = "2026-12-17-1412.md";
let mainSidecarCalls = 0;
for (const method of [
  "openSync",
  "fchmodSync",
  "writeSync",
  "fsyncSync",
  "linkSync",
  "statSync",
  "lstatSync",
  "fstatSync",
  "readFileSync",
  "rmSync",
] as const) {
  const original = fsSync[method];
  Object.assign(fsSync, {
    [method](...args: unknown[]) {
      if (/fs-safe[/\\]dist[/\\]sidecar-lock[-.]/.test(new Error().stack ?? "")) {
        mainSidecarCalls += 1;
      }
      return Reflect.apply(original, fsSync, args);
    },
  });
}

function nextEvent(name: string): Promise<void> {
  return new Promise((resolve) => {
    events.addEventListener("message", function receive(event) {
      if (event.data === name) {
        events.removeEventListener("message", receive);
        resolve();
      }
    });
  });
}

async function runHook(workspaceDir: string): Promise<void> {
  const event = createInternalHookEvent("session", "auto-reset", "agent:main:lock-proof", {
    agentId: "main",
    cfg: { agents: { defaults: { workspace: workspaceDir, userTimezone: "UTC" } } },
    workspaceDir,
    reason: "idle",
    sessionEntry: { sessionId: "lock-proof" },
    previousSessionMemory: { status: "available", content: "local marker", originClass: "agent" },
  });
  event.timestamp = new Date("2026-12-17T14:12:00.000Z");
  await handler(event);
}

async function holdLock(memory: string) {
  await fs.mkdir(memory, { recursive: true });
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import fs from "node:fs/promises";
       import path from "node:path";
       import { acquireFileLock } from "@openclaw/fs-safe/file-lock";
       const memory = process.argv[1];
       const lock = await acquireFileLock(path.join(memory, ".session-memory"), {
         retry: { retries: 0 },
         payload: () => ({ pid: process.pid, createdAt: new Date().toISOString() }),
       });
       process.on("message", async (filename) => {
         if (typeof filename === "string") {
           await fs.writeFile(path.join(memory, filename), "other writer", { flag: "wx" });
         }
         await lock.release();
         process.disconnect();
       });
       process.send("held");`,
      memory,
    ],
    { env: { ...process.env, NODE_OPTIONS: "" }, stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  const closed = once(child, "close");
  await Promise.race([
    once(child, "message"),
    closed.then(([code]) => assert.fail(`lock holder exited before admission (${code})`)),
  ]);
  return { child, closed };
}

async function assertReleased(memory: string): Promise<void> {
  await assert.rejects(fs.stat(path.join(memory, ".session-memory.lock")), { code: "ENOENT" });
  const { child, closed } = await holdLock(memory);
  child.send(true);
  assert.equal((await closed)[0], 0);
}

const closeFilesystemWorkers = () =>
  resetGlobalSingletonLifecycleState(Symbol.for("openclaw.workspaceFilesystem"));

try {
  const contended = path.join(root, "contended");
  const contestedMemory = path.join(contended, "memory");
  const holder = await holdLock(contestedMemory);
  try {
    const alias = path.join(root, "contended-alias");
    await fs.symlink(contended, alias, "junction");
    const attempting = nextEvent("contended publication");
    const first = runHook(contended);
    const follower = runHook(alias);
    await Promise.race([attempting, first.then(() => assert.fail("hook bypassed a live lock"))]);
    const independent = path.join(root, "independent");
    await runHook(independent);
    assert.match(
      await fs.readFile(path.join(independent, "memory", filename), "utf8"),
      /local marker/,
    );
    assert.equal(
      await fs
        .readFile(path.join(contestedMemory, ".session-memory.lock"), "utf8")
        .then((data) => JSON.parse(data).pid),
      holder.child.pid,
    );
    holder.child.send(filename);
    assert.equal((await holder.closed)[0], 0);
    await Promise.all([first, follower]);
    assert.equal(await fs.readFile(path.join(contestedMemory, filename), "utf8"), "other writer");
    assert.match(
      await fs.readFile(path.join(contestedMemory, "2026-12-17-1412-2.md"), "utf8"),
      /local marker/,
    );
    assert.match(
      await fs.readFile(path.join(contestedMemory, "2026-12-17-1412-3.md"), "utf8"),
      /local marker/,
    );
    await assertReleased(contestedMemory);
  } finally {
    holder.child.kill();
    await holder.closed;
  }
  assert.equal(mainSidecarCalls, 0);

  const stale = path.join(root, "stale");
  const staleMemory = path.join(stale, "memory");
  const abandoned = await holdLock(staleMemory);
  abandoned.child.kill("SIGKILL");
  await abandoned.closed;
  await runHook(stale);
  assert.match(await fs.readFile(path.join(staleMemory, filename), "utf8"), /local marker/);
  await assertReleased(staleMemory);

  const writeError = path.join(root, "write-error");
  const writeErrorMemory = path.join(writeError, "memory");
  await runHook(writeError);
  assert.deepEqual(await fs.readdir(writeErrorMemory), []);
  await assertReleased(writeErrorMemory);

  const retiringAcquisition = path.join(root, "retiring-acquisition");
  const retiringAcquisitionMemory = path.join(retiringAcquisition, "memory");
  const waitingHolder = await holdLock(retiringAcquisitionMemory);
  try {
    const attempting = nextEvent("retiring-acquisition publication");
    const pending = runHook(retiringAcquisition);
    await Promise.race([attempting, pending.then(() => assert.fail("hook bypassed a live lock"))]);
    const watchdog = setTimeout(() => {
      waitingHolder.child.kill();
    }, 5_000);
    try {
      await Promise.all([pending, closeFilesystemWorkers()]);
      assert.equal(waitingHolder.child.signalCode, null, "retirement outlasted the watchdog");
      assert.equal(
        await fs
          .readFile(path.join(retiringAcquisitionMemory, ".session-memory.lock"), "utf8")
          .then((data) => JSON.parse(data).pid),
        waitingHolder.child.pid,
      );
    } finally {
      clearTimeout(watchdog);
    }
  } finally {
    waitingHolder.child.send(true, () => {});
    await waitingHolder.closed;
  }

  const retiring = path.join(root, "retiring");
  const retiringMemory = path.join(retiring, "memory");
  const inHold = nextEvent("retiring write holds lock");
  const pending = runHook(retiring);
  await Promise.race([
    inHold,
    pending.then(() => assert.fail("hook did not enter its lock scope")),
  ]);
  try {
    const closed = closeFilesystemWorkers();
    await fs.stat(path.join(retiringMemory, ".session-memory.lock"));
    sendEvent("resume retiring write");
    await Promise.all([pending, closed]);
    await assertReleased(retiringMemory);
    await assert.rejects(fs.stat(path.join(retiringMemory, filename)), { code: "ENOENT" });
  } finally {
    sendEvent("resume retiring write");
  }

  const releaseError = path.join(root, "release-error");
  const releaseErrorMemory = path.join(releaseError, "memory");
  const releaseErrorPeer = path.join(root, "release-error-peer");
  const releaseErrorPeerMemory = path.join(releaseErrorPeer, "memory");
  await Promise.all([runHook(releaseError), runHook(releaseErrorPeer)]);
  try {
    await fs.stat(path.join(releaseErrorMemory, ".session-memory.lock"));
    await fs.stat(path.join(releaseErrorPeerMemory, ".session-memory.lock"));
    channel("openclaw.memory.critical").publish(true);
    const unaffected = path.join(root, "unaffected");
    await runHook(unaffected);
    assert.match(
      await fs.readFile(path.join(unaffected, "memory", filename), "utf8"),
      /local marker/,
    );
    await assert.rejects(closeFilesystemWorkers(), /Filesystem worker cleanup is still pending/);
    await fs.stat(path.join(releaseErrorMemory, ".session-memory.lock"));
    await fs.stat(path.join(releaseErrorPeerMemory, ".session-memory.lock"));
    const restarted = path.join(root, "after-close-timeout");
    await runHook(restarted);
    assert.match(
      await fs.readFile(path.join(restarted, "memory", filename), "utf8"),
      /local marker/,
    );
    const released = Promise.all([
      nextEvent("release-error released"),
      nextEvent("release-error-peer released"),
    ]);
    sendEvent("restore release");
    await released;
    await closeFilesystemWorkers();
    await assertReleased(releaseErrorMemory);
    await assertReleased(releaseErrorPeerMemory);
  } finally {
    sendEvent("restore release");
  }

  assert.equal(mainSidecarCalls, 0);
  console.log("session-memory sidecar checks passed");
} finally {
  events.close();
  await closeFilesystemWorkers();
}
