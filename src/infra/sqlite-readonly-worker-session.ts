import childProcess, { type ChildProcess, type SpawnOptions } from "node:child_process";
import { Socket } from "node:net";
import path from "node:path";
import { serialize } from "node:v8";
import { toStringifiedError } from "@openclaw/normalization-core/error-coercion";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  raiseChildOomScoreInBackground,
  shouldAdjustChildOomScore,
} from "../process/linux-oom-score-spawn.js";
import { BrokerChild } from "../process/spawn-broker/child.js";
import { recordChildProcessSpawn } from "../process/spawn-diagnostics.js";
import { createDeferredCore } from "../shared/deferred.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { registerOpenClawAgentDatabaseReadCandidateResource } from "../state/openclaw-agent-db-resources.js";
import {
  assertChildRuntimeAvailable,
  prepareChildRuntimeFailure,
} from "./child-runtime-viability.js";
import { tryProcessCwd } from "./safe-cwd.js";
import { captureSqliteAuthSchema } from "./sqlite-readonly-auth-schema.js";
import {
  createSqliteAuthTransferReceiver,
  createSqliteOperationTransferReceiver,
  type SqliteReadOnlyTransferReply,
} from "./sqlite-readonly-auth-transfer.js";
import { retainSnapshotWork } from "./sqlite-readonly-location-cleanup.js";
import {
  createSqliteReadOnlyWorkerError,
  isSqliteReadOnlyWorkerResult,
  isSqliteSnapshotStagingMode,
  readSqliteReadOnlyWorkerValue,
  SQLITE_READONLY_SESSION_READY_ARG,
  SQLITE_READONLY_STDERR_TAIL_CHARS,
  SQLITE_READONLY_WORKER_MAX_BUFFER,
  type SqliteReadOnlyWorkerMode,
  type SqliteReadOnlyWorkerOptions,
  type SqliteReadOnlyWorkerResult,
  type SqliteReadOnlyWorkerValue,
} from "./sqlite-readonly-worker-protocol.js";
import type {
  SqliteReadOnlyWorkerLaunch,
  SqliteReadOnlyWorkerSession,
} from "./sqlite-readonly-worker-session-types.js";

export function isSameSqliteReadOnlyWorkerHost(
  captured: SqliteReadOnlyWorkerLaunch,
  requested: SqliteReadOnlyWorkerLaunch,
): boolean {
  return (
    captured.runtimeGeneration === requested.runtimeGeneration &&
    captured.transport.kind === requested.transport.kind &&
    (captured.transport.kind === "native" ||
      (requested.transport.kind === "broker" &&
        captured.transport.owner === requested.transport.owner)) &&
    requested.cwd === captured.cwd
  );
}

export function isSameSqliteReadOnlyWorkerLaunch(
  captured: SqliteReadOnlyWorkerLaunch,
  requested: SqliteReadOnlyWorkerLaunch,
): boolean {
  const keys = Object.keys(requested.env);
  return (
    isSameSqliteReadOnlyWorkerHost(captured, requested) &&
    keys.length === Object.keys(captured.env).length &&
    keys.every((key) => requested.env[key] === captured.env[key])
  );
}

