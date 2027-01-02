import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:os";
import { performance } from "node:perf_hooks";
import { inspectManagedProcessGroup, terminateManagedChild } from "../managed-child-process.mts";
import { parseObject, type Facts } from "./artifacts.mts";

const frameLimit = 64 * 1024 ** 2;
export const captureLimit = 64 * 1024;

export function frame(value: Facts) {
  const json = JSON.stringify(value);
  const size = Buffer.byteLength(json);
  assert(size > 0 && size <= frameLimit, "invalid request frame length");
  const data = Buffer.allocUnsafe(size + 4);
  data.writeUInt32BE(size);
  data.write(json, 4);
  return data;
}

export class Frames {
  readonly events: Facts[] = [];
  private readonly header = Buffer.alloc(4);
  private body?: Buffer;
  private offset = 0;

  get pending() {
    return this.body !== undefined || this.offset > 0 || this.events.length > 0;
  }

  feed(bytes: Buffer) {
    let index = 0;
    while (index < bytes.length) {
      const dest = this.body ?? this.header;
      const n = bytes.copy(dest, this.offset, index);
      this.offset += n;
      index += n;
      if (this.offset !== dest.length) {
        break;
      }
      this.offset = 0;
      if (!this.body) {
        const size = this.header.readUInt32BE();
        assert(size > 0 && size <= frameLimit, "invalid helper frame length");
        this.body = Buffer.allocUnsafe(size);
      } else {
        assert(this.events.length < 256, "helper event queue exceeded its bound");
        this.events.push(parseObject(this.body, "helper frame is not an object"));
        this.body = undefined;
      }
    }
  }
}

export class PhaseDeadline extends Error {}
type Options = {
  mode?: "command" | "quiet" | "framed" | "blob";
  limit?: number;
  signal?: AbortSignal;
  tick?: () => void;
};
// The group monitor uses wall time for its bounded Darwin census. Our phase clock is monotonic.
function deadlineAt(end: number) {
  return Date.now() + Math.max(0, end - performance.now());
}

export class NativeChild {
  readonly process: ChildProcess;
  private readonly options: Options;
  private readonly frames = new Frames();
  private readonly stderrHash = createHash("sha256");
  private wake?: () => void;
  private failure?: Error;
  private closed = false;
  private discarded = false;
  private retired = false;
  private abandoned = false;
  stdout: Buffer = Buffer.alloc(0);
  stderr: Buffer = Buffer.alloc(0);
  stderrBytes = 0;
  overflow = false;

  constructor(
    owner: NativeChild[],
    argv: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    options: Options = {},
  ) {
    options.signal?.throwIfAborted();
    const [bin, ...args] = argv;
    assert(bin, "missing program");
    assert(
      options.limit === undefined ||
        (options.mode === "quiet" &&
          Number.isSafeInteger(options.limit) &&
          options.limit > 0 &&
          options.limit <= captureLimit),
      "invalid quiet capture bound",
    );
    this.options = options;
    const child = (this.process = spawn(bin, args, { cwd, env, stdio: "pipe", detached: true }));
    owner.push(this);
    const fail = (error: unknown) => {
      this.failure ??= error instanceof Error ? error : new Error("child pipe failed");
      this.wake?.();
    };
    child.on("error", fail);
    child.once("close", () => {
      this.closed = true;
      this.wake?.();
    });
    // Descriptor exhaustion can leave all pipes unset before the asynchronous spawn error.
    child.stdin?.on("error", fail);
    for (const pipe of ["stdout", "stderr"] as const) {
      child[pipe]?.on("error", fail);
      child[pipe]?.on("data", (bytes: Buffer) => {
        if (this.discarded || this.failure) {
          return;
        }
        try {
          this.consume(pipe, bytes);
        } catch (error) {
          fail(error);
        }
        this.wake?.();
      });
    }
    if (child.pid && !(child.stdin && child.stdout && child.stderr)) {
      fail(new Error("child started without the requested pipes"));
    }
  }

