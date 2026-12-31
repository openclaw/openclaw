import fs from "node:fs";
import { registerProcessExitCleanup } from "../infra/process-exit-cleanup.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { formatConsoleDiagnosticLine } from "./json-console-line.js";

const DEFAULT_MAX_QUEUED_LINES = 4_096;
const DEFAULT_MAX_QUEUED_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_BATCH_BYTES = 64 * 1024;
const BOUND_NATIVE_FUNCTION_SOURCE = "function () { [native code] }";

type NativeWriteAsync = (
  fd: number,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number | null,
  callback: (err: NodeJS.ErrnoException | null, bytesWritten: number) => void,
) => void;

type NativeWriteSync = (fd: number, buffer: Buffer, offset: number, length: number) => number;

export type AsyncFdWriterOptions = {
  maxQueuedLines?: number;
  maxQueuedBytes?: number;
  maxBatchBytes?: number;
  writeAsync?: NativeWriteAsync;
  writeSync?: NativeWriteSync;
  onError?: (err: NodeJS.ErrnoException) => void;
};

export type AsyncFdWriter = {
  enqueue: (chunk: string) => void;
  flush: () => Promise<void>;
  drainSync: () => void;
  hasPending: () => boolean;
};

const nativeConsole = console;
const nativeConsoleMethods = new Set<unknown>(
  [console.log, console.info, console.warn, console.error, console.debug].filter((fn) => {
    try {
      return Function.prototype.toString.call(fn) === BOUND_NATIVE_FUNCTION_SOURCE;
    } catch {
      return false;
    }
  }),
);

function formatDroppedMarker(count: number): string {
  const message = `[openclaw] console output queue overflow; dropped ${count} line${count === 1 ? "" : "s"}`;
  return `${formatConsoleDiagnosticLine({ level: "warn", message })}\n`;
}

function formatWriteFailureMarker(count: number, errorCode?: string): string {
  const codeSuffix = errorCode ? ` (${errorCode})` : "";
  const message = `[openclaw] console output write failed${codeSuffix}; dropped ${count} batch${count === 1 ? "" : "es"}`;
  return `${formatConsoleDiagnosticLine({ level: "warn", message })}\n`;
}

function readErrnoCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") {
    return undefined;
  }
  const code: unknown = Reflect.get(err, "code");
  return typeof code === "string" ? code : undefined;
}

function writeBufferSync(fd: number, buffer: Buffer, writeSync: NativeWriteSync): void {
  let offset = 0;
  while (offset < buffer.length) {
    try {
      const written = writeSync(fd, buffer, offset, buffer.length - offset);
      if (written <= 0) {
        return;
      }
      offset += written;
    } catch (err) {
      if (readErrnoCode(err) === "EINTR") {
        continue;
      }
      return;
    }
  }
}

type ClaimedBatch = {
  text: string;
  includesLineBreak: boolean;
  includesDropped: number;
  includesFailed: number;
  includesFailedCode?: string;
};