export function createSqliteReadOnlyWorkerSession(
  host: SqliteReadOnlyWorkerLaunch & {
    retainLifetime?: boolean;
    retainOnOperationError?: boolean;
    pooledRead?: boolean;
    argv: string[];
    requestArgs: (pathname: string, options: SqliteReadOnlyWorkerOptions) => string[];
    readBudget: (pathname: string) => Promise<{ timeoutMs: number; size: string }>;
    deadlineOwnedByCaller: () => boolean;
    timeoutError: (pathname: string, timeoutMs: number, size: string) => Error;
    closeTimeoutMs: number;
  },
): SqliteReadOnlyWorkerSession {
  assertChildRuntimeAvailable();
  const env = { ...host.env };
  const cwd = host.cwd;
  const executable = process.execPath;
  const transport: SqliteReadOnlyWorkerLaunch["transport"] =
    host.transport.kind === "broker"
      ? { kind: "broker", owner: host.transport.owner }
      : { kind: "native" };
  const capturedLaunch = { env, cwd, transport, runtimeGeneration: host.runtimeGeneration };
  const argv = host.argv.includes(SQLITE_READONLY_SESSION_READY_ARG)
    ? [...host.argv]
    : [...host.argv, SQLITE_READONLY_SESSION_READY_ARG];
  const spawnOptions: SpawnOptions = {
    env,
    // Inheriting the current directory avoids a redundant chdir that can fail under sudo -u.
    ...(transport.kind === "native" && cwd === tryProcessCwd() ? {} : { cwd }),
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  };
  const child: ChildProcess =
    transport.kind === "broker"
      ? transport.owner.spawn(executable, argv, spawnOptions)
      : childProcess.spawn(executable, argv, spawnOptions);
  // Brokered children already get the broker's raised score. A reader the kernel ends
  // under memory pressure fails the reads it serves; the Gateway keeps serving.
  if (transport.kind === "native" && shouldAdjustChildOomScore({ env })) {
    raiseChildOomScoreInBackground(child.pid);
  }
  recordChildProcessSpawn(
    executable,
    child,
    host.pooledRead ? `sqlite.scoped-read.${transport.kind}` : `sqlite.session.${transport.kind}`,
  );
  const setIdle = (idle: boolean) => {
    if (transport.kind !== "native") {
      return;
    }
    const method = idle ? "unref" : "ref";
    child[method]();
    child.channel?.[method]?.();
    for (const stream of [child.stdout, child.stderr]) {
      if (stream instanceof Socket) {
        stream[method]();
      }
    }
  };
  let retired = false;
  let workerReady = false;
  const { promise: workerReadySignal, resolve: resolveWorkerReady } = createDeferredCore();
  let sequence = 0;
  let pendingOperation: Promise<SqliteReadOnlyWorkerValue> | undefined;
  let stderr = "";
  let outputBytes = 0;
  let pending:
    | {
        id: number;
        mode: SqliteReadOnlyWorkerMode;
        resolve: (value: SqliteReadOnlyWorkerValue) => void;
        reject: (error: unknown) => void;
        cleanup: () => void;
        failure?: unknown;
        transfer?:
          | ReturnType<typeof createSqliteAuthTransferReceiver>
          | ReturnType<typeof createSqliteOperationTransferReceiver>;
      }
    | undefined;
  const { promise: closeSignal, resolve: resolveClosed } = createDeferredCore();
  const authReaderResources = new Map<string, () => void>();
  // Broker loss retains group cleanup later in the same turn as proxy close.
  const closed = closeSignal.then(async () => {
    if (
      transport.kind === "broker" &&
      child instanceof BrokerChild &&
      !child.notStarted &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      await transport.owner.waitForCleanup();
    }
    for (const unregister of authReaderResources.values()) {
      unregister();
    }
    authReaderResources.clear();
  });
  const retire = (error?: unknown) => {
    setIdle(false);
    retired = true;
    if (pending && error !== undefined) {
      pending.failure ??= error;
    }
    child.kill("SIGKILL");
  };
  const sendMessage = (message: Parameters<ChildProcess["send"]>[0]) =>
    child.send(message, (error) => {
      if (error) {
        retire(error);
      }
    });
  const releasePending = (request: NonNullable<typeof pending>) => {
    pending = undefined;
    pendingOperation = undefined;
    request.cleanup();
    if (host.pooledRead) {
      for (const unregister of authReaderResources.values()) {
        unregister();
      }
      authReaderResources.clear();
    }
    return request;
  };
  if (host.retainLifetime !== false) {
    void retainSnapshotWork(closed, () => retire(new Error("SQLite snapshot owner stopped")));
  }
  let receivedMessage = false;
  let spawned = false;
  let nativeClosed = false;
  child.once("spawn", () => {
    spawned = true;
  });
  child.on("error", (error: NodeJS.ErrnoException) =>
    retire(
      spawned
        ? error
        : Object.assign(
            new Error(
              [
                ["EACCES", "ENOENT", "EPERM"].includes(error.code ?? "")
                  ? `SQLite read-only worker runtime binary not executable: ${executable} (${error.code}, cwd ${cwd}). Check runtime execute permissions and access to the working directory`
                  : `SQLite read-only worker failed to start (executable ${executable}, cwd ${cwd})`,
                error.message,
              ].join(": "),
              { cause: error },
            ),
            { code: error.code, path: error.path },
          ),
    ),
  );
  const finishClose = async (code: number | null, signal: NodeJS.Signals | null) => {
    nativeClosed = true;
    retired = true;
    resolveWorkerReady();
    const failure =
      pending?.failure ??
      createSqliteReadOnlyWorkerError(
        `exited with ${signal ? `signal ${signal}` : `code ${code}`}`,
        stderr,
      );
    const runtimeFailure = await prepareChildRuntimeFailure({
      execPath: executable,
      error: failure,
      stderr,
      signal,
      started: receivedMessage,
    }).catch(toStringifiedError);
    if (pending) {
      const request = releasePending(pending);
      request.reject(runtimeFailure ?? request.failure ?? failure);
    }
    resolveClosed();
  };
  child.once("close", (code, signal) => {
    void finishClose(code, signal);
  });
  const captureOutput = (data: Buffer, isStderr: boolean) => {
    outputBytes += data.length;
    if (isStderr) {
      stderr = sliceUtf16Safe(stderr + data.toString("utf8"), -SQLITE_READONLY_STDERR_TAIL_CHARS);
    }
    if (outputBytes > SQLITE_READONLY_WORKER_MAX_BUFFER) {
      retire(createSqliteReadOnlyWorkerError("exceeded its output buffer", stderr));
    }
  };
  const attachOutput = () => {
    child.stdout?.on("data", (data: Buffer) => captureOutput(data, false));
    child.stderr?.on("data", (data: Buffer) => captureOutput(data, true));
  };
  // The broker publishes IPC connectivity and transferred pipes asynchronously.
  const ready =
    child instanceof BrokerChild ? child.ready().then(attachOutput).catch(retire) : undefined;
  if (!ready) {
    attachOutput();
  }
  child.on(
    "message",
    (
      message:
        | "ready"
        | { id: number; result: SqliteReadOnlyTransferReply | SqliteReadOnlyWorkerResult },
    ) => {
      receivedMessage = true;
      if (message === "ready" && !workerReady) {
        workerReady = true;
        resolveWorkerReady();
        return;
      }
      if (retired) {
        return;
      }
      if (
        !pending ||
        !message ||
        typeof message !== "object" ||
        Object.keys(message).length !== 2 ||
        !("id" in message) ||
        message.id !== pending.id ||
        !("result" in message)
      ) {
        retire(createSqliteReadOnlyWorkerError("returned an unexpected response", stderr));
        return;
      }
      try {
        let value: SqliteReadOnlyWorkerValue;
        if (pending.transfer && "type" in message.result) {
          const reply = pending.transfer.accept(message.result);
          if ("request" in reply) {
            sendMessage({ id: pending.id, transfer: reply.request });
            return;
          }
          value = reply.value;
        } else {
          value = readSqliteReadOnlyWorkerValue(
            { kind: "launched", stdout: JSON.stringify(message.result), stderr, status: 0 },
            pending.mode,
          );
        }
        releasePending(pending).resolve(value);
      } catch (error) {
        if (
          pending &&
          host.retainOnOperationError &&
          isSqliteSnapshotStagingMode(pending.mode) &&
          isSqliteReadOnlyWorkerResult(message.result) &&
          !message.result.ok
        ) {
          releasePending(pending).reject(error);
          return;
        }
        // A failed native close can retain a source lease. Do not reject the
        // request (and let its staging directory disappear) until process close.
        retire(error);
      }
    },
  );
  const session: SqliteReadOnlyWorkerSession = {
    closed,
    isRetired() {
      return retired;
    },
    get notStarted() {
      return child instanceof BrokerChild ? child.notStarted : nativeClosed && !spawned;
    },
    createNativeReplacement() {
      return runInDetachedAsyncContext(() =>
        createSqliteReadOnlyWorkerSession({
          ...host,
          env,
          cwd,
          argv,
          transport: { kind: "native" },
        }),
      );
    },
    compatible(launch: SqliteReadOnlyWorkerLaunch) {
      return !retired && isSameSqliteReadOnlyWorkerLaunch(capturedLaunch, launch);
    },
    run(pathname: string, options: SqliteReadOnlyWorkerOptions) {
      if (retired) {
        return Promise.reject(new Error("SQLite read-only worker is closed"));
      }
      if (
        options.mode === "auth-profile-rows" &&
        options.source === "canonical" &&
        !options.artifactPreserving
      ) {
        const databasePath = path.resolve(pathname);
        if (!authReaderResources.has(databasePath)) {
          authReaderResources.set(
            databasePath,
            registerOpenClawAgentDatabaseReadCandidateResource({
              path: databasePath,
              revoke: () => retire(new Error("Auth profile reader owner was revoked")),
              close: () => session.close(),
            }),
          );
        }
      }
      return (pendingOperation = new Promise<SqliteReadOnlyWorkerValue>((resolve, reject) => {
        stderr = "";
        outputBytes = 0;
        const abort = () => retire(options.signal?.reason);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const id = ++sequence;
        pending = {
          id,
          mode: options.mode,
          ...(options.mode === "auth-profile-rows"
            ? { transfer: createSqliteAuthTransferReceiver() }
            : options.mode === "operation"
              ? { transfer: createSqliteOperationTransferReceiver(options.command.type) }
              : {}),
          resolve,
          reject,
          cleanup: () => {
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", abort);
          },
        };
        options.signal?.addEventListener("abort", abort, { once: true });
        if (options.signal?.aborted) {
          abort();
          return;
        }
        const send = async () => {
          try {
            if (!host.deadlineOwnedByCaller()) {
              const { timeoutMs, size } = await host.readBudget(pathname);
              if (retired) {
                return;
              }
              timer = setTimeout(
                () => retire(host.timeoutError(pathname, timeoutMs, size)),
                timeoutMs,
              );
            }
            if (ready) {
              await ready;
              if (retired) {
                return;
              }
            }
            if (!workerReady) {
              await workerReadySignal;
              if (retired) {
                return;
              }
            }
            const request = {
              id,
              args: host.requestArgs(pathname, options),
              ...(options.mode === "auth-profile-rows" || options.mode === "operation"
                ? {
                    [options.mode === "operation" ? "operation" : "auth"]: {
                      expectedIdentity: options.expectedIdentity,
                      expectedBirthtime: options.expectedBirthtime,
                      artifactPreserving: options.artifactPreserving,
                      ...(options.mode === "operation"
                        ? { command: serialize(options.command).toString("base64") }
                        : {
                            immutable: options.immutable,
                            retainReader:
                              !host.pooledRead &&
                              options.source === "canonical" &&
                              !options.artifactPreserving,
                            schema:
                              options.source === "canonical" && !options.artifactPreserving
                                ? captureSqliteAuthSchema(pathname, options.expectedIdentity)
                                : undefined,
                          }),
                    },
                  }
                : {}),
            };
            if (
              options.mode === "operation" &&
              Buffer.byteLength(JSON.stringify(request)) > SQLITE_READONLY_WORKER_MAX_BUFFER
            ) {
              throw new Error("SQLite read-only operation exceeded its request buffer");
            }
            sendMessage(request);
          } catch (error) {
            retire(error);
          }
        };
        void send();
      }));
    },
    setIdle,
    async close() {
      session.setIdle(false);
      if (retired) {
        await closed;
        return;
      }
      retired = true;
      // An idle child may flush Node's compile cache before exiting. Retain the
      // inspection budget as a ceiling if shutdown does not finish normally.
      const timer = setTimeout(() => retire(), host.closeTimeoutMs);
      try {
        if (ready) {
          await ready;
        }
        if (!workerReady) {
          await workerReadySignal;
        }
        // Child-owned disconnect preserves Node's process-and-pipes close event.
        if (!nativeClosed) {
          sendMessage("close");
        }
      } catch (error) {
        retire(error);
      }
      try {
        await closed;
      } finally {
        clearTimeout(timer);
      }
    },
  };
  host.runtimeGeneration?.retain(session, async () => {
    await pendingOperation?.catch(() => undefined);
    return () => session.close();
  });
  return session;
}
