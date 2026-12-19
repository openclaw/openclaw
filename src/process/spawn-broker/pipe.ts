import type { Socket } from "node:net";
import { fileURLToPath } from "node:url";
import type { OomSpawnOptions } from "../linux-oom-score-spawn.js";
import {
  serializeBrokerError,
  SpawnBrokerError,
  type BrokerRequest,
  type BrokerSpawnOptions,
} from "./protocol.js";

export function brokerSpawnOptions(options: OomSpawnOptions): BrokerSpawnOptions | undefined {
  const stdio = options.stdio ?? "pipe";
  const entries = typeof stdio === "string" ? [stdio, stdio, stdio] : [...stdio];
  const normalized: BrokerSpawnOptions["stdio"] = [];
  for (let fd = 0; fd < Math.max(3, entries.length); fd += 1) {
    const entry = entries[fd] ?? (fd < 3 ? "pipe" : "ignore");
    if (entry === "inherit" && fd !== 0) {
      return undefined;
    }
    if (entry !== "pipe" && entry !== "ignore" && entry !== "inherit" && entry !== "ipc") {
      return undefined;
    }
    normalized.push(entry);
  }
  if (options.signal || options.timeout || options.killSignal) {
    throw new Error("Unsupported spawn broker cancellation options");
  }
  return {
    cwd: options.cwd instanceof URL ? fileURLToPath(options.cwd) : options.cwd,
    env: options.env ? { ...options.env } : { ...process.env },
    argv0: options.argv0,
    sandboxTransport: options.sandboxTransport,
    detached: options.detached,
    shell: options.shell,
    windowsHide: options.windowsHide,
    windowsVerbatimArguments: options.windowsVerbatimArguments,
    serialization: options.serialization,
    uid: options.uid,
    gid: options.gid,
    stdio: normalized,
  };
}

type HeldPipe = { read: Socket["read"]; resumed: boolean; onResume: () => void };
const readers = new WeakMap<Socket, HeldPipe>();
const holdReadable = () => {};

export function supportsSpawnBrokerCommandTransport(): boolean {
  return process.platform !== "win32" && !process.versions.bun;
}

export function holdPipe(socket: Socket): void {
  const held: HeldPipe = {
    read: socket.read.bind(socket),
    resumed: false,
    onResume: () => {
      held.resumed = true;
    },
  };
  readers.set(socket, held);
  socket.on("resume", held.onResume);
  socket.on("readable", holdReadable);
  socket.read = () => null;
}

export function holdPipeForTransfer(socket: Socket): void {
  stopPipeReads(socket);
  holdPipe(socket);
}

export function restoreStdinPipe(socket: Socket): void {
  const state: unknown = Reflect.get(socket, "_readableState");
  if (
    !state ||
    typeof state !== "object" ||
    ["ended", "endEmitted", "reading"].some((flag) => typeof Reflect.get(state, flag) !== "boolean")
  ) {
    throw new SpawnBrokerError("Spawn broker requires a Node readable state for stdin");
  }
  stopPipeReads(socket);
  Object.assign(state, { readable: false, ended: true, endEmitted: true, reading: false });
}

function stopPipeReads(socket: Socket): void {
  const handle: unknown = Reflect.get(socket, "_handle");
  if (
    !handle ||
    typeof handle !== "object" ||
    !("readStop" in handle) ||
    typeof handle.readStop !== "function" ||
    !("reading" in handle) ||
    typeof handle.reading !== "boolean"
  ) {
    throw new SpawnBrokerError("Spawn broker requires a transferable Node pipe handle");
  }
  if (handle.readStop() !== 0) {
    throw new SpawnBrokerError("Spawn broker could not stop pipe reads");
  }
  handle.reading = false;
}

export function takePipePrefix(socket: Socket): Buffer {
  const held = readers.get(socket);
  if (!held) {
    throw new Error("Spawn broker pipe was not held for handoff");
  }
  const buffered: unknown = held.read.call(socket, socket.readableLength);
  restoreReader(socket);
  if (buffered === null) {
    return Buffer.alloc(0);
  }
  if (!Buffer.isBuffer(buffered)) {
    throw new Error("Spawn broker pipe must contain bytes");
  }
  return buffered;
}

/** Acknowledge a transferred pipe whose request already retired, and drain it. */
export function drainUntrackedPipe(
  pipe: { id: number; fd: number },
  transmit: (message: BrokerRequest) => Promise<void>,
): Promise<void> {
  // The broker forgets an owned command only after every transferred fd is
  // drained, and a retired request has no caller left to drain this one.
  return Promise.all([
    transmit({ type: "pipe-received", id: pipe.id, fd: pipe.fd }),
    transmit({
      type: "output-drained",
      id: pipe.id,
      fd: pipe.fd,
      error: serializeBrokerError(
        new SpawnBrokerError("Spawn broker pipe arrived after its request retired"),
      ),
    }),
  ]).then(() => undefined);
}

export function releasePipe(socket: Socket): void {
  const held = restoreReader(socket);
  if (!held) {
    return;
  }
  process.nextTick(() => {
    if (socket.destroyed) {
      return;
    }
    socket.emit("readable");
    if (held.resumed) {
      socket.resume();
    }
  });
}

function restoreReader(socket: Socket): HeldPipe | undefined {
  const held = readers.get(socket);
  if (!held) {
    return undefined;
  }
  socket.read = held.read;
  readers.delete(socket);
  socket.removeListener("resume", held.onResume);
  socket.removeListener("readable", holdReadable);
  return held;
}
