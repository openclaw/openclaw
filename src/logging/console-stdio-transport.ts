import fs from "node:fs";
import { registerProcessExitCleanup } from "../infra/process-exit-cleanup.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { formatConsoleDiagnosticLine } from "./json-console-line.js";

const MAX_QUEUED_BYTES = 4 * 1024 * 1024;
const MAX_BATCH_BYTES = 64 * 1024;

type WriteAsync = (
  fd: number,
  buf: Buffer,
  off: number,
  len: number,
  pos: number | null,
  cb: (err: NodeJS.ErrnoException | null, n: number) => void,
) => void;

export type AsyncFdWriter = {
  enqueue: (fd: number, line: string) => void;
  flush: () => Promise<void>;
  drainSync: () => void;
};

function writeAllSync(fd: number, buf: Buffer): void {
  let off = 0;
  while (off < buf.length) {
    try {
      const n = fs.writeSync(fd, buf, off, buf.length - off);
      if (n <= 0) {
        return;
      }
      off += n;
    } catch (err) {
      if (typeof err !== "object" || !err || Reflect.get(err, "code") !== "EINTR") {
        return;
      }
    }
  }
}

export function createAsyncFdWriter(
  opts: { maxQueuedBytes?: number; writeAsync?: WriteAsync } = {},
): AsyncFdWriter {
  const maxBytes = opts.maxQueuedBytes ?? MAX_QUEUED_BYTES;
  const writeAsync: WriteAsync = opts.writeAsync ?? fs.write;
  const queue: Array<{ fd: number; buf: Buffer }> = [];
  const waiters: Array<() => void> = [];
  let queuedBytes = 0;
  let dropped = 0;
  let lastFd = 1;
  let writing = false;
  let inFlight = false;
  let exiting = false;
  let scheduled = false;

  const settle = () => {
    if (!writing && !scheduled) {
      waiters.splice(0).forEach((resolve) => resolve());
    }
  };
  const takeBatch = () => {
    if (queue.length === 0 && dropped === 0) {
      return undefined;
    }
    const fd = queue[0]?.fd ?? lastFd;
    const parts: Buffer[] = [];
    let bytes = 0;
    let taken = 0;
    if (dropped > 0) {
      const message = `[openclaw] console output queue overflow; dropped ${dropped} line${dropped === 1 ? "" : "s"}`;
      const marker = Buffer.from(`${formatConsoleDiagnosticLine({ level: "warn", message })}\n`);
      dropped = 0;
      parts.push(marker);
      bytes += marker.length;
    }
    while (taken < queue.length) {
      const entry = queue[taken];
      if (!entry || entry.fd !== fd) {
        break;
      }
      if (taken > 0 && bytes + entry.buf.length > MAX_BATCH_BYTES) {
        break;
      }
      parts.push(entry.buf);
      bytes += entry.buf.length;
      queuedBytes -= entry.buf.length;
      taken += 1;
    }
    if (taken > 0) {
      queue.splice(0, taken);
    }
    return { fd, buf: parts.length === 1 ? parts[0]! : Buffer.concat(parts, bytes) };
  };
  const pump = (active?: { fd: number; buf: Buffer; off: number }) => {
    let current = active;
    if (!current) {
      const next = exiting || writing ? undefined : takeBatch();
      if (!next) {
        settle();
        return;
      }
      writing = true;
      current = { fd: next.fd, buf: next.buf, off: 0 };
    }
    const { fd, buf, off } = current;
    inFlight = true;
    try {
      writeAsync(fd, buf, off, buf.length - off, null, (err, n) => {
        inFlight = false;
        if (err?.code === "EINTR" && !exiting) {
          pump(current);
          return;
        }
        if (!err && n > 0 && off + n < buf.length && !exiting) {
          pump({ fd, buf, off: off + n });
          return;
        }
        writing = false;
        if (!exiting && queue.length > 0) {
          pump();
        } else {
          settle();
        }
      });
    } catch {
      inFlight = writing = false;
      settle();
    }
  };

  return {
    enqueue(fd, line) {
      lastFd = fd;
      const buf = Buffer.from(line, "utf8");
      if (exiting) {
        if (!inFlight) {
          writeAllSync(fd, buf);
        }
        return;
      }
      if (buf.length > maxBytes) {
        dropped += 1;
      } else {
        while (queue.length > 0 && queuedBytes + buf.length > maxBytes) {
          const evicted = queue.shift();
          if (evicted) {
            queuedBytes -= evicted.buf.length;
            dropped += 1;
          }
        }
        queue.push({ fd, buf });
        queuedBytes += buf.length;
      }
      if (!writing && !scheduled) {
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          pump();
        });
      }
    },
    flush() {
      if (!exiting && !writing && (queue.length > 0 || dropped > 0)) {
        scheduled = false;
        pump();
      }
      if (!writing && !scheduled) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    },
    drainSync() {
      exiting = true;
      scheduled = false;
      if (inFlight) {
        queue.length = queuedBytes = dropped = 0;
        writing = false;
        settle();
        return;
      }
      writing = false;
      for (let batch = takeBatch(); batch; batch = takeBatch()) {
        writeAllSync(batch.fd, batch.buf);
      }
      settle();
    },
  };
}

type BoundTarget = { fd: number; stream: NodeJS.WriteStream; writer: AsyncFdWriter };
type TransportState = {
  exiting: boolean;
  hooksInstalled: boolean;
  targets: { stdout?: BoundTarget; stderr?: BoundTarget };
  writers: Map<string, AsyncFdWriter>;
};

const state = resolveGlobalSingleton<TransportState>(
  Symbol.for("openclaw.consoleStdioTransport"),
  () => ({
    exiting: false,
    hooksInstalled: false,
    targets: {},
    writers: new Map(),
  }),
);

function bindRegularFile(stream: NodeJS.WriteStream): BoundTarget | undefined {
  if (stream.isTTY || Object.hasOwn(stream, "write")) {
    return undefined;
  }
  const fd: unknown = Reflect.get(stream, "fd");
  if (typeof fd !== "number" || !Number.isInteger(fd) || fd < 0) {
    return undefined;
  }
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile()) {
      return undefined;
    }
    const key = `${stat.dev}:${stat.ino}`;
    const writer = state.writers.get(key) ?? createAsyncFdWriter();
    state.writers.set(key, writer);
    return { fd, stream, writer };
  } catch {
    return undefined;
  }
}

export function setAsyncRegularFileConsoleEnabled(enabled: boolean): void {
  if (!enabled) {
    state.targets = {};
    return;
  }
  state.exiting = false;
  if (!state.hooksInstalled) {
    state.hooksInstalled = true;
    registerProcessExitCleanup(drainAsyncRegularFileConsoleSync);
  }
  state.targets = {
    stdout: bindRegularFile(process.stdout),
    stderr: bindRegularFile(process.stderr),
  };
}

export function tryWriteAsyncRegularFileConsoleLine(
  target: "stdout" | "stderr",
  line: string,
): boolean {
  const bound = state.exiting ? undefined : state.targets[target];
  if (!bound || Object.hasOwn(bound.stream, "write")) {
    return false;
  }
  bound.writer.enqueue(bound.fd, `${line}\n`);
  return true;
}

export function drainAsyncRegularFileConsoleSync(): void {
  state.exiting = true;
  state.writers.forEach((writer) => writer.drainSync());
}

export async function flushConsoleStdioTransport(): Promise<void> {
  await Promise.all(Array.from(state.writers.values(), (writer) => writer.flush()));
}
