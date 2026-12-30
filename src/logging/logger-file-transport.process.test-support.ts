import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { queryObjects } from "node:v8";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { captureNodeTrustedWritableAncestors } from "../infra/node-filesystem-policy.js";
import { runWithWorkerStartObserver } from "../infra/worker-request-diagnostics.js";
import { drainGlobalSingletonLifecycleState } from "../shared/global-singleton.js";
import { fileLogTransport } from "./logger-file-transport.js";
import {
  applyLoggingConfig,
  getChildLogger,
  getLogger,
  getResolvedLoggerSettings,
  setLoggerOverride,
} from "./logger.js";

async function withoutSyncFs(operation: () => Promise<void>): Promise<void> {
  const counts: Record<string, number> = {};
  const restore: Array<() => void> = [];
  const track = (owner: object, key: string) => {
    const descriptor = Object.getOwnPropertyDescriptor(owner, key)!;
    Object.defineProperty(owner, key, {
      ...descriptor,
      value: new Proxy(descriptor.value, {
        apply(fn, receiver, args) {
          counts[key] = (counts[key] ?? 0) + 1;
          return Reflect.apply(fn, receiver, args);
        },
      }),
    });
    restore.push(() => Object.defineProperty(owner, key, descriptor));
  };
  try {
    for (const key of Object.keys(fs).filter(
      (name) => name.endsWith("Sync") && typeof Reflect.get(fs, name) === "function",
    )) {
      track(fs, key);
    }
    track(fs.realpathSync, "native");
    await operation();
  } finally {
    restore.toReversed().forEach((undo) => undo());
  }
  assert.deepEqual(counts, {}, "Ordinary logger I/O must not block the main thread");
}

const directory: string = isMainThread ? process.argv[2]! : workerData.directory;
const starts: string[] = [];

