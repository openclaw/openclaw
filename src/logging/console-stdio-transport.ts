import fs from "node:fs";
import { registerProcessExitCleanup } from "../infra/process-exit-cleanup.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { formatConsoleDiagnosticLine } from "./json-console-line.js";

const DEFAULT_MAX_QUEUED_LINES = 4_096;
const DEFAULT_MAX_QUEUED_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_BATCH_BYTES = 64 * 1024;

type NativeWriteAsync = (
  fd: number,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number | null,
  callback: (err: NodeJS.ErrnoException | null, bytesWritten: number) => void,
) => void;

type NativeWriteSync = (fd: number, buffer: Buffer, offset: number, length: number) => number;

export type AsyncFdTarget = {
  fd: number;
  stream?: NodeJS.WriteStream;
};

export type AsyncFdWriterOptions = {
  maxQueuedLines?: number;
  maxQueuedBytes?: number;
  maxBatchBytes?: number;
  writeAsync?: NativeWriteAsync;
  writeSync?: NativeWriteSync;
  isProcessExiting?: () => boolean;
  onError?: (err: NodeJS.ErrnoException, target: AsyncFdTarget) => void;
  onWriteSuccess?: () => void;
};

export type AsyncFdWriter = {
  enqueue: (chunk: string | Buffer, target?: AsyncFdTarget) => void;
  flush: () => Promise<void>;
  drainSync: () => void;
  hasPending: () => boolean;
};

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

type QueuedEntry = {
  buffer: Buffer;
  target: AsyncFdTarget;
};

type ClaimedBatch = {
  buffer: Buffer;
  target: AsyncFdTarget;
  includesLineBreak: boolean;
  includesDropped: number;
  includesFailed: number;
  includesFailedCode?: string;
};