  get pid() {
    const pid = this.process.pid;
    assert(pid && pid > 1, "child did not start");
    return pid;
  }
  stderrDigest() {
    return this.stderrHash.copy().digest("hex");
  }
  private consume(pipe: "stdout" | "stderr", bytes: Buffer) {
    if (pipe === "stderr") {
      this.stderrBytes += bytes.length;
      this.stderrHash.update(bytes);
    }
    if (this.options.mode === "quiet" || this.options.mode === "blob") {
      const max = this.options.mode === "blob" ? 1024 ** 2 : (this.options.limit ?? captureLimit);
      const remaining = max - this.stdout.length - this.stderr.length;
      this.overflow ||= bytes.length > remaining;
      if (remaining) {
        this[pipe] = Buffer.concat([this[pipe], bytes.subarray(0, remaining)]);
      }
    } else if (pipe === "stdout" && this.options.mode === "framed") {
      this.frames.feed(bytes);
    } else {
      const previous = this[pipe];
      this[pipe] = Buffer.concat([
        previous.subarray(Math.max(0, previous.length + bytes.length - captureLimit)),
        bytes.subarray(Math.max(0, bytes.length - captureLimit)),
      ]);
      if (this.options.mode !== "framed" && !process[pipe].write(bytes)) {
        this.process[pipe]?.pause();
        process[pipe].once("drain", () => this.process[pipe]?.resume());
      }
    }
  }

  private check(deadline: number) {
    this.options.signal?.throwIfAborted();
    if (this.failure) {
      throw this.failure;
    }
    if (performance.now() >= deadline) {
      throw new PhaseDeadline("child phase deadline exhausted");
    }
  }

  private async wait(deadline: number) {
    if (!this.discarded) {
      this.check(deadline);
      this.options.tick?.();
    }
    await new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.wake = undefined;
        resolve();
      };
      const timer = setTimeout(wake, Math.min(100, Math.max(0, deadline - performance.now())));
      this.wake = wake;
    });
  }

  private async waitFor(ready: () => boolean, deadline: number) {
    while (!ready()) {
      await this.wait(deadline);
    }
    this.check(deadline);
  }

  async send(value: Facts, deadline: number) {
    this.check(deadline);
    let sent = false;
    const input = this.process.stdin;
    if (!input) {
      await this.waitFor(() => this.closed, deadline);
      throw new Error("missing helper input");
    }
    input.write(frame(value), (error) => {
      if (error) {
        this.failure ??= error;
      }
      sent = true;
      this.wake?.();
    });
    await this.waitFor(() => sent, deadline);
  }

  async event(deadline: number) {
    while (!this.frames.events.length) {
      this.check(deadline);
      assert(!this.closed, "helper exited before its terminal event");
      await this.wait(deadline);
    }
    this.check(deadline);
    return this.frames.events.shift()!;
  }

  joined() {
    return this.retired;
  }

  private inspect(end: number) {
    if (!this.retired && this.closed && !this.abandoned) {
      this.retired =
        !this.process.pid ||
        inspectManagedProcessGroup(this.process, {
          errorPolicy: "indeterminate",
          deadlineAt: deadlineAt(end),
        }) === "dead";
    }
    return this.retired;
  }

  // Local pipe destruction can emit close without proving that the writers exited.
  abandon() {
    this.abandoned = true;
    this.process.stdin?.destroy();
    this.process.stdout?.destroy();
    this.process.stderr?.destroy();
    this.process.unref();
  }

  async join(deadline: number) {
    await this.waitFor(() => this.inspect(deadline), deadline);
    assert(!this.frames.pending, "unconsumed helper output at process retirement");
    const { exitCode, signalCode } = this.process;
    if (signalCode) {
      return -constants.signals[signalCode];
    }
    assert(exitCode !== null, "missing child exit");
    return exitCode;
  }

  async retire(cleanupEnd: number) {
    if (this.joined()) {
      return;
    }
    this.discarded = true;
    this.process.stdin?.destroy();
    this.process.stdout?.resume();
    this.process.stderr?.resume();
    for (const [signal, window] of [
      [undefined, 15000],
      ["SIGTERM", 10000],
      ["SIGKILL", 5000],
    ] as const) {
      const reserve = signal === "SIGKILL" ? 0 : signal ? 5000 : 15000;
      const end = Math.min(cleanupEnd - reserve, performance.now() + window);
      if (this.inspect(end)) {
        return;
      }
      if (signal && this.process.pid) {
        terminateManagedChild(this.process, signal, {
          processGroupFallback: "never",
          deadlineAt: deadlineAt(end),
        });
      }
      while (performance.now() < end && !this.inspect(end)) {
        await this.wait(end);
      }
    }
    assert(
      this.inspect(cleanupEnd),
      "owned process group or pipes could not be retired. Retaining scratch.",
    );
  }
}