async function proveDefaultTargets(): Promise<void> {
  const state = path.join(directory, "captured-state");
  process.env.OPENCLAW_STATE_DIR = state;
  const preferred = path.join(state, "logs");
  process.env.OPENCLAW_PROFILE = "default-proof";
  setLoggerOverride(null);
  applyLoggingConfig(undefined);
  const child = getChildLogger({ subsystem: "session-sqlite" });
  let initialFile = "";
  await withoutSyncFs(async () => {
    initialFile = (await getResolvedLoggerSettings()).file!;
  });
  assert.equal(path.dirname(initialFile), preferred);
  const old = path.join(preferred, "openclaw-2000-01-01.log");
  fs.writeFileSync(old, "synthetic old log\n");
  fs.utimesSync(old, 0, 0);
  await getResolvedLoggerSettings();
  assert.ok(fs.existsSync(old), "Reporting a path must not prune logs");
  const explicit = path.join(directory, "reloaded.log");
  await withoutSyncFs(async () => {
    child.warn("queued default target");
    applyLoggingConfig({ level: "info", file: explicit });
    child.warn("queued explicit target");
    await fileLogTransport.flush();
  });
  assert.match(fs.readFileSync(initialFile, "utf8"), /queued default target/);
  assert.doesNotMatch(fs.readFileSync(initialFile, "utf8"), /queued explicit target/);
  assert.match(fs.readFileSync(explicit, "utf8"), /queued explicit target/);
  assert.equal(fs.existsSync(old), false, "The first write retains rolling-log pruning");

  fs.rmSync(preferred, { recursive: true });
  fs.symlinkSync(directory, preferred);
  const unsafe = path.join(directory, "unsafe");
  fs.mkdirSync(unsafe, { mode: 0o777 });
  fs.chmodSync(unsafe, 0o777);
  process.env.TMPDIR = unsafe;
  process.env.OPENCLAW_STATE_DIR = state;
  process.env.OPENCLAW_PROFILE = "fallback-proof";
  applyLoggingConfig(undefined);
  let fallbackFile = "";
  await withoutSyncFs(async () => {
    child.warn("captured default fallback");
    process.env.OPENCLAW_STATE_DIR = path.join(directory, "later-state");
    fallbackFile = (await getResolvedLoggerSettings()).file!;
    await fileLogTransport.flush();
  });
  assert.equal(path.dirname(path.dirname(fallbackFile)), path.join(state, "tmp"));
  assert.match(fs.readFileSync(fallbackFile, "utf8"), /captured default fallback/);

  fs.unlinkSync(preferred);
  fs.mkdirSync(preferred, { mode: 0o700 });
  const { mock } = await import("node:test");
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 24 * 60 * 60 * 1000 });
  let rolledFile = "";
  try {
    await withoutSyncFs(async () => {
      rolledFile = (await getResolvedLoggerSettings()).file!;
      assert.notEqual(path.basename(rolledFile), path.basename(fallbackFile));
      assert.equal(path.dirname(rolledFile), path.dirname(fallbackFile));
      child.warn("next day same directory");
      await fileLogTransport.flush();
    });
    assert.match(fs.readFileSync(rolledFile, "utf8"), /next day same directory/);
  } finally {
    mock.timers.reset();
  }
  fs.rmdirSync(preferred);
  fs.symlinkSync(directory, preferred);

  process.env.OPENCLAW_STATE_DIR = path.join(unsafe, "rejected-state");
  applyLoggingConfig(undefined);
  await withoutSyncFs(async () => {
    assert.equal((await getResolvedLoggerSettings()).file, undefined);
    child.warn("refused default target");
    await fileLogTransport.flush();
  });
  assert.doesNotMatch(fs.readFileSync(fallbackFile, "utf8"), /refused default target/);
  const rejectedFilename = path.basename(fallbackFile);
  const scopedRoot = `openclaw-${process.getuid?.()}`;
  for (const rejectedRoot of [
    path.join(unsafe, scopedRoot),
    path.join(unsafe, "rejected-state", "tmp", scopedRoot),
  ]) {
    assert.equal(fs.existsSync(path.join(rejectedRoot, rejectedFilename)), false);
  }
  assert.equal(fs.existsSync(path.join(process.cwd(), path.basename(fallbackFile))), false);

  const trusted = path.join(fs.realpathSync.native(directory), "trusted");
  const trustedState = path.join(trusted, "private", "state");
  fs.mkdirSync(path.dirname(trustedState), { recursive: true, mode: 0o700 });
  fs.chmodSync(trusted, 0o775);
  process.env.OPENCLAW_STATE_DIR = trustedState;
  applyLoggingConfig(undefined);
  assert.equal((await getResolvedLoggerSettings()).file, undefined);
  process.env.OPENCLAW_NODE_TRUSTED_WRITABLE_ANCESTORS = JSON.stringify([trusted]);
  captureNodeTrustedWritableAncestors();
  for (const synchronous of [false, true]) {
    const message = `trusted writable ancestor synchronous=${synchronous}`;
    child.warn(message);
    if (synchronous) {
      fileLogTransport.drainSync();
    } else {
      await fileLogTransport.flush();
    }
    const file = (await getResolvedLoggerSettings()).file;
    assert.equal(file && path.dirname(file), path.join(trustedState, "logs"));
    assert.ok(fs.readFileSync(file!, "utf8").includes(message));
    applyLoggingConfig(undefined);
  }

  process.env.OPENCLAW_STATE_DIR = state;
  applyLoggingConfig(undefined);
  child.warn("forced default rescue");
  fileLogTransport.drainSync();
  assert.match(
    fs.readFileSync((await getResolvedLoggerSettings()).file!, "utf8"),
    /forced default rescue/,
  );
  assert.equal(starts.length, 1);
  await drainGlobalSingletonLifecycleState();
}

async function proveInFlightRescue(): Promise<void> {
  const file = path.join(directory, "rescued.log");
  const payloads = [0, 1, 2, 3].map(
    (index) => `${JSON.stringify({ index, text: "x".repeat(20_000) })}\n`,
  );
  const queuedPayload = '{"index":4}\n';
  const entries = payloads.map((payload) => ({
    file,
    hostname: "transport-test-host",
    maxFileBytes: 1024 * 1024,
    payload,
  }));
  const read = () => fs.readFileSync(file, "utf8");
  const append = fs.appendFileSync;
  const firstPayload = entries[0]!.payload;
  let rescue: Promise<{ issued: string; rescued: string }> | undefined;
  fs.appendFileSync = (target, data, options) => {
    append(target, data, options);
    if (!rescue && data.toString().startsWith(firstPayload)) {
      rescue = Promise.resolve().then(() => {
        const issued = read();
        fileLogTransport.enqueue({ ...entries[0]!, payload: queuedPayload });
        fileLogTransport.drainSync();
        return { issued, rescued: read() };
      });
    }
  };
  try {
    for (const entry of entries) {
      fileLogTransport.enqueue(entry);
    }
    await fileLogTransport.flush();
    assert.ok(rescue, "Logger flush completed without reaching the first append");
    const { issued, rescued } = await rescue;
    const issuedCount = issued.trimEnd().split("\n").length;
    assert.ok(issuedCount > 1 && issuedCount < entries.length, "Rescue must straddle a batch");
    const expected = payloads.join("") + queuedPayload;
    assert.ok(rescued === expected, "Sync drain must write just the unissued tail in order");
    assert.ok(read() === expected, "Async settlement must not replay rescued records");
    assert.ok(entries.every((entry) => entry.payload === ""));
  } finally {
    fs.appendFileSync = append;
  }
}