export function createAsyncFdWriter(fd: number, options: AsyncFdWriterOptions = {}): AsyncFdWriter {
  const defaultTarget: AsyncFdTarget = { fd };
  const maxQueuedLines = options.maxQueuedLines ?? DEFAULT_MAX_QUEUED_LINES;
  const maxQueuedBytes = options.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES;
  const maxBatchBytes = options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES;
  const writeAsync: NativeWriteAsync = options.writeAsync ?? fs.write;
  const writeSync: NativeWriteSync = options.writeSync ?? fs.writeSync;
  const isProcessExiting = options.isProcessExiting ?? (() => false);
  const onError = options.onError;
  const onWriteSuccess = options.onWriteSuccess;

  const queue: Array<QueuedEntry | undefined> = [];
  let queueHead = 0;
  let queuedBytes = 0;
  let droppedCount = 0;
  let failedBatches = 0;
  let lastWriteErrorCode: string | undefined;
  let lastTarget: AsyncFdTarget = defaultTarget;
  let needsLineBreak = false;
  let writing = false;
  let writeInFlight = false;
  let activeBuffer: Buffer | null = null;
  let activeOffset = 0;
  let activeTarget: AsyncFdTarget = defaultTarget;
  let activeBatchMeta: Omit<ClaimedBatch, "buffer" | "target"> | null = null;
  let scheduled: NodeJS.Immediate | null = null;
  let exiting = false;
  let exitBlockedByInFlight = false;
  const flushWaiters: Array<() => void> = [];

  const queuedLength = () => queue.length - queueHead;
  const isExiting = () => exiting || isProcessExiting();

  const clearQueue = () => {
    queue.length = 0;
    queueHead = 0;
    queuedBytes = 0;
    droppedCount = 0;
    failedBatches = 0;
    lastWriteErrorCode = undefined;
  };

  const dropQueuedForFd = (failingFd: number) => {
    const remaining: QueuedEntry[] = [];
    let nextBytes = 0;
    for (let i = queueHead; i < queue.length; i += 1) {
      const item = queue[i];
      if (item && item.target.fd !== failingFd) {
        remaining.push(item);
        nextBytes += item.buffer.length;
      }
    }
    queue.length = 0;
    queueHead = 0;
    queuedBytes = nextBytes;
    for (const item of remaining) {
      queue.push(item);
    }
  };

  const shiftQueued = () => {
    const item = queue[queueHead];
    if (!item) {
      return undefined;
    }
    queue[queueHead] = undefined;
    queueHead += 1;
    queuedBytes -= item.buffer.length;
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
    if (writing || scheduled !== null) {
      return;
    }
    resolveWaiters();
  };

  const claimBatch = (maxBytes: number): ClaimedBatch | undefined => {
    if (queuedLength() === 0 && droppedCount === 0) {
      return undefined;
    }
    const firstItem = queue[queueHead];
    const target = firstItem ? firstItem.target : lastTarget;
    const parts: Buffer[] = [];
    let batchBytes = 0;
    const includesLineBreak = needsLineBreak;
    if (needsLineBreak) {
      needsLineBreak = false;
      parts.push(Buffer.from("\n", "utf8"));
      batchBytes += 1;
    }
    const includesFailed = failedBatches;
    const includesFailedCode = lastWriteErrorCode;
    if (failedBatches > 0) {
      const marker = Buffer.from(
        formatWriteFailureMarker(failedBatches, lastWriteErrorCode),
        "utf8",
      );
      failedBatches = 0;
      lastWriteErrorCode = undefined;
      parts.push(marker);
      batchBytes += marker.length;
    }
    const includesDropped = droppedCount;
    if (droppedCount > 0) {
      const marker = Buffer.from(formatDroppedMarker(droppedCount), "utf8");
      droppedCount = 0;
      parts.push(marker);
      batchBytes += marker.length;
    }
    let includedRecords = 0;
    while (queuedLength() > 0) {
      const next = queue[queueHead];
      if (!next) {
        break;
      }
      if (next.target.fd !== target.fd || next.target.stream !== target.stream) {
        break;
      }
      if (includedRecords > 0 && batchBytes + next.buffer.length > maxBytes) {
        break;
      }
      shiftQueued();
      parts.push(next.buffer);
      batchBytes += next.buffer.length;
      includedRecords += 1;
      if (batchBytes >= maxBytes) {
        break;
      }
    }
    if (parts.length === 0) {
      return undefined;
    }
    return {
      buffer: parts.length === 1 ? parts[0]! : Buffer.concat(parts, batchBytes),
      target,
      includesLineBreak,
      includesDropped,
      includesFailed,
      includesFailedCode,
    };
  };

  const writeSlice = (buffer: Buffer, offset: number, target: AsyncFdTarget) => {
    activeBuffer = buffer;
    activeOffset = offset;
    activeTarget = target;
    const chunkLength = Math.min(buffer.length - offset, maxBatchBytes);
    try {
      writeInFlight = true;
      writeAsync(target.fd, buffer, offset, chunkLength, null, (err, bytesWritten) => {
        writeInFlight = false;
        if (err) {
          if (err.code === "EINTR") {
            if (!isExiting()) {
              writeSlice(buffer, offset, target);
            }
            return;
          }
          const failedMeta = activeBatchMeta;
          activeBuffer = null;
          activeOffset = 0;
          activeBatchMeta = null;
          writing = false;
          if (offset > 0) {
            if (buffer[offset - 1] !== 0x0a) {
              needsLineBreak = true;
            }
          } else if (failedMeta) {
            if (failedMeta.includesLineBreak) {
              needsLineBreak = true;
            }
            droppedCount += failedMeta.includesDropped;
          }
          if (err.code === "EBADF" || err.code === "EPIPE" || err.code === "EIO") {
            dropQueuedForFd(target.fd);
            onError?.(err, target);
            if (!isExiting() && queuedLength() > 0) {
              startWrite();
              return;
            }
            resolveWaitersIfIdle();
            return;
          }
          if (offset === 0 && failedMeta) {
            failedBatches += failedMeta.includesFailed;
          }
          failedBatches += 1;
          lastWriteErrorCode = err.code ?? failedMeta?.includesFailedCode ?? "error";
          onError?.(err, target);
          if (!isExiting() && queuedLength() > 0) {
            startWrite();
            return;
          }
          resolveWaitersIfIdle();
          return;
        }
        if (bytesWritten > 0) {
          onWriteSuccess?.();
        }
        const nextOffset = offset + bytesWritten;
        activeOffset = nextOffset;
        if (bytesWritten > 0 && nextOffset < buffer.length) {
          if (!isExiting()) {
            writeSlice(buffer, nextOffset, target);
          }
          return;
        }
        activeBuffer = null;
        activeOffset = 0;
        activeBatchMeta = null;
        writing = false;
        if (!isExiting() && (queuedLength() > 0 || droppedCount > 0)) {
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
    if (isExiting() || writing) {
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
    writeSlice(batch.buffer, 0, batch.target);
  };

  const scheduleWrite = () => {
    if (isExiting() || writing || scheduled !== null) {
      return;
    }
    scheduled = setImmediate(() => {
      scheduled = null;
      startWrite();
    });
  };

  return {
    enqueue(chunk: string | Buffer, target?: AsyncFdTarget) {
      const resolvedTarget = target ?? defaultTarget;
      lastTarget = resolvedTarget;
      const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
      if (buffer.length === 0) {
        return;
      }
      if (isExiting()) {
        if (!exitBlockedByInFlight) {
          if (needsLineBreak) {
            needsLineBreak = false;
            writeBufferSync(resolvedTarget.fd, Buffer.from("\n", "utf8"), writeSync);
          }
          writeBufferSync(resolvedTarget.fd, buffer, writeSync);
        }
        return;
      }
      if (buffer.length > maxQueuedBytes) {
        droppedCount += 1;
        scheduleWrite();
        return;
      }
      for (;;) {
        if (
          queuedLength() === 0 ||
          (queuedLength() < maxQueuedLines && queuedBytes + buffer.length <= maxQueuedBytes)
        ) {
          break;
        }
        shiftQueued();
        droppedCount += 1;
      }
      queue.push({ buffer, target: resolvedTarget });
      queuedBytes += buffer.length;
      scheduleWrite();
    },
    flush() {
      if (isExiting()) {
        return Promise.resolve();
      }
      if (scheduled) {
        clearImmediate(scheduled);
        scheduled = null;
      }
      if (!writing && (queuedLength() > 0 || (droppedCount > 0 && failedBatches === 0))) {
        startWrite();
      }
      if (!writing && scheduled === null) {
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
        writeBufferSync(activeTarget.fd, activeBuffer.subarray(activeOffset), writeSync);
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
        writeBufferSync(batch.target.fd, batch.buffer, writeSync);
      }
      resolveWaiters();
    },
    hasPending() {
      return writing || scheduled !== null || queuedLength() > 0;
    },
  };
}

type RegularFileTarget = {
  fd: number;
  fileKey: string;
  stream: NodeJS.WriteStream;
};

type PatchedStreamEntry = {
  stream: NodeJS.WriteStream;
  target: RegularFileTarget;
};

type StdioTransportState = {
  enabled: boolean;
  exiting: boolean;
  hooksInstalled: boolean;
  patchedStreams: Map<NodeJS.WriteStream, PatchedStreamEntry>;
  writers: Map<string, AsyncFdWriter>;
  reportedExternalFailureKeys: Set<string>;
};

const transportState = resolveGlobalSingleton<StdioTransportState>(
  Symbol.for("openclaw.consoleStdioTransport"),
  () => ({
    enabled: false,
    exiting: false,
    hooksInstalled: false,
    patchedStreams: new Map(),
    writers: new Map(),
    reportedExternalFailureKeys: new Set(),
  }),
);

function resolveRegularFileTarget(stream: NodeJS.WriteStream): RegularFileTarget | undefined {
  if (stream.isTTY) {
    return undefined;
  }
  const fd: unknown = Reflect.get(stream, "fd");
  if (typeof fd !== "number" || !Number.isInteger(fd) || fd < 0) {
    return undefined;
  }
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (stat.isFile()) {
      return { fd, fileKey: `${stat.dev}:${stat.ino}`, stream };
    }
  } catch {}
  return undefined;
}

function reportExternalWriteFailure(
  fileKey: string,
  target: AsyncFdTarget,
  err: NodeJS.ErrnoException,
): void {
  if (target.stream === process.stderr || transportState.reportedExternalFailureKeys.has(fileKey)) {
    return;
  }
  const stderrPatched = transportState.patchedStreams.get(process.stderr);
  if (stderrPatched) {
    if (stderrPatched.target.fileKey === fileKey) {
      return;
    }
    transportState.reportedExternalFailureKeys.add(fileKey);
    const stderrWriter = getWriterForTarget(stderrPatched.target);
    stderrWriter.enqueue(formatWriteFailureMarker(1, err.code), {
      fd: stderrPatched.target.fd,
      stream: process.stderr,
    });
    return;
  }
  const stderrTarget = resolveRegularFileTarget(process.stderr);
  if (stderrTarget) {
    if (stderrTarget.fileKey === fileKey) {
      return;
    }
    transportState.reportedExternalFailureKeys.add(fileKey);
    const stderrWriter = getWriterForTarget(stderrTarget);
    stderrWriter.enqueue(formatWriteFailureMarker(1, err.code), {
      fd: stderrTarget.fd,
      stream: process.stderr,
    });
    return;
  }
  transportState.reportedExternalFailureKeys.add(fileKey);
  try {
    process.stderr.write(formatWriteFailureMarker(1, err.code));
  } catch {}
}

function handleAsyncWriteError(
  fileKey: string,
  target: AsyncFdTarget,
  err: NodeJS.ErrnoException,
): void {
  if (err.code === "EPIPE" || err.code === "EIO") {
    if (target.stream && target.stream.listenerCount("error") > 0) {
      target.stream.emit("error", err);
    }
    return;
  }
  reportExternalWriteFailure(fileKey, target, err);
}

function getWriterForTarget(target: RegularFileTarget): AsyncFdWriter {
  let writer = transportState.writers.get(target.fileKey);
  if (!writer) {
    writer = createAsyncFdWriter(target.fd, {
      isProcessExiting: () => transportState.exiting,
      onError: (err, failingTarget) => handleAsyncWriteError(target.fileKey, failingTarget, err),
      onWriteSuccess: () => {
        transportState.reportedExternalFailureKeys.delete(target.fileKey);
      },
    });
    transportState.writers.set(target.fileKey, writer);
  }
  return writer;
}

function installProcessHooks(): void {
  if (transportState.hooksInstalled) {
    return;
  }
  transportState.hooksInstalled = true;
  process.on("beforeExit", () => {
    const hasPending = Array.from(transportState.writers.values()).some((writer) =>
      writer.hasPending(),
    );
    if (hasPending) {
      void flushConsoleStdioTransport();
    }
  });
  registerProcessExitCleanup(() => {
    transportState.exiting = true;
    for (const writer of transportState.writers.values()) {
      writer.drainSync();
    }
  });
}

function attachStreamAsyncWrite(stream: NodeJS.WriteStream): void {
  if (transportState.patchedStreams.has(stream)) {
    return;
  }
  if (Object.hasOwn(stream, "write") || Object.hasOwn(stream, "_write")) {
    return;
  }
  const target = resolveRegularFileTarget(stream);
  if (!target) {
    return;
  }
  const asyncWrite = function (
    chunk: string | Uint8Array,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    const buffer =
      typeof chunk === "string"
        ? Buffer.from(chunk, encoding)
        : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    getWriterForTarget(target).enqueue(buffer, { fd: target.fd, stream });
    callback();
  };
  Object.defineProperty(stream, "_write", {
    value: asyncWrite,
    configurable: true,
    writable: true,
  });
  transportState.patchedStreams.set(stream, { stream, target });
}

function detachPatchedStreams(): void {
  for (const stream of transportState.patchedStreams.keys()) {
    Reflect.deleteProperty(stream, "_write");
  }
  transportState.patchedStreams.clear();
}

export function setAsyncRegularFileConsoleEnabled(enabled: boolean): void {
  transportState.enabled = enabled;
  if (!enabled) {
    detachPatchedStreams();
    return;
  }
  installProcessHooks();
  attachStreamAsyncWrite(process.stdout);
  attachStreamAsyncWrite(process.stderr);
}

export async function flushConsoleStdioTransport(): Promise<void> {
  if (transportState.writers.size === 0) {
    return;
  }
  await Promise.all(Array.from(transportState.writers.values(), (writer) => writer.flush()));
  const followUp = Array.from(transportState.writers.values()).filter((writer) =>
    writer.hasPending(),
  );
  if (followUp.length > 0) {
    await Promise.all(followUp.map((writer) => writer.flush()));
  }
}
