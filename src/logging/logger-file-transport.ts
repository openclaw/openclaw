import fs from "node:fs";
import { lstat, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { isMainThread } from "node:worker_threads";
import { appendRegularFileSync } from "@openclaw/fs-safe/advanced";
import { coerceErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { resolveStateDir } from "../config/state-dir.js";
import { getNodeTrustedWritableAncestors } from "../infra/node-filesystem-policy.js";
import { registerProcessExitCleanup } from "../infra/process-exit-cleanup.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { createLazyRuntimeNamedExport } from "../shared/lazy-runtime.js";
import { formatConsoleDiagnosticLine } from "./json-console-line.js";
import {
  executeFileLogIO,
  fileLogBlocks,
  installFileLogSync,
  prepareFileLogTarget,
  resolveDefaultFileLogTarget,
  resolveExistingDefaultFileLogTarget,
  rotateLogFile,
  type DefaultFileLogRoot,
  type FileLogIORequest,
  type FileLogIOResults,
} from "./logger-file-io.js";
import { redactSensitiveText } from "./redact.js";
import { formatTimestamp } from "./timestamps.js";

export const prepareFileLogWriter = createLazyRuntimeNamedExport(
  () => import("./logger-file-worker.js"),
  "runFileLogIOInWorker",
);

async function runFileLogIO<Request extends FileLogIORequest>(
  request: Request,
): Promise<FileLogIOResults[Request["type"]]> {
  if (!isMainThread) {
    // SAFETY: The filesystem switch returns the result for this request discriminant.
    return (await executeFileLogIO(request)) as FileLogIOResults[Request["type"]];
  }
  const runFileLogIOInWorker = await prepareFileLogWriter();
  return runFileLogIOInWorker(request, () => fileLogTransport.flush());
}

type DefaultFileLogRootPreparation = {
  options: DefaultFileLogRoot;
  directory?: string;
  resolution?: Promise<string>;
};

type FileLogTargetPreparation = {
  ready?: Promise<void>;
  prepared: boolean;
  file: string;
  rolling: boolean;
  defaultRoot?: DefaultFileLogRootPreparation;
};

function resolveTarget(target: FileLogTargetPreparation, synchronous: true): string;
function resolveTarget(target: FileLogTargetPreparation, synchronous?: false): Promise<string>;
function resolveTarget(
  target: FileLogTargetPreparation,
  synchronous = false,
): string | Promise<string> {
  const root = target.defaultRoot;
  if (!root) {
    return synchronous ? target.file : Promise.resolve(target.file);
  }
  if (root.directory !== undefined) {
    const file = path.join(root.directory, target.file);
    return synchronous ? file : Promise.resolve(file);
  }
  const trustedWritableAncestors = getNodeTrustedWritableAncestors();
  if (synchronous) {
    const file = resolveDefaultFileLogTarget(target.file, root.options, trustedWritableAncestors);
    root.directory = path.dirname(file);
    return file;
  }
  return (root.resolution ??= runFileLogIO({
    type: "resolveDefault",
    file: target.file,
    root: root.options,
    trustedWritableAncestors,
  })
    .then((file) => (root.directory = path.dirname(file)))
    .catch((error: unknown) => {
      root.resolution = undefined;
      throw error;
    })).then((directory) => path.join(directory, target.file));
}

function prepareTarget(target: FileLogTargetPreparation, synchronous: true): void;
function prepareTarget(target: FileLogTargetPreparation, synchronous: false): Promise<void>;
function prepareTarget(
  target: FileLogTargetPreparation,
  synchronous: boolean,
): void | Promise<void> {
  if (target.prepared) {
    return synchronous ? undefined : Promise.resolve();
  }
  if (synchronous) {
    try {
      prepareFileLogTarget(resolveTarget(target, true), target.rolling);
      target.prepared = true;
    } catch {}
    return;
  }
  return (target.ready ??= resolveTarget(target)
    .then((file) =>
      runFileLogIO({
        type: "prepare",
        file,
        rolling: target.rolling,
      }),
    )
    .then(() => {
      target.prepared = true;
    })
    .catch(() => {
      target.ready = undefined;
    }));
}

const DEFAULT_MAX_QUEUED_RECORDS = 4_096;
const MAX_APPEND_BATCH_BYTES = 64 * 1024;
const MAX_TRACKED_APPEND_FAILURE_FILES = 64;

type FileLogQueueEntry = {
  file: string;
  hostname: string;
  maxFileBytes: number;
  payload: string;
  targetPreparation?: FileLogTargetPreparation;
};

export function fileLogRevision(info: fs.BigIntStats) {
  return [info.dev, info.ino, info.size, info.mtimeNs].join(":");
}

type FileLogPrefix = {
  bytes: number;
  revision: string;
  suffix: Iterable<Uint8Array>;
};

async function cloneFileLogPrefix(file: string, temp: string, prefix: FileLogPrefix) {
  const info = await lstat(file, { bigint: true });
  if (
    !info.isFile() ||
    info.nlink !== 1n ||
    (info.mode & 0o777n) !== 0o600n ||
    prefix.bytes <= 0 ||
    prefix.bytes >= info.size
  ) {
    return false;
  }
  if (fileLogRevision(info) !== prefix.revision) {
    throw new Error("File log changed before its replacement");
  }
  // The full source may exceed a quota even when the rolled file fits. Only the
  // optional clone may fail here. The ordinary writer still reports write errors.
  let cloned = true;
  try {
    await fs.promises.copyFile(
      file,
      temp,
      fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE_FORCE,
    );
  } catch {
    cloned = false;
  }
  if (fileLogRevision(await lstat(file, { bigint: true })) !== prefix.revision) {
    throw new Error("File log changed while preparing its replacement");
  }
  if (!cloned) {
    return false;
  }
  await using clone = await open(temp, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
  const staged = await clone.stat({ bigint: true });
  if (
    !staged.isFile() ||
    staged.nlink !== 1n ||
    staged.size !== info.size ||
    staged.ino === info.ino
  ) {
    throw new Error("Invalid file log replacement");
  }
  await clone.truncate(prefix.bytes);
  return true;
}

type FileLogBatch = { file: string; assertCurrent: () => void } & (
  | { append: Uint8Array }
  | { replace: Iterable<Uint8Array>; prefix?: FileLogPrefix }
);
type QueuedWrite =
  | FileLogQueueEntry
  | { batch: FileLogBatch; resolve: () => void; reject: (error: unknown) => void };

async function writeBatch(batch: FileLogBatch) {
  const { file, assertCurrent } = batch;
  if ("append" in batch) {
    assertCurrent();
    await runFileLogIO({ type: "append", file, payload: batch.append, create: false });
    return;
  }
  const temp = file + ".tmp";
  try {
    const cloned =
      batch.prefix && (await cloneFileLogPrefix(file, temp, batch.prefix))
        ? batch.prefix
        : undefined;
    for (const block of fileLogBlocks(temp, cloned?.suffix ?? batch.replace)) {
      await runFileLogIO(cloned ? { ...block, create: false } : block);
    }
    assertCurrent();
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

type FileCursor = {
  bytes: number;
};

type ClaimedWrites = Array<QueuedWrite | undefined>;

const queue = new Map<number | symbol, QueuedWrite>();
let nextRecordSlot = 0;
let activeBatch: ClaimedWrites | null = null;
let activeIndex = 0;
let droppedCount = 0;
let droppedTarget: FileLogQueueEntry | null = null;
let scheduledFlush: NodeJS.Immediate | null = null;
let flushPromise: Promise<void> | null = null;
let processExiting = false;
let processHooksInstalled = false;
const warnedRotationFiles = new Map<string, number>();
const warnedAppendFiles = new Set<string>();
let appendFailureTrackingSaturated = false;

function getCurrentLogFileBytesSync(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function buildDroppedMarker(target: FileLogQueueEntry, count: number): FileLogQueueEntry {
  const date = new Date();
  const message = `[openclaw] file log queue overflow; dropped ${count} oldest record${count === 1 ? "" : "s"}`;
  const record = {
    0: message,
    _meta: {
      date,
      hostname: target.hostname,
      logLevelName: "WARN",
      name: "openclaw",
    },
    time: formatTimestamp(date, { style: "long" }),
    hostname: target.hostname,
    message,
    dropped: count,
  };
  return {
    ...target,
    payload: `${JSON.stringify(record)}\n`,
  };
}

function writeFileTransportWarning(message: string, synchronous: boolean): boolean {
  try {
    const redactedMessage = redactSensitiveText(message);
    const line = `${formatConsoleDiagnosticLine({ level: "warn", message: redactedMessage })}\n`;
    if (synchronous) {
      fs.writeSync(process.stderr.fd, line);
    } else {
      process.stderr.write(line);
    }
    return true;
  } catch {
    return false;
  }
}

function warnAboutRotationFailure(entry: FileLogQueueEntry, synchronous: boolean): void {
  if (warnedRotationFiles.get(entry.file) === entry.maxFileBytes) {
    return;
  }
  warnedRotationFiles.set(entry.file, entry.maxFileBytes);
  const message = `[openclaw] log file rotation failed; continuing writes file=${entry.file} maxFileBytes=${entry.maxFileBytes}`;
  writeFileTransportWarning(message, synchronous);
}

function warnAboutDroppedRecords(
  entry: FileLogQueueEntry,
  synchronous: boolean,
  resolutionError?: unknown,
): void {
  if (warnedAppendFiles.has(entry.file)) {
    return;
  }
  const saturated = warnedAppendFiles.size >= MAX_TRACKED_APPEND_FAILURE_FILES;
  if (saturated && appendFailureTrackingSaturated) {
    return;
  }
  const message = saturated
    ? "[openclaw] log file append failure diagnostics saturated; suppressing new file targets"
    : resolutionError !== undefined
      ? `[openclaw] log directory unavailable; records dropped (file=${entry.file}): ${coerceErrorMessage(resolutionError)}`
      : `[openclaw] log file append failed; records dropped; check that the path is a writable regular file; file=${entry.file}`;
  if (!writeFileTransportWarning(message, synchronous)) {
    return;
  }
  if (saturated) {
    appendFailureTrackingSaturated = true;
  } else {
    warnedAppendFiles.add(entry.file);
  }
}

function clearAppendFailure(entry: FileLogQueueEntry): void {
  if (warnedAppendFiles.delete(entry.file)) {
    appendFailureTrackingSaturated = false;
  }
}

function claimQueuedEntries(): QueuedWrite[] {
  const entries = Array.from(queue.values());
  queue.clear();
  nextRecordSlot = 0;
  if (droppedCount > 0 && droppedTarget) {
    entries.unshift(buildDroppedMarker(droppedTarget, droppedCount));
  }
  droppedCount = 0;
  droppedTarget = null;
  return entries;
}

function prepareWrite(
  entry: FileLogQueueEntry,
  currentBytes: number,
  synchronous: boolean,
  entries: ClaimedWrites,
  index: number,
): { payload: string; payloadBytes: number; nextIndex: number } {
  let payloadBytes = Buffer.byteLength(entry.payload, "utf8");
  let nextIndex = index + 1;
  if (synchronous) {
    return { payload: entry.payload, payloadBytes, nextIndex };
  }
  const payloads = [entry.payload];
  for (; nextIndex < entries.length; nextIndex += 1) {
    const next = entries[nextIndex];
    if (
      !next ||
      "batch" in next ||
      next.file !== entry.file ||
      next.maxFileBytes !== entry.maxFileBytes ||
      next.targetPreparation !== entry.targetPreparation
    ) {
      break;
    }
    const nextBytes = Buffer.byteLength(next.payload, "utf8");
    if (
      payloadBytes + nextBytes > MAX_APPEND_BATCH_BYTES ||
      currentBytes + payloadBytes + nextBytes > entry.maxFileBytes
    ) {
      break;
    }
    payloads.push(next.payload);
    payloadBytes += nextBytes;
  }
  return { payload: payloads.join(""), payloadBytes, nextIndex };
}

async function writeEntries(entries: ClaimedWrites): Promise<void> {
  const cursors = new Map<string, FileCursor>();
  for (let index = 0; index < entries.length;) {
    if (processExiting) {
      return;
    }
    const entry = entries[index];
    if (!entry) {
      return;
    }
    if ("batch" in entry) {
      entries[index] = undefined;
      activeIndex = ++index;
      await writeBatch(entry.batch).then(entry.resolve, entry.reject);
      continue;
    }
    let file: string;
    try {
      file = entry.targetPreparation ? await resolveTarget(entry.targetPreparation) : entry.file;
    } catch (error) {
      warnAboutDroppedRecords(entry, false, error);
      entry.payload = "";
      activeIndex = ++index;
      continue;
    }
    if (entry.targetPreparation) {
      await prepareTarget(entry.targetPreparation, false);
    }
    let cursor = cursors.get(file);
    if (!cursor) {
      cursor = { bytes: await runFileLogIO({ type: "size", file }).catch(() => 0) };
      if (processExiting) {
        return;
      }
      cursors.set(file, cursor);
    }
    const rotate =
      cursor.bytes > 0 && cursor.bytes + Buffer.byteLength(entry.payload) > entry.maxFileBytes;
    const batch = prepareWrite(entry, rotate ? 0 : cursor.bytes, false, entries, index);
    activeIndex = batch.nextIndex;
    try {
      const result = await runFileLogIO({
        type: "append",
        file,
        payload: batch.payload,
        rotate,
      });
      if (result.rotation === "rotated") {
        cursor.bytes = 0;
        warnedRotationFiles.delete(entry.file);
      } else if (result.rotation === "failed") {
        warnAboutRotationFailure(entry, false);
      }
      if (result.appended) {
        cursor.bytes += batch.payloadBytes;
        clearAppendFailure(entry);
      } else {
        warnAboutDroppedRecords(entry, false);
      }
    } catch {
      cursors.delete(file);
      warnAboutDroppedRecords(entry, false);
    } finally {
      for (; index < batch.nextIndex; index++) {
        const written = entries[index];
        if (written && "payload" in written) {
          written.payload = "";
        }
      }
    }
  }
}

function writeEntriesSync(entries: ClaimedWrites): void {
  const cursors = new Map<string, FileCursor>();
  for (let index = 0; index < entries.length;) {
    const entry = entries[index];
    if (!entry) {
      return;
    }
    if ("batch" in entry) {
      entry.reject(new Error("File log batch interrupted by synchronous shutdown"));
      index++;
      continue;
    }
    let file: string;
    try {
      file = entry.targetPreparation ? resolveTarget(entry.targetPreparation, true) : entry.file;
    } catch (error) {
      warnAboutDroppedRecords(entry, true, error);
      entry.payload = "";
      index++;
      continue;
    }
    let cursor = cursors.get(file);
    if (!cursor) {
      cursor = { bytes: getCurrentLogFileBytesSync(file) };
      cursors.set(file, cursor);
    }
    if (entry.targetPreparation) {
      prepareTarget(entry.targetPreparation, true);
    }
    if (cursor.bytes > 0 && cursor.bytes + Buffer.byteLength(entry.payload) > entry.maxFileBytes) {
      if (rotateLogFile(file)) {
        cursor.bytes = 0;
        warnedRotationFiles.delete(entry.file);
      } else {
        warnAboutRotationFailure(entry, true);
      }
    }
    const batch = prepareWrite(entry, cursor.bytes, true, entries, index);
    try {
      appendRegularFileSync({ filePath: file, content: batch.payload });
      cursor.bytes += batch.payloadBytes;
      clearAppendFailure(entry);
    } catch {
      warnAboutDroppedRecords(entry, true);
    }
    entry.payload = "";
    index = batch.nextIndex;
  }
}

async function runFlushLoop(): Promise<void> {
  for (;;) {
    if (processExiting) {
      return;
    }
    const entries = claimQueuedEntries();
    if (entries.length === 0) {
      return;
    }
    activeBatch = entries;
    activeIndex = 0;
    await writeEntries(entries);
    activeBatch = null;
    activeIndex = 0;
  }
}

function startFlush(): void {
  if (flushPromise || processExiting) {
    return;
  }
  const running = runFlushLoop().catch(() => undefined);
  flushPromise = running;
  void running.then(() => {
    flushPromise = null;
    if (queue.size > 0 || droppedCount > 0) {
      scheduleFlush();
    }
  });
}

function scheduleFlush(): void {
  if (scheduledFlush || flushPromise || processExiting) {
    return;
  }
  scheduledFlush = setImmediate(() => {
    scheduledFlush = null;
    startFlush();
  });
}

function handleProcessBeforeExit(): void {
  void flushFileLogQueue();
}

function handleProcessExit(): void {
  processExiting = true;
  drainFileLogQueueSync();
}

function installProcessHooks(): void {
  if (processHooksInstalled) {
    return;
  }
  processHooksInstalled = true;
  process.on("beforeExit", handleProcessBeforeExit);
  registerProcessExitCleanup(handleProcessExit);
}

function enqueueFileLog(entry: QueuedWrite): void {
  if (processExiting) {
    writeEntriesSync([entry]);
    return;
  }
  installProcessHooks();
  if ("batch" in entry) {
    queue.set(Symbol("file log batch"), entry);
  } else {
    const slot = nextRecordSlot;
    nextRecordSlot = (slot + 1) % DEFAULT_MAX_QUEUED_RECORDS;
    const dropped = queue.get(slot);
    if (dropped && "payload" in dropped) {
      dropped.payload = "";
      droppedTarget ??= dropped;
      droppedCount += 1;
      queue.delete(slot);
    }
    queue.set(slot, entry);
  }
  scheduleFlush();
}

async function flushFileLogQueue(): Promise<void> {
  for (;;) {
    if (scheduledFlush) {
      clearImmediate(scheduledFlush);
      scheduledFlush = null;
    }
    if (!flushPromise && (queue.size > 0 || droppedCount > 0)) {
      startFlush();
    }
    const running = flushPromise;
    if (!running) {
      return;
    }
    await running;
  }
}

function drainFileLogQueueSync(): void {
  if (scheduledFlush) {
    clearImmediate(scheduledFlush);
    scheduledFlush = null;
  }
  const entries = activeBatch ? activeBatch.slice(activeIndex) : [];
  activeBatch = null;
  activeIndex = 0;
  entries.push(...claimQueuedEntries());
  writeEntriesSync(entries);
}

export const fileLogTransport = resolveGlobalSingleton(
  Symbol.for("openclaw.fileLogTransport"),
  () => {
    if (process.env.VITEST !== "true") {
      installProcessHooks();
    }
    return {
      prepareTarget: (
        file: string,
        rolling: boolean,
        defaultRoot: boolean | DefaultFileLogRootPreparation = false,
      ): FileLogTargetPreparation => ({
        file,
        rolling,
        prepared: false,
        ...(defaultRoot
          ? {
              defaultRoot:
                typeof defaultRoot === "boolean"
                  ? { options: { stateDir: resolveStateDir() } }
                  : defaultRoot,
            }
          : {}),
      }),
      resolveTarget,
      resolveExistingTarget: (target: FileLogTargetPreparation): string | undefined => {
        const root = target.defaultRoot;
        if (!root) {
          return target.file;
        }
        return root.directory === undefined
          ? resolveExistingDefaultFileLogTarget(target.file, root.options)
          : path.join(root.directory, target.file);
      },
      drainSync: drainFileLogQueueSync,
      enqueue: (entry: FileLogQueueEntry) => enqueueFileLog(entry),
      writeBatch: (batch: FileLogBatch) =>
        new Promise<void>((resolve, reject) => {
          enqueueFileLog({ batch, resolve, reject });
        }),
      installSync: installFileLogSync,
      flush: flushFileLogQueue,
    };
  },
);