if (!isMainThread && workerData.interruptAppend) {
  const open = fs.promises.open;
  fs.promises.open = (...args) => {
    const pending = open(...args);
    parentPort!.postMessage("opening", []);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    return pending;
  };
}

await runWithWorkerStartObserver(
  (script) => starts.push(script),
  async () => {
    applyLoggingConfig({
      level: "info",
      file: path.join(directory, isMainThread ? "warm.log" : "nested.log"),
    });
    const sourceMapPolicy = process.env.TSLOG_SOURCE_MAPS;
    getLogger().info("warm transport");
    assert.equal(
      process.env.TSLOG_SOURCE_MAPS,
      sourceMapPolicy,
      "Logger construction must preserve the environment captured by runtime workers",
    );
    let lateWriterImport: string | undefined;
    const hooks = isMainThread
      ? undefined
      : registerHooks({
          resolve(specifier, context, nextResolve) {
            if (/\/logger-file-worker(?:-[\w-]+)?\.[cm]?js$/.test(specifier)) {
              lateWriterImport = specifier;
              throw new Error("The old writer chunk is no longer installed");
            }
            return nextResolve(specifier, context);
          },
        });
    try {
      await fileLogTransport.flush();
    } finally {
      hooks?.deregister();
    }
    if (!isMainThread) {
      assert.equal(lateWriterImport, undefined, "Worker logging must not load the writer pool");
      if (!workerData.interruptAppend) {
        await proveInFlightRescue();
        const { mock } = await import("node:test");
        const sync = mock.method(fs, "fsyncSync");
        const file = path.join(directory, "buffered.log");
        const batch = { file, assertCurrent() {} };
        await fileLogTransport.writeBatch({ ...batch, replace: [Buffer.from("first")] });
        await fileLogTransport.writeBatch({ ...batch, append: Buffer.from("second") });
        assert.equal(fs.readFileSync(file, "utf8"), "firstsecond");
        assert.equal(sync.mock.callCount(), 0, "Log saves must not force a disk sync");
        sync.mock.restore();
      }
      assert.deepEqual(starts, [], "Worker logging must not start another logging worker");
      await drainGlobalSingletonLifecycleState();
      return;
    }
    if (process.argv[3] === "--disposable-default-root") {
      await proveDefaultTargets();
      return;
    }
    const file = path.join(directory, "rotating.log");
    setLoggerOverride({ level: "info", file, maxFileBytes: 1024 });
    const logger = getLogger();
    await withoutSyncFs(async () => {
      setLoggerOverride(null);
      applyLoggingConfig(undefined);
      getChildLogger({ subsystem: "session-sqlite" });
      const initial = await getResolvedLoggerSettings();
      applyLoggingConfig({ level: "debug" });
      getChildLogger({ subsystem: "session-sqlite" });
      const reloaded = await getResolvedLoggerSettings();
      assert.equal(reloaded.file, initial.file);
      assert.equal(reloaded.level, "debug");
      assert.ok(path.isAbsolute(reloaded.file!));
      setLoggerOverride({ level: "info", file, maxFileBytes: 1024 });
      for (let index = 0; index < 23; index++) {
        logger.info({ index }, "synthetic file transport record");
        await fileLogTransport.flush();
      }
    });
    const lastRecord = JSON.parse(fs.readFileSync(file, "utf8").trim().split("\n").at(-1)!);
    assert.equal(lastRecord[0].index, 22);
    assert.match(lastRecord._meta.path.fileName, /logger-file-transport/);
    assert.match(
      fs.readFileSync(file.replace(/\.log$/, ".1.log"), "utf8"),
      /synthetic file transport record/,
    );

    const directoryTarget = path.join(directory, "directory.log");
    fs.mkdirSync(directoryTarget);
    setLoggerOverride({ level: "info", file: directoryTarget });
    getLogger().info("rejected file target");
    await fileLogTransport.flush();
    fs.rmdirSync(directoryTarget);
    getLogger().info("recovered file target");
    await fileLogTransport.flush();
    assert.match(fs.readFileSync(directoryTarget, "utf8"), /recovered file target/);

    const blockedParent = path.join(directory, "blocked-parent");
    const failed = path.join(blockedParent, "failed.log");
    fs.writeFileSync(blockedParent, "blocking parent file");
    setLoggerOverride({ level: "info", file: failed });
    getLogger().info("rejected target");
    await fileLogTransport.flush();
    fs.unlinkSync(blockedParent);
    getLogger().info("recovered target");
    await fileLogTransport.flush();
    assert.ok(fs.existsSync(failed), "Log writes must recover after repairing the directory");
    const recovered = fs.readFileSync(failed, "utf8");
    assert.match(recovered, /recovered target/);
    assert.doesNotMatch(recovered, /rejected target/);
    const privateFile = path.join(directory, "private", "records.log");
    const destination = { file: privateFile, assertCurrent() {} };
    const bytes = Buffer.from([0, 10, 30, 126, 255]);
    const enqueueReplacement = () => {
      const batch = { ...destination, replace: [bytes, bytes] };
      return { first: fileLogTransport.writeBatch(batch), reference: new WeakRef(batch) };
    };
    await withoutSyncFs(async () => {
      const { first, reference } = enqueueReplacement();
      getLogger().info("interleaved");
      const last = fileLogTransport.writeBatch({
        file: privateFile,
        append: bytes,
        assertCurrent() {
          queryObjects(WeakRef);
          assert.equal(reference.deref(), undefined, "The queue retained a completed batch");
        },
      });
      await fileLogTransport.flush();
      await Promise.all([first, last]);
    });
    assert.deepEqual(fs.readFileSync(privateFile), Buffer.concat([bytes, bytes, bytes]));
    assert.match(fs.readFileSync(failed, "utf8"), /interleaved/);
    assert.equal(starts.length, 1, "One serial logger worker owns all file targets");

    const { readConfiguredLogTailInWorker } = await import("./log-tail-worker.js");
    const { registerSecretValueForRedaction } = await import("./secret-redaction-registry.js");
    const secret = "file-worker-secret-0123456789";
    registerSecretValueForRedaction(secret);
    getLogger().info({ value: secret }, "tail redaction proof");
    await fileLogTransport.flush();
    assert.match(fs.readFileSync(failed, "utf8"), new RegExp(secret));
    const tail = await readConfiguredLogTailInWorker();
    assert.match(tail.lines.join("\n"), /tail redaction proof/);
    assert.doesNotMatch(tail.lines.join("\n"), new RegExp(secret));

    getLogger().info("lifecycle drain");
    await drainGlobalSingletonLifecycleState();
    assert.match(fs.readFileSync(failed, "utf8"), /lifecycle drain/);
    const target = path.join(directory, "nested.log");
    const retained = () =>
      fs.readdirSync("/proc/self/fd").filter((fd) => {
        try {
          return fs.readlinkSync(`/proc/self/fd/${fd}`) === target;
        } catch {
          return false;
        }
      });
    for (const interruptAppend of process.platform === "linux" ? [false, true] : [false]) {
      const worker = new Worker(new URL(import.meta.url), {
        workerData: { directory, interruptAppend },
      });
      const exited = once(worker, "exit");
      if (interruptAppend) {
        const [message] = await Promise.race([once(worker, "message"), exited]);
        if (message === "opening") {
          const deadline = Date.now() + 5_000;
          while (retained().length === 0 && Date.now() < deadline) {
            await setImmediate();
          }
          assert.ok(retained().length > 0, "Native open must allocate a real descriptor");
          await worker.terminate();
        }
      } else {
        assert.equal((await exited)[0], 0);
      }
      await exited;
      if (process.platform === "linux") {
        assert.deepEqual(retained(), [], "Terminated log writers must not retain file descriptors");
      }
    }
    assert.match(fs.readFileSync(target, "utf8"), /warm transport/);

    process.env.TSLOG_SOURCE_MAPS = "on";
    setLoggerOverride({ level: "info", file: path.join(directory, "diagnostic.log") });
    const diagnostic = getLogger();
    assert.equal(process.env.TSLOG_SOURCE_MAPS, "on");
    let sourceReads = 0;
    const read = fs.readFileSync;
    fs.readFileSync = new Proxy(read, {
      apply(fn, receiver, args) {
        sourceReads++;
        return Reflect.apply(fn, receiver, args);
      },
    });
    try {
      diagnostic.info("explicit source-map diagnostics");
    } finally {
      fs.readFileSync = read;
    }
    assert.ok(sourceReads > 0, "Explicit tslog source-map opt-in remains effective");
    await fileLogTransport.flush();
    await drainGlobalSingletonLifecycleState();
  },
);