export function createAsyncFdWriter(fd: number, options: AsyncFdWriterOptions = {}): AsyncFdWriter {
  const maxQueuedLines = options.maxQueuedLines ?? DEFAULT_MAX_QUEUED_LINES;
  const maxQueuedBytes = options.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES;
  const maxBatchBytes = options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES;
  const writeAsync: NativeWriteAsync = options.writeAsync ?? fs.write;
  const writeSync: NativeWriteSync = options.writeSync ?? fs.writeSync;
  const onError = options.onError;

  const queue: Array<{ text: string; bytes: number } | undefined> = [];
  let queueHead = 0;
  let queuedBytes = 0;
  let droppedCount = 0;
  let failedBatches = 0;
  let lastWriteErrorCode: string | undefined;
  let needsLineBreak = false;
  let writing = false;
  let writeInFlight = false;
  let activeBuffer: Buffer | null = null;
  let activeOffset = 0;
  let activeBatchMeta: Omit<ClaimedBatch, "text"> | null = null;
  let scheduled: NodeJS.Immediate | null = null;
  let exiting = false;
  let exitBlockedByInFlight = false;
  const flushWaiters: Array<() => void> = [];

  const queuedLength = () => queue.length - queueHead;

  const clearQueue = () => {
    queue.length = 0;
    queueHead = 0;
    queuedBytes = 0;
    droppedCount = 0;
    failedBatches = 0;
    lastWriteErrorCode = undefined;
    needsLineBreak = false;
  };

  const shiftQueued = () => {
    const item = queue[queueHead];
    if (!item) {
      return undefined;
    }
    queue[queueHead] = undefined;
    queueHead += 1;
    queuedBytes -= item.bytes;
    if (queueHead === queue.length) {
      queue.length = 0;
      queueHead = 0;
    } else if (queueHead >= 1_024 && queueHead * 2 >= queue.length) {
      queue.splice(0, queueHead);
      queueHead = 0;
    }
    return item;
  };

  const resolveWaiters = () => {
    if (flushWaiters.length === 0) {
      return;
    }
    const waiters = flushWaiters.splice(0);
    for (const resolve of waiters) {
      resolve();
    }
  };

  const resolveWaitersIfIdle = () => {
    if (writing || scheduled !== null || queuedLength() > 0 || droppedCount > 0) {
      return;
    }
    resolveWaiters();
  };

  const claimBatch = (maxBytes: number): ClaimedBatch | undefined => {
    if (queuedLength() === 0 && droppedCount === 0) {
      return undefined;
    }
    const parts: string[] = [];
    let batchBytes = 0;
    const includesLineBreak = needsLineBreak;
    if (needsLineBreak) {
      needsLineBreak = false;
      parts.push("\n");
      batchBytes += 1;
    }
    const includesFailed = failedBatches;
    const includesFailedCode = lastWriteErrorCode;
    if (failedBatches > 0) {
      const marker = formatWriteFailureMarker(failedBatches, lastWriteErrorCode);
      failedBatches = 0;
      lastWriteErrorCode = undefined;
      parts.push(marker);
      batchBytes += Buffer.byteLength(marker, "utf8");
    }
    const includesDropped = droppedCount;
    if (droppedCount > 0) {
      const marker = formatDroppedMarker(droppedCount);
      droppedCount = 0;
      parts.push(marker);
      batchBytes += Buffer.byteLength(marker, "utf8");
    }
    while (queuedLength() > 0) {
      const next = queue[queueHead];
      if (!next) {
        break;
      }
      if (parts.length > 0 && batchBytes + next.bytes > maxBytes) {
        break;
      }
      shiftQueued();
      parts.push(next.text);
      batchBytes += next.bytes;
      if (batchBytes >= maxBytes) {
        break;
      }
    }
    if (parts.length === 0) {
      return undefined;
    }
    return {
      text: parts.join(""),
      includesLineBreak,
      includesDropped,
      includesFailed,
      includesFailedCode,
    };
  };

  const writeSlice = (buffer: Buffer, offset: number) => {
    activeBuffer = buffer;
    activeOffset = offset;
    const chunkLength = Math.min(buffer.length - offset, maxBatchBytes);
    try {
      writeInFlight = true;
      writeAsync(fd, buffer, offset, chunkLength, null, (err, bytesWritten) => {
        writeInFlight = false;
        if (err) {
          if (err.code === "EINTR") {
            if (!exiting) {
              writeSlice(buffer, offset);
            }
            return;
          }
          const failedMeta = activeBatchMeta;
          activeBuffer = null;
          activeOffset = 0;
          activeBatchMeta = null;
          writing = false;
          if (err.code === "EBADF" || err.code === "EPIPE" || err.code === "EIO") {
            clearQueue();
            onError?.(err);
            resolveWaitersIfIdle();
            return;
          }
          if (offset > 0) {
            if (buffer[offset - 1] !== 0x0a) {
              needsLineBreak = true;
            }
          } else if (failedMeta) {
            if (failedMeta.includesLineBreak) {
              needsLineBreak = true;
            }
            droppedCount += failedMeta.includesDropped;
            failedBatches += failedMeta.includesFailed;
          }
          failedBatches += 1;
          lastWriteErrorCode = err.code ?? failedMeta?.includesFailedCode ?? "error";
          onError?.(err);
          if (!exiting && queuedLength() > 0) {
            startWrite();
            return;
          }
          resolveWaitersIfIdle();
          return;
        }
        const nextOffset = offset + bytesWritten;
        activeOffset = nextOffset;
        if (bytesWritten > 0 && nextOffset < buffer.length) {
          if (!exiting) {
            writeSlice(buffer, nextOffset);
          }
          return;
        }
        activeBuffer = null;
        activeOffset = 0;
        activeBatchMeta = null;
        writing = false;
        if (!exiting && (queuedLength() > 0 || droppedCount > 0)) {
          startWrite();
          return;
        }
        resolveWaitersIfIdle();
      });
    } catch {
      writeInFlight = false;
      activeBuffer = null;
      activeOffset = 0;
      activeBatchMeta = null;
      writing = false;
      resolveWaitersIfIdle();
    }
  };

  const startWrite = () => {
    if (scheduled) {
      clearImmediate(scheduled);
      scheduled = null;
    }
    if (exiting || writing) {
      return;
    }
    const batch = claimBatch(maxBatchBytes);
    if (!batch) {
      resolveWaitersIfIdle();
      return;
    }
    writing = true;
    activeBatchMeta = {
      includesLineBreak: batch.includesLineBreak,
      includesDropped: batch.includesDropped,
      includesFailed: batch.includesFailed,
      includesFailedCode: batch.includesFailedCode,
    };
    writeSlice(Buffer.from(batch.text, "utf8"), 0);
  };

  const scheduleWrite = () => {
    if (exiting || writing || scheduled !== null) {
      return;
    }
    scheduled = setImmediate(() => {
      scheduled = null;
      startWrite();
    });
  };

  return {
    enqueue(chunk: string) {
      if (exiting) {
        if (!exitBlockedByInFlight) {
          writeBufferSync(fd, Buffer.from(chunk, "utf8"), writeSync);
        }
        return;
      }
      const bytes = Buffer.byteLength(chunk, "utf8");
      if (bytes > maxQueuedBytes) {
        droppedCount += 1;
        scheduleWrite();
        return;
      }
      for (;;) {
        if (
          queuedLength() === 0 ||
          (queuedLength() < maxQueuedLines && queuedBytes + bytes <= maxQueuedBytes)
        ) {
          break;
        }
        shiftQueued();
        droppedCount += 1;
      }
      queue.push({ text: chunk, bytes });
      queuedBytes += bytes;
      scheduleWrite();
    },
    flush() {
      if (exiting) {
        return Promise.resolve();
      }
      if (scheduled) {
        clearImmediate(scheduled);
        scheduled = null;
      }
      if (!writing && (queuedLength() > 0 || droppedCount > 0)) {
        startWrite();
      }
      if (!writing && scheduled === null && queuedLength() === 0 && droppedCount === 0) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        flushWaiters.push(resolve);
      });
    },
    drainSync() {
      exiting = true;
      if (scheduled) {
        clearImmediate(scheduled);
        scheduled = null;
      }
      if (writeInFlight) {
        exitBlockedByInFlight = true;
        clearQueue();
        activeBuffer = null;
        activeOffset = 0;
        activeBatchMeta = null;
        writing = false;
        resolveWaiters();
        return;
      }
      if (activeBuffer && activeOffset < activeBuffer.length) {
        writeBufferSync(fd, activeBuffer.subarray(activeOffset), writeSync);
      }
      activeBuffer = null;
      activeOffset = 0;
      activeBatchMeta = null;
      writing = false;
      for (;;) {
        const batch = claimBatch(maxBatchBytes);
        if (!batch) {
          break;
        }
        writeBufferSync(fd, Buffer.from(batch.text, "utf8"), writeSync);
      }
      resolveWaiters();
    },
    hasPending() {
      return writing || scheduled !== null || queuedLength() > 0 || droppedCount > 0;
    },
  };
}

