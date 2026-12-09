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
import type { CommandRelayStartup } from "./supervisor/service-child-relay-host.js";
import type { ProcessAdapterConstruction } from "./supervisor/types.js";

type RelayOptions = Pick<
  CommandSpawnOptions,
  "cwd" | "env" | "killSignal" | "cancelSignal" | "forceKillAfterDelay"
> &
  Pick<ProcessAdapterConstruction, "executionIntent" | "executionScopeKey"> & {
    input?: string;
  };
type Result = Pick<Awaited<CommandSubprocess>, "failed" | "exitCode" | "signal" | "isTerminated"> &
  Partial<
    Pick<Awaited<CommandSubprocess>, "timedOut" | "isCanceled" | "isMaxBuffer" | "code" | "cause">
  >;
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

export class LinuxRelayChild extends EventEmitter {
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  get killed() {
    return this.owner?.killed ?? false;
  }
  readonly stdin = null;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly spawnargs: string[];
  private readonly birth = createDeferredCore<ChildProcess | undefined>();
  readonly ownerReady = this.birth.promise;
  readonly ready: Promise<void>;
  readonly result: Promise<Result>;
  readonly cleanup: Promise<Cleanup>;
  private readonly failure = createDeferredCore<never>();
  private cleanupConfirmed = Promise.resolve(true);
  private owner?: CommandRelayStartup;
  private pendingStop?: "SIGTERM" | "SIGKILL";
  private exited = false;

  constructor(command: string, args: string[], options: RelayOptions, requireExtinction: boolean) {
    super();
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
    this.result = this.waitForResult(terminal, pipesClosed);
    this.cleanup = this.result
      .then(
        (result) =>
          result.exitCode === 0 &&
          !result.signal &&
          this.stdout.readableEnded &&
          this.stderr.readableEnded,
        () => false,
      )
      .then(async (cleanExit) =>
        this.owner
          ? this.owner.complete(cleanExit)
          : (await this.cleanupConfirmed)
            ? "normal"
            : "uncertain",
      );
  }

  private async start(
    command: string,
    args: string[],
    options: RelayOptions,
    requireExtinction: boolean,
  ) {
    const killSignal = treeSignal(options.killSignal ?? "SIGTERM");
    if (!killSignal) {
      throw new TypeError("Host-bound trees support SIGTERM and SIGKILL");
    }
    const { createServiceChildRelayAdapter } =
      await import("./supervisor/service-child-relay-host.js");
    options.cancelSignal?.throwIfAborted();
    if (this.pendingStop) {
      throw new Error("Command stopped during startup");
    }
    const strict = requireExtinction || getInheritedProcessLineageFds().length > 0;
    this.owner = await createServiceChildRelayAdapter(
      {
        command,
        args,
        executionIntent: options.executionIntent,
        executionScopeKey: options.executionScopeKey,
        cwd: options.cwd instanceof URL ? fileURLToPath(options.cwd) : options.cwd,
        env: options.env,
        stdinMode: options.input === undefined ? "inherit" : "pipe-open",
        input: options.input,
        ...(strict ? { retainNativeCustody: true } : { releaseOnRootExit: true }),
        terminateOnHostLoss: true,
        oomScoreWrapperSelected: false,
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
        signal: options.cancelSignal,
        killSignal,
      },
    );
    const { adapter, ready } = this.owner;
    if (this.pendingStop) {
      this.owner.stop(this.pendingStop);
    }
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
  }

  private attach(owner: ChildProcess) {
    this.birth.resolve(owner);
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
  ): Promise<Result> {
    try {
      await this.ready;
      await terminal.catch(async (error: unknown) => {
        const known = this.exited || this.owner?.stopping;
        this.kill("SIGKILL");
        if (!known || (await this.cleanupConfirmed)) {
          throw error;
        }
      });
      return {
        exitCode: this.exitCode ?? undefined,
        signal: this.signalCode ?? undefined,
        failed: this.exitCode !== 0,
        isTerminated: this.signalCode !== null,
      };
    } finally {
      this.stdout.destroy();
      this.stderr.destroy();
      await pipesClosed;
      this.emit("close", this.exitCode, this.signalCode);
    }
  }

  stopIfRunning() {
    if (this.owner) {
      this.owner.stop();
    } else {
      this.pendingStop ??= "SIGKILL";
    }
  }

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    const requested = treeSignal(signal);
    if (!requested) {
      return false;
    }
    if (this.owner) {
      return this.owner.stop(requested);
    }
    if (this.pendingStop === "SIGKILL" || this.pendingStop === requested) {
      return false;
    }
    this.pendingStop = requested;
    return true;
  }
}
