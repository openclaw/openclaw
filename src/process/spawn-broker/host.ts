import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, type ChildProcess, type SendHandle } from "node:child_process";
import { rm } from "node:fs/promises";
import { Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { serialize } from "node:v8";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import {
  assertChildRuntimeAvailable,
  prepareChildRuntimeFailure,
} from "../../infra/child-runtime-viability.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { registerProcessExitCleanup } from "../../infra/process-exit-cleanup.js";
import { runtimeProcessEntrypoints } from "../../infra/runtime-process-entrypoints.js";
import {
  runtimeNeedsTypeScriptLoader,
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerUrl,
} from "../../infra/runtime-worker-url.js";
import { createDeferredCore } from "../../shared/deferred.js";
import type { SpawnInitiation } from "../spawn-initiation.js";
import { getSpawnBrokerAdmission } from "./admission.js";
import { waitForBrokerChildCompletion } from "./child-completion.js";
import {
  createBrokerFailureError,
  observeBrokerChildDiagnostics,
  prepareBrokerFailureCause,
} from "./child-diagnostics.js";
import { terminateBrokerProcessGroup, terminateLostBrokerChild } from "./cleanup.js";
import {
  createBrokerCommands,
  createBrokerCommandRequest,
  receiveBrokerCommandResponse,
  type BrokerCommandRequest as Request,
} from "./commands.js";
import { BrokerFileReads } from "./file-reads.js";
import type {
  AttachmentBrokerHost,
  SpawnBrokerHost,
  SpawnBrokerHostOptions,
} from "./host-contract.js";
import { BrokerIpcAdmissionError, createBrokerReceiver, createBrokerSender } from "./ipc.js";
import {
  childCapacityError,
  type BrokerAdmission,
  MAX_NATIVE_RESOURCES,
  MAX_PENDING_SPAWNS,
  SpawnBrokerError,
  type BrokerRequest,
  type BrokerResponse,
} from "./protocol.js";
import { createNativeResourceAuthority } from "./resource-authority.js";
import {
  BrokerResourceClaims,
  type BrokerNativeResourceCallbacks,
  type BrokerNativeResourceInput,
  type BrokerNativeResourceLease,
} from "./resource-host.js";
import {
  SPAWN_BROKER_STARTUP_TIMEOUT_MS,
  spawnBrokerStartupNowMs,
  createBrokerBootstrap,
  type BrokerResourceRequest,
  type BrokerResourceResponse,
} from "./resource-protocol.js";

export type { SpawnBrokerHost };

const RESTART_DELAYS = [100, 250, 500, 1000, 2000];
const MAX_BOOTSTRAP_BYTES = 1024;
type HostRequest =
  | BrokerRequest
  | Buffer
  | Exclude<BrokerResourceRequest, { type: "resource-attach" }>;

class BrokerHost implements SpawnBrokerHost {
  private readonly unregisterExitCleanup: () => void;
  readonly entryPath: string;
  private readonly workerUrl: URL;
  private readonly runInContext = AsyncLocalStorage.snapshot();
  private process: ChildProcess | undefined;
  private sendMessage:
    | ((
        message: HostRequest,
        handle?: SendHandle,
        initiateSpawn?: SpawnInitiation,
      ) => Promise<void>)
    | undefined;
  private readiness = createDeferredCore();
  private available = false;
  private hasBeenReady = false;
  private closing = false;
  private closePromise: Promise<void> | undefined;
  private restartTimer: NodeJS.Timeout | undefined;
  private generation = 0;
  private consecutiveFailures = 0;
  private sequence = 0;
  private requests = new Map<number, Request>();
  private readonly childAdmissions = new Map<number, BrokerAdmission>();
  private readonly pendingSpawns = new Set<number>();
  private readonly fileReads = new BrokerFileReads({
    ready: () => this.ready(),
    send: (message) => this.transmit(message),
    canAdmit: () =>
      !this.resourceClaims &&
      !this.closing &&
      this.pendingSpawns.size + this.fileReads.size < MAX_PENDING_SPAWNS,
  });
  private readonly cleanups = new Set<ReturnType<typeof terminateLostBrokerChild>>();
  private readonly cleanupErrors: Error[] = [];
  private readonly resourceClaims: BrokerResourceClaims | undefined;
  private readonly resourceAuthority: ReturnType<typeof createNativeResourceAuthority> | undefined;
  private startupDeadline = 0;
  private serviceStartup: (() => void) | undefined;
  private markNativeReady: ((pid: number, generation: number) => void) | undefined;
  private brokerClosed: Promise<void> | undefined;
  private readonly onParentExit = () => {
    if (this.process?.connected) {
      this.process.disconnect();
    }
    for (const cleanup of this.cleanups) {
      cleanup.force();
    }
  };

  constructor(
    private readonly options: SpawnBrokerHostOptions = {},
    attachmentsOnly?: true,
  ) {
    this.workerUrl =
      options.workerUrl ?? resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.spawnBroker);
    this.entryPath = fileURLToPath(this.workerUrl);
    if (options.nativeResources) {
      this.resourceAuthority = createNativeResourceAuthority(attachmentsOnly);
      this.resourceClaims = new BrokerResourceClaims({
        transmit: async (request) => {
          if (!this.available) {
            await this.ready();
          }
          await this.transmit(request);
        },
        markReady: (pid, generation) => {
          if (!this.markNativeReady) {
            throw new SpawnBrokerError("Native resource broker unavailable");
          }
          this.markNativeReady(pid, generation);
        },
        refreshReference: () => this.refreshNativeReference(),
      });
    }
    void this.readiness.promise.catch(() => {});
    this.start();
    this.unregisterExitCleanup = registerProcessExitCleanup(this.onParentExit);
  }

  get pid(): number | undefined {
    return this.process?.pid;
  }
  get hasOpenNativeResourceClaims(): boolean {
    return this.resourceClaims?.hasOpenClaims ?? false;
  }
  get nativeResourceAdmissionClosed(): boolean {
    // Native IPC state can change before the disconnect callback is delivered.
    return (this.resourceClaims?.admissionClosed ?? false) || this.process?.connected === false;
  }
  ready(): Promise<void> {
    return this.closing
      ? Promise.reject(new SpawnBrokerError("Spawn broker is closing"))
      : this.readiness.promise;
  }

  readFile(filePath: string, signal?: AbortSignal): Promise<Buffer> {
    return this.fileReads.read(filePath, signal);
  }

  readonly readFilePage = this.fileReads.readPage.bind(this.fileReads);

  captureNativeResource(
    input: BrokerNativeResourceInput,
    callbacks: BrokerNativeResourceCallbacks,
  ): BrokerNativeResourceLease {
    if (
      !this.resourceClaims ||
      !this.resourceAuthority ||
      this.closing ||
      this.resourceClaims.size >= MAX_NATIVE_RESOURCES
    ) {
      throw new SpawnBrokerError("Native resource broker is unavailable or at capacity");
    }
    return this.resourceClaims.capture(
      {
        ...input,
        ...(input.moduleUrl.startsWith("file:") &&
        runtimeNeedsTypeScriptLoader(fileURLToPath(input.moduleUrl))
          ? { sourceLoaderUrl: import.meta.resolve("tsx/esm/api") }
          : {}),
        endpoint: this.resourceAuthority.endpoint,
        secret: this.resourceAuthority.secret,
        generation: this.generation - 1,
        startupDeadline: this.available ? undefined : this.startupDeadline,
        id: ++this.sequence,
      },
      callbacks,
    );
  }

  sealNativeResources(): Promise<void> {
    if (this.resourceClaims && !this.available) {
      return Promise.reject(
        new SpawnBrokerError("Native resource broker is not ready for cleanup"),
      );
    }
    return (
      this.resourceClaims?.seal() ??
      Promise.reject(new SpawnBrokerError("Native resources are disabled"))
    );
  }

  serviceNativeResources(): void {
    this.serviceStartup?.();
  }

  private refreshNativeReference(): void {
    if (!this.resourceClaims || !this.process) {
      return;
    }
    if (this.closing || this.resourceClaims.hasReferencedClaims || this.requests.size > 0) {
      this.process.ref();
      process.ref(this.process.stderr);
      // Newer Bun releases, like Node, reference IPC independently of the child.
      this.process.channel?.ref?.();
    } else {
      this.process.unref();
      process.unref(this.process.stderr);
      this.process.channel?.unref?.();
    }
  }

  private readonly commands = createBrokerCommands({
    nextId: () => ++this.sequence,
    admit: (message, initiateSpawn) => this.admit(message, initiateSpawn),
    cancel: (id) => this.transmit({ type: "cancel", id }),
  });
  spawn = this.commands.spawn;
  spawnExeca = this.commands.spawnExeca;
  spawnToFile = this.commands.spawnToFile;

  private admit(
    message: Extract<BrokerRequest, { type: "spawn" | "prepare-spawn" | "spawn-execa" }>,
    initiateSpawn?: SpawnInitiation,
  ): Request {
    if (this.resourceAuthority?.attachmentsOnly) {
      throw new SpawnBrokerError("Attachment-only broker cannot run commands");
    }
    message.admission = getSpawnBrokerAdmission();
    const capacityError = childCapacityError(this.childAdmissions.values(), message.admission);
    const request = createBrokerCommandRequest(message, initiateSpawn, this.transmit.bind(this));
    const { child, result, output } = request;
    const fail = (error: Error) => {
      request.resultSettled = true;
      result?.reject(error);
      output?.reject(error);
      child.settleFileOutput();
      child.fail(error);
    };
    if (
      !this.available ||
      this.closing ||
      this.pendingSpawns.size + this.fileReads.size >= MAX_PENDING_SPAWNS ||
      capacityError
    ) {
      child.markNotStarted();
      queueMicrotask(() =>
        fail(
          new SpawnBrokerError(
            this.available && !this.closing
              ? (capacityError ?? "Spawn broker startup capacity exceeded")
              : "Spawn broker is unavailable",
          ),
        ),
      );
      return request;
    }
    this.childAdmissions.set(message.id, message.admission);
    this.requests.set(message.id, request);
    this.pendingSpawns.add(message.id);
    this.refreshNativeReference();
    void child.waitForClose().then(() => {
      request.childClosed = true;
      this.retire(message.id, request);
    });
    void this.transmit(message).catch((error: unknown) => {
      this.pendingSpawns.delete(message.id);
      if (error instanceof BrokerIpcAdmissionError) {
        child.markNotStarted();
      } else if (request.output) {
        // Delivery may have opened the destination. Transport retirement joins its writer.
        if (this.process?.connected) {
          this.process.disconnect();
        }
        return;
      }
      if (!request.nativeInitiated && message.type === "prepare-spawn") {
        child.markNotStarted();
      }
      // Delivery failure is not proof that an ordinary launch never reached its peer.
      fail(new SpawnBrokerError("Spawn broker request delivery failed", { cause: error }));
    });
    return request;
  }

  private retire(id: number, request: Request): void {
    if (request.childClosed && request.resultSettled && !request.nativeInitiated) {
      if (request.child.notStarted || (!request.recovering && request.nativeClosed)) {
        this.childAdmissions.delete(id);
      } else if (!request.recovering || request.pid === undefined) {
        return;
      }
      this.requests.delete(id);
      this.refreshNativeReference();
    }
  }

  private retainCleanup(cleanup: ReturnType<typeof terminateLostBrokerChild>, id?: number): void {
    this.cleanups.add(cleanup);
    void cleanup.settled.then(
      () => {
        this.cleanups.delete(cleanup);
        if (id !== undefined) {
          this.childAdmissions.delete(id);
        }
      },
      (failure: unknown) => {
        this.cleanupErrors.push(toErrorObject(failure, "Spawn broker cleanup failed"));
        this.cleanups.delete(cleanup);
      },
    );
  }

  private transmit(
    message: HostRequest,
    handle?: SendHandle,
    initiateSpawn?: SpawnInitiation,
  ): Promise<void> {
    if (!this.available || !this.sendMessage) {
      return Promise.reject(new SpawnBrokerError("Spawn broker is unavailable"));
    }
    return this.sendMessage(message, handle, initiateSpawn);
  }

  private start(): void {
    if (this.closing) {
      return;
    }
    try {
      assertChildRuntimeAvailable();
    } catch (error) {
      this.readiness.reject(error);
      return;
    }
    const generation = this.generation++;
    const bootstrap = createBrokerBootstrap(this.resourceAuthority, generation);
    if (serialize(bootstrap).byteLength > MAX_BOOTSTRAP_BYTES) {
      throw new SpawnBrokerError("Spawn broker bootstrap exceeds its IPC bound");
    }
    // Native resource modules and bidirectional V8 frames require the parent's exact runtime.
    const child = spawn(process.execPath, resolveRuntimeWorkerArgv(this.workerUrl), {
      stdio: ["inherit", "ignore", "pipe", "ipc"],
      detached: true,
      serialization: "advanced",
    });
    this.process = child;
    const exitError = observeBrokerChildDiagnostics(child);
    let closingAtFailure = false;
    const nativeCompletion = waitForBrokerChildCompletion(child);
    let terminalDiagnosis: Promise<Error> | undefined;
    const prepareTerminalDiagnosis = () =>
      (terminalDiagnosis ??= ready ? exitError() : nativeCompletion.then(exitError));
    let failure: Promise<void> | undefined;
    // Native settlement stays independent of diagnosis; close joins both owners.
    this.brokerClosed = nativeCompletion.then(async () => {
      await failure;
      if (closingAtFailure && child.pid && (child.exitCode !== 0 || child.signalCode !== null)) {
        this.cleanupErrors.push(
          new SpawnBrokerError("Spawn broker shutdown failed", {
            cause: await prepareTerminalDiagnosis().catch((error: unknown) =>
              toErrorObject(error, "Spawn broker exit diagnosis failed"),
            ),
          }),
        );
      }
    });
    const receiver = createBrokerReceiver();
    const brokerExited = createDeferredCore();
    let ended = false;
    let ready = false;
    this.startupDeadline = spawnBrokerStartupNowMs() + SPAWN_BROKER_STARTUP_TIMEOUT_MS;
    const checkStartup = () => {
      if (!ended && !ready && spawnBrokerStartupNowMs() >= this.startupDeadline) {
        fail(new Error("readiness deadline exceeded after 15000ms"));
      }
    };
    // Native attachments report readiness off-main; a delayed parent callback is not failure.
    const startupTimer = this.resourceClaims
      ? undefined
      : setTimeout(checkStartup, SPAWN_BROKER_STARTUP_TIMEOUT_MS);
    this.serviceStartup = checkStartup;
    const fail = (nativeCause?: Error, exited = false) => {
      if (ended) {
        return;
      }
      closingAtFailure = this.closing;
      ended = true;
      clearTimeout(startupTimer);
      this.markNativeReady = undefined;
      receiver.clear();
      this.available = false;
      this.resourceClaims?.closeAdmission();
      this.sendMessage = undefined;
      // Every failure retires the transport, including send/receive failures while
      // IPC is still connected. The broker ignores supervisor signals until this
      // handoff and must settle admitted launches and native writes before exit.
      if (child.connected) {
        child.disconnect();
      }
      const previousReadiness = this.readiness;
      this.readiness = createDeferredCore();
      void this.readiness.promise.catch(() => {});
      const requests = this.requests;
      this.requests = new Map();
      this.pendingSpawns.clear();
      const outputRequests: Request[] = [];
      for (const [id, request] of requests) {
        request.recovering = true;
        if (request.pid && !request.nativeClosed) {
          const pid = request.pid;
          if (this.closing) {
            let cleanup: ReturnType<typeof terminateLostBrokerChild> | undefined;
            this.retainCleanup(
              {
                force: () => cleanup?.force(),
                settled: brokerExited.promise.then(async () => {
                  if (child.exitCode === 0 && child.signalCode === null) {
                    return;
                  }
                  cleanup = terminateLostBrokerChild(pid, request.detached);
                  await cleanup.settled;
                }),
              },
              id,
            );
          } else {
            this.retainCleanup(terminateLostBrokerChild(pid, request.detached), id);
          }
        } else if (request.child.notStarted || request.nativeClosed) {
          this.childAdmissions.delete(id);
        }
        // Unknown detached launches retain their reservation across broker restarts.
        if (request.output) {
          outputRequests.push(request);
        }
      }
      this.refreshNativeReference();
      if (child.pid && process.platform !== "win32") {
        const pgid = child.pid;
        let cleanup: ReturnType<typeof terminateBrokerProcessGroup> | undefined;
        // Channel loss begins broker-owned native settlement. Group escalation
        // may reclaim leftovers only after the broker has finished its isolate.
        this.retainCleanup({
          force: () => cleanup?.force(),
          settled: brokerExited.promise.then(async () => {
            cleanup = terminateBrokerProcessGroup(pgid);
            await cleanup.settled;
          }),
        });
      }
      const diagnosis = exited
        ? prepareTerminalDiagnosis()
        : prepareChildRuntimeFailure({ error: nativeCause, started: ready });
      failure = prepareBrokerFailureCause(diagnosis, nativeCause).then((cause) => {
        const error = createBrokerFailureError(cause, this.hasBeenReady);
        previousReadiness.reject(error);
        this.fileReads.fail(error);
        for (const request of requests.values()) {
          request.result?.reject(error);
          request.child.fail(error);
        }
        // Retained error stacks can keep this callback context alive after settlement.
        requests.clear();
        // A failed transport is not a writer-close receipt. Join its native owner and
        // retained child cleanup before callers can remove or reuse output paths.
        if (outputRequests.length) {
          void Promise.allSettled([
            nativeCompletion,
            ...[...this.cleanups].map((cleanup) => cleanup.settled),
          ]).then(() => {
            for (const request of outputRequests) {
              request.output?.reject(error);
              request.child.settleFileOutput();
            }
            outputRequests.length = 0;
          });
        }
        if (
          this.resourceClaims ||
          this.closing ||
          !this.hasBeenReady ||
          hasErrnoCode(cause, "NODE_RUNTIME_UNAVAILABLE")
        ) {
          this.readiness.reject(error);
          this.resourceClaims?.fail(error);
          return;
        }
        const delay = RESTART_DELAYS[this.consecutiveFailures++];
        if (delay === undefined) {
          this.readiness.reject(error);
          return;
        }
        this.restartTimer = setTimeout(() => this.start(), delay);
      });
    };
    const markReady = (pid: number, receivedGeneration: number) => {
      if (ended || pid !== child.pid || receivedGeneration !== generation) {
        throw new SpawnBrokerError("Native resource readiness does not match the captured broker");
      }
      if (ready) {
        return;
      }
      ready = true;
      clearTimeout(startupTimer);
      this.hasBeenReady = true;
      this.consecutiveFailures = 0;
      this.available = true;
      this.readiness.resolve();
      this.runInContext(() => this.options.onReady?.(pid, generation > 0));
    };
    this.markNativeReady = markReady;
    child.once("error", fail);
    child.once("exit", () => {
      if (!ended) {
        closingAtFailure = this.closing;
      }
      brokerExited.resolve();
      fail(undefined, true);
    });
    child.once("disconnect", () => {
      if (ready) {
        fail(new Error("IPC channel disconnected"));
      }
    });
    child.on("message", (raw: unknown, handle: unknown) => {
      if (ended || this.closing) {
        if (handle instanceof Socket) {
          handle.destroy();
        }
        return;
      }
      // The private child is the only sender; version-matched unions own validation.
      let decoded: unknown;
      try {
        decoded = receiver.receive(raw);
      } catch (error) {
        fail(toErrorObject(error, "Spawn broker receive failed"));
        return;
      }
      if (decoded === undefined) {
        return;
      }
      // SAFETY: The version-matched broker is the sole sender on this private IPC channel.
      const message = decoded as BrokerResponse | BrokerResourceResponse;
      if (message.type === "startup-failed") {
        if (!ready && this.resourceClaims) {
          const claims = this.resourceClaims;
          void this.brokerClosed
            ?.then(() => claims.closeBeforeStartup())
            .catch((error: unknown) => {
              this.cleanupErrors.push(toErrorObject(error, "Spawn broker startup cleanup failed"));
            });
        }
        fail(Object.assign(new Error(message.error.message), message.error));
        return;
      }
      if (message.type === "ready") {
        try {
          markReady(message.pid, generation);
        } catch (error) {
          fail(toErrorObject(error, "Spawn broker readiness failed"));
        }
        return;
      }
      if (
        message.type === "resource-ready" ||
        message.type === "resource-created" ||
        message.type === "resource-target" ||
        message.type === "resource-owner" ||
        message.type === "resource-owner-received" ||
        message.type === "resource-owner-rejected" ||
        message.type === "resource-closed" ||
        message.type === "resource-close-error" ||
        message.type === "resource-failed"
      ) {
        try {
          this.resourceClaims?.receive(message);
        } catch (error) {
          fail(toErrorObject(error, "Spawn broker native resource receive failed"));
        }
        return;
      }
      if (this.fileReads.receive(message)) {
        return;
      }
      if (message.type === "spawned" || message.type === "error") {
        this.pendingSpawns.delete(message.id);
      }
      const request = this.requests.get(message.id);
      if (!request) {
        if (handle instanceof Socket) {
          handle.destroy();
        }
        if (message.type === "pipe") {
          void this.transmit({ type: "pipe-received", id: message.id, fd: message.fd }).catch(fail);
        } else if (message.type === "prepared") {
          void this.transmit({ type: "launch", id: message.id, allowed: false }).catch(fail);
        }
        return;
      }
      if (message.type === "owned" || message.type === "error") {
        request.nativeInitiated?.resolve();
        request.nativeInitiated = undefined;
      }
      if (message.type === "prepared") {
        const initiate = request.initiateSpawn;
        request.initiateSpawn = undefined;
        const brokerClosed = this.brokerClosed;
        const nativeInitiated = initiate
          ? (request.nativeInitiated ??= createDeferredCore())
          : undefined;
        // Local proxy failure is not native settlement; only this peer's receipt or exit is proof.
        const settlement =
          brokerClosed && nativeInitiated
            ? Promise.race([nativeInitiated.promise, brokerClosed])
            : Promise.reject(new Error("Spawn broker retirement is unavailable"));
        void settlement.catch(() => {});
        void this.transmit(
          { type: "launch", id: message.id, allowed: true },
          undefined,
          (launch) => {
            if (!initiate || !nativeInitiated || request.childClosed) {
              throw new SpawnBrokerError("Spawn broker launch grant is unavailable");
            }
            return initiate(launch, settlement);
          },
        ).catch(() => {
          void this.transmit({ type: "launch", id: message.id, allowed: false }).catch(fail);
        });
      } else if (message.type === "owned") {
        request.pid = message.pid;
        if (request.childClosed) {
          request.recovering = true;
          this.retainCleanup(terminateLostBrokerChild(message.pid, request.detached), message.id);
          this.retire(message.id, request);
        }
      } else {
        try {
          const acknowledgement = receiveBrokerCommandResponse(request, message, handle, (value) =>
            this.transmit(value),
          );
          void acknowledgement?.catch(fail);
        } catch (error) {
          fail(toErrorObject(error, "Spawn broker pipe setup failed"));
          return;
        }
        this.retire(message.id, request);
      }
    });
    // Bootstrap must enter native IPC before a synchronous caller blocks Promise reactions.
    // Its send receipt is not readiness; the child reports readiness after initialization.
    try {
      child.send(bootstrap, (error) => {
        if (error) {
          fail(error);
        }
      });
    } catch (error) {
      fail(toErrorObject(error, "Spawn broker bootstrap delivery failed"));
    }
    if (!ended) {
      const send = createBrokerSender((message, handle, callback) =>
        child.send(message, handle, { keepOpen: true }, callback),
      );
      this.sendMessage = (message, handle, initiateSpawn) => {
        const delivery = send(message, handle, initiateSpawn);
        if (Buffer.isBuffer(message) || message.type !== "kill") {
          return delivery;
        }
        return delivery.catch((error: unknown) => {
          fail(toErrorObject(error, "Spawn broker signal delivery failed"));
          throw error;
        });
      };
    }
    this.refreshNativeReference();
  }

  /** Join cleanup already retained by this host, including recorded failures. */
  async waitForCleanup(): Promise<void> {
    await Promise.allSettled([...this.cleanups].map((cleanup) => cleanup.settled));
    if (this.cleanupErrors.length) {
      throw new AggregateError(this.cleanupErrors, "Spawn broker cleanup did not complete");
    }
  }

  close(): Promise<void> {
    if (this.resourceClaims?.hasOpenClaims) {
      return Promise.reject(
        new SpawnBrokerError("Native resource claims must close before broker shutdown"),
      );
    }
    return (this.closePromise ??= this.closeInternal());
  }

  private async closeInternal(): Promise<void> {
    this.closing = true;
    this.refreshNativeReference();
    this.readiness.reject(new SpawnBrokerError("Spawn broker is closing"));
    this.fileReads.fail(new SpawnBrokerError("Spawn broker is closing"));
    clearTimeout(this.restartTimer);
    try {
      const child = this.process;
      if (child && child.exitCode === null && child.signalCode === null) {
        // A deadline cannot certify native settlement. Keep the broker and its
        // transport until admitted work, resources, and output really close.
        if (this.resourceClaims) {
          void this.transmit({ type: "shutdown" }).catch(() => {
            if (child.connected) {
              child.disconnect();
            }
          });
        } else if (child.connected) {
          child.disconnect();
        }
      }
      await this.brokerClosed;
      try {
        await this.waitForCleanup();
      } finally {
        if (this.resourceAuthority?.directory && this.hasBeenReady) {
          await rm(this.resourceAuthority.directory, { recursive: true, force: true });
        }
      }
    } finally {
      this.unregisterExitCleanup();
    }
    this.options.onClosed?.();
  }
}

/** Worker lifecycle owners can only attach resources, never start commands. */
export function createAttachmentBrokerHost(workerUrl: URL): AttachmentBrokerHost {
  return new BrokerHost({ nativeResources: true, workerUrl }, true);
}

export function createSpawnBrokerHost(options?: SpawnBrokerHostOptions): SpawnBrokerHost {
  return new BrokerHost(options);
}
