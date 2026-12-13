import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Transform, type TransformCallback } from "node:stream";
import { execa } from "execa";
import { getProcessInstanceStartTime } from "../../shared/pid-alive.js";
import { reopenCommandStdinFile } from "../command-stdin-file.js";
import { spawnInAgentExecCgroup } from "../linux-exec-cgroup.js";
import { setProcessTimeout } from "../process-deadline.js";
import {
  serializeExecaError,
  type BrokerExecaOptions,
  type BrokerExecaResult,
  type BrokerOutputOption,
} from "./execa-protocol.js";
import { holdPipeForTransfer } from "./pipe.js";
import { fitsBrokerSocketPath } from "./socket-directory.js";

/** Execa retains its reader; the Gateway receives a separate native output socket. */
async function createExecaOutput(): Promise<{ receiver: Socket; transform: Transform }> {
  let directory = await mkdtemp(path.join(tmpdir(), "oc-spawn-"));
  if (!fitsBrokerSocketPath(directory, "out")) {
    await rm(directory, { recursive: true, force: true });
    directory = await mkdtemp("/tmp/oc-spawn-").catch((error: unknown) => {
      throw new Error(
        `TMPDIR ${tmpdir()} is too long for a command socket path, and the /tmp fallback failed: ${String(error)}. Set TMPDIR to a shorter directory.`,
        { cause: error },
      );
    });
  }
  const server = createServer({ pauseOnConnect: true });
  let writer: Socket | undefined;
  let receiver: Socket | undefined;
  try {
    const socketPath = path.join(directory, "out");
    server.listen(socketPath);
    await once(server, "listening");
    const accepted = new Promise<Socket>((resolve) => {
      server.once("connection", resolve);
    });
    receiver = createConnection(socketPath);
    [writer] = await Promise.all([accepted, once(receiver, "connect")]);
    const destination = writer;
    const transform = new Transform({
      transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
        // The callback gates execa's reader too, unlike a second .pipe() consumer.
        destination.write(chunk, (error) => callback(error, chunk));
      },
      flush(callback: TransformCallback) {
        destination.end(callback);
      },
      destroy(error, callback) {
        destination.destroy();
        callback(error);
      },
    });
    destination.on("error", (error) => transform.destroy(error));
    destination.once("close", () => {
      if (!destination.writableFinished) {
        transform.destroy();
      }
    });
    return { receiver, transform };
  } catch (error) {
    writer?.destroy();
    receiver?.destroy();
    throw error;
  } finally {
    server.close();
    // Connected sockets retain their endpoints after the private rendezvous is removed.
    await rm(directory, { recursive: true, force: true });
  }
}

function outputOption(options: BrokerExecaOptions, fd: 1 | 2): BrokerOutputOption {
  const explicit = fd === 1 ? options.stdout : options.stderr;
  if (explicit !== undefined) {
    return explicit;
  }
  return typeof options.stdio === "string" ? options.stdio : (options.stdio?.[fd] ?? "pipe");
}

export type BrokerExecaProcess = {
  child: ChildProcess;
  stdio: (Socket | null)[];
  result: Promise<BrokerExecaResult>;
  groupStartedAt?: number | null;
  cancel: () => void;
  kill: (signal?: NodeJS.Signals | number) => boolean;
  outputDrained: (fd: number, error?: Error) => void;
};