type StdioTarget = "stdout" | "stderr";

type RegularFileTarget = {
  fd: number;
  fileKey: string;
  stream: NodeJS.WriteStream;
};

type VerifiedWriterEntry = {
  stream: NodeJS.WriteStream;
  verified: boolean;
};

type StdioTransportState = {
  enabled: boolean;
  regularFileCache: WeakMap<object, { fd: number; target?: RegularFileTarget }>;
  verifiedWriters: WeakMap<object, VerifiedWriterEntry>;
  writers: Map<string, AsyncFdWriter>;
  hooksInstalled: boolean;
};

const transportState = resolveGlobalSingleton<StdioTransportState>(
  Symbol.for("openclaw.consoleStdioTransport"),
  () => ({
    enabled: false,
    regularFileCache: new WeakMap(),
    verifiedWriters: new WeakMap(),
    writers: new Map(),
    hooksInstalled: false,
  }),
);

export function setAsyncRegularFileConsoleEnabled(enabled: boolean): void {
  transportState.enabled = enabled;
}

function installProcessHooks(): void {
  if (transportState.hooksInstalled) {
    return;
  }
  transportState.hooksInstalled = true;
  process.on("beforeExit", () => {
    void flushConsoleStdioTransport();
  });
  registerProcessExitCleanup(() => {
    for (const writer of transportState.writers.values()) {
      writer.drainSync();
    }
  });
}

