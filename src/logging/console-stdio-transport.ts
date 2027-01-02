import fs from "node:fs";
import { registerProcessExitCleanup } from "../infra/process-exit-cleanup.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { formatConsoleDiagnosticLine } from "./json-console-line.js";

const MAX_QUEUED_BYTES = 4 * 1024 * 1024;
const HIGH_WATER_MARK = 64 * 1024;
const NO_CLOSE_FS = {
  open: fs.open,
  write: fs.write,
  writev: fs.writev,
  close: (_fd: number, cb: (err: NodeJS.ErrnoException | null) => void) => cb(null),
};

export type AsyncConsoleSink = {
  write: (line: string) => boolean;
  flush: () => Promise<void>;
};

export function createAsyncConsoleSink(
  fd: number,
  maxQueuedBytes = MAX_QUEUED_BYTES,
): AsyncConsoleSink {
  const stream = fs.createWriteStream("", {
    fd,
    autoClose: false,
    highWaterMark: HIGH_WATER_MARK,
    fs: NO_CLOSE_FS,
  });
  let pending = 0;
  let dropped = 0;
  const waiters: Array<() => void> = [];
  const settle = () => {
    if (pending <= 0) {
      pending = 0;
      waiters.splice(0).forEach((resolve) => resolve());
    }
  };
  stream.on("error", () => {
    pending = 0;
    settle();
  });

  return {
    write(line) {
      if (stream.destroyed || stream.writableEnded) {
        return false;
      }
      const chunk = `${line}\n`;
      if (stream.writableLength + Buffer.byteLength(chunk, "utf8") > maxQueuedBytes) {
        dropped += 1;
        return true;
      }
      let payload = chunk;
      if (dropped > 0) {
        const message = `[openclaw] console output queue overflow; dropped ${dropped} line${dropped === 1 ? "" : "s"}`;
        payload = `${formatConsoleDiagnosticLine({ level: "warn", message })}\n${chunk}`;
        dropped = 0;
      }
      pending += 1;
      stream.write(payload, () => {
        pending -= 1;
        settle();
      });
      return true;
    },
    flush() {
      if (pending <= 0) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    },
  };
}

type BoundTarget = { stream: NodeJS.WriteStream; sink: AsyncConsoleSink };
type TransportState = {
  exiting: boolean;
  hooksInstalled: boolean;
  targets: { stdout?: BoundTarget; stderr?: BoundTarget };
  sinks: Map<string, AsyncConsoleSink>;
};

const state = resolveGlobalSingleton<TransportState>(
  Symbol.for("openclaw.consoleStdioTransport"),
  () => ({ exiting: false, hooksInstalled: false, targets: {}, sinks: new Map() }),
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
    const sink = state.sinks.get(key) ?? createAsyncConsoleSink(fd);
    state.sinks.set(key, sink);
    return { stream, sink };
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
    registerProcessExitCleanup(() => {
      state.exiting = true;
    });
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
  return bound && !Object.hasOwn(bound.stream, "write") ? bound.sink.write(line) : false;
}

export async function flushConsoleStdioTransport(): Promise<void> {
  await Promise.all(Array.from(state.sinks.values(), (sink) => sink.flush()));
}
