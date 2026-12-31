import fs from "node:fs";
import { registerProcessExitCleanup } from "../infra/process-exit-cleanup.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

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

export type AsyncFdWriterOptions = {
  maxQueuedLines?: number;
  maxQueuedBytes?: number;
  maxBatchBytes?: number;
  writeAsync?: NativeWriteAsync;
  writeSync?: NativeWriteSync;
};

export type AsyncFdWriter = {
  enqueue: (chunk: string) => void;
  flush: () => Promise<void>;
  drainSync: () => void;
  hasPending: () => boolean;
};

const nativeConsole = console;
const nativeConsoleMethods = new Set<unknown>([
  console.log,
  console.info,
  console.warn,
  console.error,
  console.debug,
]);

function formatDroppedMarker(count: number): string {
  return `[openclaw] console output queue overflow; dropped ${count} oldest line${count === 1 ? "" : "s"}\n`;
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

export function createAsyncFdWriter(fd: number, options: AsyncFdWriterOptions = {}): AsyncFdWriter {
  const maxQueuedLines = options.maxQueuedLines ?? DEFAULT_MAX_QUEUED_LINES;
  const maxQueuedBytes = options.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES;
  const maxBatchBytes = options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES;
  const writeAsync: NativeWriteAsync = options.writeAsync ?? fs.write;
  const writeSync: NativeWriteSync = options.writeSync ?? fs.writeSync;

  const queue: Array<{ text: string; bytes: number } | undefined> = [];
  let queueHead = 0;
  let queuedBytes = 0;
  let droppedCount = 0;
  let writing = false;
  let writeInFlight = false;
  let activeBuffer: Buffer | null = null;
  let activeOffset = 0;
  let scheduled: NodeJS.Immediate | null = null;
  let exiting = false;
  const flushWaiters: Array<() => void> = [];

  const queuedLength = () => queue.length - queueHead;

  const clearQueue = () => {
    queue.length = 0;
    queueHead = 0;
    queuedBytes = 0;
    droppedCount = 0;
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

  const resolveWaitersIfIdle = () => {
    if (writing || scheduled !== null || queuedLength() > 0 || droppedCount > 0) {
      return;
    }
    if (flushWaiters.length === 0) {
      return;
    }
    const waiters = flushWaiters.splice(0);
    for (const resolve of waiters) {
      resolve();
    }
  };

  const claimBatch = (maxBytes: number): string | undefined => {
    const parts: string[] = [];
    let batchBytes = 0;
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
    return parts.length > 0 ? parts.join("") : undefined;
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
          activeBuffer = null;
          activeOffset = 0;
          writing = false;
          if (err.code === "EBADF" || err.code === "EPIPE") {
            clearQueue();
          } else if (!exiting && (queuedLength() > 0 || droppedCount > 0)) {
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
    writeSlice(Buffer.from(batch, "utf8"), 0);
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
        writeBufferSync(fd, Buffer.from(chunk, "utf8"), writeSync);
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
      if (activeBuffer && !writeInFlight && activeOffset < activeBuffer.length) {
        writeBufferSync(fd, activeBuffer.subarray(activeOffset), writeSync);
      }
      activeBuffer = null;
      activeOffset = 0;
      writing = false;
      for (;;) {
        const batch = claimBatch(maxBatchBytes);
        if (!batch) {
          break;
        }
        writeBufferSync(fd, Buffer.from(batch, "utf8"), writeSync);
      }
      const waiters = flushWaiters.splice(0);
      for (const resolve of waiters) {
        resolve();
      }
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
};

type StdioTransportState = {
  regularFileCache: WeakMap<object, { fd: number; target?: RegularFileTarget }>;
  writers: Map<string, AsyncFdWriter>;
  hooksInstalled: boolean;
};

const transportState = resolveGlobalSingleton<StdioTransportState>(
  Symbol.for("openclaw.consoleStdioTransport"),
  () => ({
    regularFileCache: new WeakMap(),
    writers: new Map(),
    hooksInstalled: false,
  }),
);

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
      target = { fd, fileKey: `${stat.dev}:${stat.ino}` };
    }
  } catch {}
  transportState.regularFileCache.set(stream, { fd, target });
  return target;
}

function getWriterForTarget(target: RegularFileTarget): AsyncFdWriter {
  let writer = transportState.writers.get(target.fileKey);
  if (!writer) {
    installProcessHooks();
    writer = createAsyncFdWriter(target.fd);
    transportState.writers.set(target.fileKey, writer);
  }
  return writer;
}

export function tryWriteAsyncRegularFileConsoleLine(
  target: StdioTarget,
  line: string,
  writer?: unknown,
): boolean {
  if (writer !== undefined && (console !== nativeConsole || !nativeConsoleMethods.has(writer))) {
    return false;
  }
  const stream = target === "stderr" ? process.stderr : process.stdout;
  const resolved = getRegularFileStdioTarget(stream);
  if (!resolved) {
    return false;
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
