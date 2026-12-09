import type { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { constants } from "node:os";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { hasErrnoCode, isErrno } from "../infra/errno.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createSanitizedCommandError, type SpawnResult } from "./exec-result.js";
import type { CommandSpawnOptions, CommandSubprocess } from "./spawn-broker/execa-types.js";
import { getInheritedProcessLineageFds } from "./supervisor/inherited-process-lineage.js";
import type { ProcessAdapterConstruction, SpawnProcessAdapter } from "./supervisor/types.js";

type RelayOptions = Omit<CommandSpawnOptions, "stdin"> &
  Pick<ProcessAdapterConstruction, "executionIntent" | "executionScopeKey"> & {
    stdin?: Extract<CommandSpawnOptions["stdin"], string> | number;
  };
type Result = Awaited<CommandSubprocess<CommandSpawnOptions>>;
type Cleanup = NonNullable<SpawnResult["cleanup"]>;

function treeSignal(signal: NodeJS.Signals | number) {
  if (signal === "SIGTERM" || signal === constants.signals.SIGTERM) {
    return "SIGTERM";
  }
  if (signal === "SIGKILL" || signal === constants.signals.SIGKILL) {
    return "SIGKILL";
  }
  return undefined;
}

export class LinuxRelayChild extends EventEmitter implements ChildProcess {
  readonly connected = false;
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  stdin: ChildProcess["stdin"] = null;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdio: ChildProcess["stdio"] = [null, this.stdout, this.stderr, null, null];
  readonly spawnargs: string[];
  readonly spawnfile: string;
  private readonly birth = createDeferredCore<ChildProcess | undefined>();
  readonly ownerReady = this.birth.promise;
  readonly ready: Promise<void>;
  readonly result: Promise<Result>;
  readonly cleanup: Promise<Cleanup>;
  private readonly failure = createDeferredCore<never>();
  private cleanupConfirmed = Promise.resolve(true);
  private owner?: SpawnProcessAdapter;
  private requested?: "SIGTERM" | "SIGKILL";
  private delivered?: "SIGTERM" | "SIGKILL";
  private exited = false;
  private disposed = false;

  constructor(command: string, args: string[], options: RelayOptions, requireExtinction: boolean) {
    super();
    this.spawnfile = command;
    this.spawnargs = [command, ...args];
    const pipesClosed = Promise.all(
      [this.stdout, this.stderr].map((pipe) => {
        pipe.on("error", this.failure.reject);
        return new Promise<void>((resolve) => {
          pipe.once("close", resolve);
        });
      }),
    );
    const terminal = Promise.race([
      Promise.all([once(this, "exit"), pipesClosed]),
      this.failure.promise,
    ]);
    void terminal.catch(() => {});
    const signal = options.cancelSignal;
    const cancel = () => this.kill(treeSignal(options.killSignal ?? "SIGTERM"));
    signal?.addEventListener("abort", cancel, { once: true });
    this.ready = this.start(command, args, options, requireExtinction).catch((err: unknown) => {
      this.birth.resolve(undefined);
      const error =
        isErrno(err) && /^(?:spawn|posix_spawn)(?: |$)/u.test(err.syscall ?? "")
          ? createSanitizedCommandError(err)
          : err;
      if (this.pid === undefined) {
        this.emit("error", error);
      }
      throw error;
    });
    this.result = this.waitForResult(terminal, pipesClosed, signal);
    this.cleanup = this.result
      .then(
        (result) =>
          this.settle(
            result.exitCode === 0 &&
              !result.signal &&
              this.stdout.readableEnded &&
              this.stderr.readableEnded,
          ),
        () => this.settle(false),
      )
      .finally(() => {
        signal?.removeEventListener("abort", cancel);
        this.disposed = true;
        this.owner?.dispose();
      });
  }

  private async start(
    command: string,
    args: string[],
    options: RelayOptions,
    requireExtinction: boolean,
  ) {
    if (!treeSignal(options.killSignal ?? "SIGTERM")) {
      throw new TypeError("Host-bound trees support SIGTERM and SIGKILL");
    }
    if (
      options.buffer !== false ||
      options.reject !== false ||
      options.stdio ||
      options.stdout ||
      options.stderr ||
      options.ipc ||
      options.timeout !== undefined
    ) {
      throw new TypeError("Host-bound commands require streamed output and runner-owned deadlines");
    }
    const { createServiceChildRelayAdapter } =
      await import("./supervisor/service-child-relay-host.js");
    const assertLaunch = () => {
      options.cancelSignal?.throwIfAborted();
      if (this.requested && !this.exited) {
        throw new Error("Command stopped during startup");
      }
    };
    assertLaunch();
    const strict = requireExtinction || getInheritedProcessLineageFds().length > 0;
    const { adapter, ready } = await createServiceChildRelayAdapter(
      {
        command,
        args,
        executionIntent: options.executionIntent,
        executionScopeKey: options.executionScopeKey,
        cwd: options.cwd instanceof URL ? fileURLToPath(options.cwd) : options.cwd,
        env: options.env,
        stdinMode: options.stdin === "pipe" ? "pipe-open" : "inherit",
        inheritedStdin:
          typeof options.stdin === "number" || options.stdin === "ignore"
            ? options.stdin
            : undefined,
        ...(strict ? { retainNativeCustody: true } : { releaseOnRootExit: true }),
        terminateOnHostLoss: true,
        oomScoreWrapperSelected: false,
        initiateSpawn(launch) {
          assertLaunch();
          return launch();
        },
        onSpawnCleanup: (receipt) => {
          this.cleanupConfirmed = receipt.then(
            () => true,
            (error: unknown) => {
              this.failure.reject(error);
              return false;
            },
          );
        },
      },
      {
        attach: (owner) => this.attach(owner),
        forceKillAfterDelay:
          typeof options.forceKillAfterDelay === "number" ? options.forceKillAfterDelay : undefined,
        signaled: (signal) => {
          if (this.delivered !== "SIGKILL") {
            this.delivered = signal;
          }
        },
      },
    );
    this.owner = adapter;
    const publishSpawn = () => {
      if (this.pid === undefined && adapter.pid !== undefined) {
        this.pid = adapter.pid;
        this.emit("spawn");
      }
    };
    adapter.onExit((code, signal) => {
      publishSpawn();
      this.exited = true;
      this.exitCode = code;
      this.signalCode = signal;
      this.emit("exit", code, signal);
    });
    adapter.onError((error, source) => {
      if (source === "stdout" || source === "stderr") {
        this[source].destroy(error);
      } else if (source === "stdin" && !hasErrnoCode(error, "EPIPE")) {
        this.failure.reject(error);
      }
    });
    void adapter.wait().catch(this.failure.reject);
    await ready;
    publishSpawn();
    if (this.requested && !this.delivered) {
      adapter.kill(this.requested);
    } else if (options.input !== undefined && !this.requested && !this.exited) {
      assertLaunch();
      this.stdin?.end(options.input);
    }
  }

  private attach(owner: ChildProcess) {
    this.birth.resolve(owner);
    this.stdin = this.stdio[0] = owner.stdin;
    for (const name of ["stdout", "stderr"] as const) {
      const source = owner[name];
      if (source) {
        source.pipe(this[name]);
        this[name].once("close", () => source.resume());
      }
    }
  }

  private async waitForResult(
    terminal: Promise<unknown>,
    pipesClosed: Promise<void[]>,
    signal?: AbortSignal,
  ): Promise<Result> {
    try {
      await this.ready;
      await terminal.catch(async (error: unknown) => {
        const known = this.exited || this.requested !== undefined;
        this.kill("SIGKILL");
        if (!known || (await this.cleanupConfirmed)) {
          throw error;
        }
      });
      return {
        stdout: undefined,
        stderr: undefined,
        exitCode: this.exitCode ?? undefined,
        signal: this.signalCode ?? undefined,
        failed: this.exitCode !== 0,
        timedOut: false,
        isCanceled: Boolean(signal?.aborted),
        isMaxBuffer: false,
        isTerminated: this.signalCode !== null,
        isForcefullyTerminated: this.delivered === "SIGKILL",
      };
    } finally {
      this.stdin?.destroy();
      this.stdout.destroy();
      this.stderr.destroy();
      await pipesClosed;
      this.emit("close", this.exitCode, this.signalCode);
    }
  }

  private async settle(cleanExit: boolean): Promise<Cleanup> {
    if (!this.requested) {
      const survivors = cleanExit
        ? await this.owner?.release?.().catch(() => undefined)
        : undefined;
      if (survivors === undefined) {
        this.kill("SIGKILL");
      }
    }
    if (!(await this.cleanupConfirmed)) {
      return "uncertain";
    }
    return this.delivered === "SIGKILL" ? "forced" : this.delivered ? "cooperative" : "normal";
  }

  stopIfRunning() {
    if (!this.requested) {
      this.kill("SIGKILL");
    }
  }

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    if (this.disposed) {
      return false;
    }
    if (signal === 0) {
      return this.pid !== undefined && !this.exited;
    }
    const requested = treeSignal(signal);
    if (
      !requested ||
      this.delivered === "SIGKILL" ||
      this.requested === "SIGKILL" ||
      this.requested === requested
    ) {
      return false;
    }
    this.requested = requested;
    this.killed ||= this.pid !== undefined && !this.exited;
    this.owner?.kill(requested);
    return true;
  }

  send(): never {
    throw new Error("Command payload has no IPC channel");
  }
  disconnect(): void {}
  ref(): void {
    void this.ownerReady.then((owner) => owner?.ref());
  }
  unref(): void {
    void this.ownerReady.then((owner) => owner?.unref());
  }
  [Symbol.dispose]() {
    this.kill("SIGTERM");
  }
}