/** Spawn only after preparing bounded output paths, before the command can produce bytes. */
export async function startBrokerExeca(
  argv: string[],
  options: BrokerExecaOptions,
  assertCurrent: () => void,
  execCgroup?: string,
): Promise<BrokerExecaProcess> {
  const controller = new AbortController();
  const outputs = new Map<number, { receiver: Socket; transform: Transform }>();
  try {
    for (const fd of [1, 2] as const) {
      const name = fd === 1 ? "stdout" : "stderr";
      const buffered =
        typeof options.buffer === "boolean" ? options.buffer : options.buffer?.[name];
      if (outputOption(options, fd) === "pipe" && buffered !== false) {
        outputs.set(fd, await createExecaOutput());
      }
    }
    const { encoding, executionDeadlineMs, stdinFile, ...processOptions } = options;
    const input = stdinFile ? await reopenCommandStdinFile(stdinFile) : undefined;
    const spawnOptions = {
      ...processOptions,
      // SAFETY: Execa forwards the verified descriptor to Node despite its fd-0 type.
      ...(input ? { stdin: input.fd as 0 } : {}),
      ...(outputs.has(1)
        ? { stdout: { transform: outputs.get(1)!.transform, objectMode: false as const } }
        : {}),
      ...(outputs.has(2)
        ? { stderr: { transform: outputs.get(2)!.transform, objectMode: false as const } }
        : {}),
      cancelSignal: controller.signal,
    };
    // Execa separates its text and binary option contracts at the encoding discriminant.
    const start = () =>
      encoding === undefined || encoding === "utf8" || encoding === "utf16le"
        ? execa(argv[0]!, argv.slice(1), { ...spawnOptions, encoding })
        : execa(argv[0]!, argv.slice(1), { ...spawnOptions, encoding });
    let subprocess: ReturnType<typeof start>;
    try {
      assertCurrent();
      subprocess = spawnInAgentExecCgroup(execCgroup, start);
    } catch (error) {
      throw await adoptAbandonedSpawnError(error);
    } finally {
      // The child has its own fd. Do not yield before capturing its identity and streams.
      void input?.close().catch(() => {});
    }
    const child = subprocess.nodeChildProcess;
    // Capture before returning across an await: libuv may reap a short-lived leader.
    const groupStartedAt =
      child.pid &&
      process.platform !== "win32" &&
      (options.detached === true || options.killDescendants === true)
        ? getProcessInstanceStartTime(child.pid)
        : undefined;
    const stdio = [0, 1, 2].map((fd) => {
      if (fd === 0 && options.input !== undefined) {
        return null;
      }
      if (fd > 0 && outputOption(options, fd === 1 ? 1 : 2) !== "pipe") {
        return null;
      }
      const stream = outputs.get(fd)?.receiver ?? child.stdio[fd];
      if (!(stream instanceof Socket)) {
        return null;
      }
      // Execa resumes unbuffered output on the next immediate; pin transfer ownership now.
      if (fd > 0) {
        holdPipeForTransfer(stream);
      }
      return stream;
    });
    let executionTimedOut = false;
    const deadline =
      executionDeadlineMs === undefined
        ? undefined
        : setProcessTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              executionTimedOut = true;
              subprocess.kill();
            }
          }, executionDeadlineMs);
    const clearDeadline = () => deadline?.clear();
    child.once("exit", clearDeadline);
    const result = subprocess
      .then(
        (value) => serializeResult(value, executionTimedOut),
        (error: unknown) => {
          // Execa's promise rejects with the same result fields when reject:true.
          if (error instanceof Error && "failed" in error && error.failed === true) {
            // SAFETY: This rejection comes directly from execa, whose failed errors carry its result fields.
            return serializeResult(error as Awaited<typeof subprocess>, executionTimedOut);
          }
          throw error;
        },
      )
      .finally(() => {
        clearDeadline();
        child.removeListener("exit", clearDeadline);
      });
    // Result delivery is attached by the broker after handing off every descriptor.
    void result.catch(() => {});
    return {
      child,
      stdio,
      result,
      groupStartedAt,
      cancel() {
        clearDeadline();
        controller.abort();
      },
      kill(signal) {
        clearDeadline();
        return subprocess.kill(signal);
      },
      outputDrained(fd, error) {
        const output = outputs.get(fd);
        if (output) {
          output.receiver.destroy();
          if (error) {
            output.transform.destroy(error);
          }
          return;
        }
        if (fd === 0 && !error) {
          child.stdin?.end();
          return;
        }
        // Transferring the native handle leaves execa's original stream awaiting close.
        child.stdio[fd]?.destroy(error);
      },
    };
  } catch (error) {
    for (const output of outputs.values()) {
      output.transform.destroy();
      output.receiver.destroy();
    }
    throw error;
  }
}

// Node returns a child without stdio when spawn hits EMFILE or ENFILE and emits that error on the
// next tick. Execa reads the missing stdio first and throws, so the child it abandons has no error
// listener and its spawn error would end this worker. Claim that error for the caller instead.
async function adoptAbandonedSpawnError(thrown: unknown): Promise<unknown> {
  if (!(thrown instanceof TypeError)) {
    return thrown;
  }
  return await new Promise<unknown>((resolve) => {
    const settle = (error: unknown) => {
      process.off("uncaughtException", onUncaught);
      clearImmediate(deadline);
      resolve(error);
    };
    const onUncaught = (error: Error) => {
      if (error instanceof Error) {
        const syscall = "syscall" in error ? error.syscall : undefined;
        const code = "code" in error ? error.code : undefined;
        if (
          typeof syscall === "string" &&
          syscall.startsWith("spawn") &&
          (code === "EMFILE" || code === "ENFILE")
        ) {
          settle(error);
          return;
        }
      }
      // Anything else keeps the default fatal handling once this listener is gone.
      settle(thrown);
      process.nextTick(() => {
        throw error;
      });
    };
    process.on("uncaughtException", onUncaught);
    const deadline = setImmediate(() => settle(thrown));
  });
}

function serializeResult(
  result: Awaited<ReturnType<typeof execa>>,
  executionTimedOut: boolean,
): BrokerExecaResult {
  const output = {
    stdout: byteOrTextOutput(result.stdout),
    stderr: byteOrTextOutput(result.stderr),
  };
  const error =
    result instanceof Error
      ? result
      : executionTimedOut
        ? new Error("Command timed out")
        : undefined;
  return {
    ...output,
    exitCode: result.exitCode,
    signal: result.signal,
    failed: result.failed || executionTimedOut,
    timedOut: result.timedOut || executionTimedOut,
    isCanceled: result.isCanceled,
    isGracefullyCanceled: result.isGracefullyCanceled,
    isMaxBuffer: result.isMaxBuffer,
    isTerminated: result.isTerminated,
    isForcefullyTerminated: result.isForcefullyTerminated,
    shortMessage: result.shortMessage,
    originalMessage: result.originalMessage,
    code: result.code,
    command: result.command,
    escapedCommand: result.escapedCommand,
    cwd: result.cwd,
    durationMs: result.durationMs,
    signalDescription: result.signalDescription,
    ...(error ? { error: serializeExecaError(error, output) } : {}),
  };
}

function byteOrTextOutput(output: unknown): string | Uint8Array | undefined {
  if (output === undefined || typeof output === "string" || output instanceof Uint8Array) {
    return output;
  }
  throw new TypeError("Spawn broker execa output must contain bytes or text");
}