function getRegularFileStdioTarget(stream: NodeJS.WriteStream): RegularFileTarget | undefined {
  if (stream.isTTY || Object.hasOwn(stream, "write")) {
    return undefined;
  }
  const fd: unknown = Reflect.get(stream, "fd");
  if (typeof fd !== "number" || !Number.isInteger(fd) || fd < 0) {
    return undefined;
  }
  const cached = transportState.regularFileCache.get(stream);
  if (cached && cached.fd === fd) {
    return cached.target;
  }
  let target: RegularFileTarget | undefined;
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (stat.isFile()) {
      target = { fd, fileKey: `${stat.dev}:${stat.ino}`, stream };
    }
  } catch {}
  transportState.regularFileCache.set(stream, { fd, target });
  return target;
}

function handleAsyncWriteError(target: RegularFileTarget, err: NodeJS.ErrnoException): void {
  if ((err.code === "EPIPE" || err.code === "EIO") && target.stream.listenerCount("error") > 0) {
    target.stream.emit("error", err);
  }
}

function getWriterForTarget(target: RegularFileTarget): AsyncFdWriter {
  let writer = transportState.writers.get(target.fileKey);
  if (!writer) {
    installProcessHooks();
    writer = createAsyncFdWriter(target.fd, {
      onError: (err) => handleAsyncWriteError(target, err),
    });
    transportState.writers.set(target.fileKey, writer);
  }
  return writer;
}

function probeConsoleWriter(
  resolved: RegularFileTarget,
  line: string,
  writer: (...args: unknown[]) => void,
): boolean {
  const stream = resolved.stream;
  const expected = `${line}\n`;
  const proto: unknown = Object.getPrototypeOf(stream);
  const protoWrite = proto && typeof proto === "object" ? Reflect.get(proto, "write") : undefined;
  if (typeof protoWrite !== "function") {
    transportState.verifiedWriters.set(writer, { stream, verified: false });
    return false;
  }
  transportState.verifiedWriters.set(writer, { stream, verified: false });
  let matched = false;
  let sawOtherWrite = false;
  const writeProbe = function (this: NodeJS.WriteStream, chunk: unknown, ...rest: unknown[]) {
    if (!matched && !sawOtherWrite && typeof chunk === "string" && chunk === expected) {
      matched = true;
      getWriterForTarget(resolved).enqueue(chunk);
      return true;
    }
    sawOtherWrite = true;
    return Boolean(Reflect.apply(protoWrite, this, [chunk, ...rest]));
  };
  Object.defineProperty(stream, "write", {
    value: writeProbe,
    configurable: true,
    writable: true,
  });
  try {
    writer.call(console, line);
  } finally {
    Reflect.deleteProperty(stream, "write");
  }
  transportState.verifiedWriters.set(writer, { stream, verified: matched && !sawOtherWrite });
  return true;
}

export function tryWriteAsyncRegularFileConsoleLine(
  target: StdioTarget,
  line: string,
  writer?: (...args: unknown[]) => void,
): boolean {
  if (!transportState.enabled) {
    return false;
  }
  const stream = target === "stderr" ? process.stderr : process.stdout;
  const resolved = getRegularFileStdioTarget(stream);
  if (!resolved) {
    return false;
  }
  if (writer !== undefined) {
    if (console !== nativeConsole || !nativeConsoleMethods.has(writer)) {
      return false;
    }
    const cached = transportState.verifiedWriters.get(writer);
    if (cached && cached.stream === stream) {
      if (!cached.verified) {
        return false;
      }
    } else {
      return probeConsoleWriter(resolved, line, writer);
    }
  }
  getWriterForTarget(resolved).enqueue(`${line}\n`);
  return true;
}

export async function flushConsoleStdioTransport(): Promise<void> {
  if (transportState.writers.size === 0) {
    return;
  }
  await Promise.all(Array.from(transportState.writers.values(), (writer) => writer.flush()));
}
