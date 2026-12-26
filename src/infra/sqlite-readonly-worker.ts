import childProcess from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { formatByteSize } from "@openclaw/normalization-core";
import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { resolveForwardedNodeCompilerArgs } from "../bootstrap/node-compiler-args.js";
import { resolveStateDir } from "../config/state-dir.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getSpawnBroker, runWithSpawnBroker } from "../process/spawn-broker/context.js";
import type { SpawnBrokerHost } from "../process/spawn-broker/host.js";
import { supportsSpawnBrokerCommandTransport } from "../process/spawn-broker/pipe.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { isArtifactPreservingStateRead } from "../state/artifact-preserving-state-reads.js";
import type { PreservedOrphanTaskDelivery } from "../state/openclaw-state-db-task-delivery-recovery-preservation.js";
import { readCustodiedDrainedSqliteSource } from "../state/openclaw-state-maintenance-context.js";
import { withSelectedSqliteLibraryEnv } from "./bun-sqlite-library.js";
import {
  assertChildRuntimeAvailable,
  classifyChildRuntimeFailure,
  observeChildRuntime,
  prepareChildRuntimeFailure,
} from "./child-runtime-viability.js";
import type { BackupEngine } from "./database-engine/types.js";
import { hasErrnoCode } from "./errno.js";
import { resolveNodeCompileCacheEnv } from "./node-compile-cache-env.js";
import { SQLITE_READONLY_CHILD_ARG } from "./runtime-process-entrypoints.js";
import { resolveRuntimeProcessEntrypointUrl } from "./runtime-process-url.js";
import {
  captureRuntimeWorkerSource,
  resolveRuntimeWorkerGenerationUrl,
} from "./runtime-worker-generation.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerEnv } from "./runtime-worker-url.js";
import { tryProcessCwd } from "./safe-cwd.js";
import { retainSnapshotWork } from "./sqlite-readonly-location-cleanup.js";
import type { SqliteReadOnlyOperations } from "./sqlite-readonly-operation-registry.js";
import { runSqliteReadOnlySyncBridge } from "./sqlite-readonly-sync-bridge.js";
import {
  createSqliteReadOnlyWorkerScope,
  readOnlyWorkerScope,
  SqliteReadOnlyWorkerScopeClosedError,
} from "./sqlite-readonly-worker-context.js";
import { createSqliteReadOnlyWorkerPool } from "./sqlite-readonly-worker-pool.js";
import {
  SQLITE_READONLY_SESSION_READY_ARG,
  SQLITE_READONLY_WORKER_MAX_BUFFER,
  readSqliteReadOnlyWorkerValue,
  sqliteReadOnlyWorkerRequestArgs,
  type SqliteReadOnlyWorkerOptions,
  type SqliteReadOnlyWorkerOutput,
  type SqliteReadOnlyWorkerValue,
  type SqliteAuthProfileReadOptions,
  type SqliteBackupEngineReadOptions,
  type SqliteReadOnlyOperationOptions,
  type SqliteAuthProfileRows,
  type SqliteSnapshotReclamation,
} from "./sqlite-readonly-worker-protocol.js";
import type { SqliteReadOnlyWorkerLaunch } from "./sqlite-readonly-worker-session-types.js";
import { createSqliteReadOnlyWorkerSession } from "./sqlite-readonly-worker-session.js";
import type { DatabaseFileIdentity } from "./sqlite-worker-identity.js";

export { createSqliteReadOnlyWorkerScope } from "./sqlite-readonly-worker-context.js";

const SLOW_HARDWARE_HEADROOM = 10;
const SQLITE_INSPECTION_TIMEOUT_MS = 30_000 * SLOW_HARDWARE_HEADROOM;
const SQLITE_INSPECTION_BYTES_PER_SECOND = 32 * 1024 * 1024;
const log = createSubsystemLogger("state/sqlite");

export function resolveSqliteInspectionBudget(
  operation: string,
  pathname: string,
  sizeBytes: number | bigint | undefined,
): { timeoutMs: number; size: string } {
  const timeoutMs = resolveTimerTimeoutMs(
    SQLITE_INSPECTION_TIMEOUT_MS +
      Math.ceil(
        (4 * SLOW_HARDWARE_HEADROOM * Number(sizeBytes ?? 0)) / SQLITE_INSPECTION_BYTES_PER_SECOND,
      ) *
        1000,
    SQLITE_INSPECTION_TIMEOUT_MS,
  );
  const size =
    sizeBytes === undefined
      ? "unknown size"
      : formatByteSize(Number(sizeBytes), {
          style: "iec",
          maxUnit: "giga",
          separator: " ",
          fractionDigits: sizeBytes < 1024n ? 0 : 1,
        });
  if (timeoutMs > SQLITE_INSPECTION_TIMEOUT_MS) {
    log.debug(`SQLite ${operation} for ${pathname}: ${size}, budget ${timeoutMs / 1000} seconds`);
  }
  return { timeoutMs, size };
}

export function resolveAggregateSqliteInspectionTimeoutMs(
  operation: string,
  databases: readonly { path: string; sizeBytes: bigint | undefined }[],
): number {
  let timeoutMs = 0;
  for (const database of databases) {
    timeoutMs += resolveSqliteInspectionBudget(
      operation,
      database.path,
      database.sizeBytes,
    ).timeoutMs;
  }
  return resolveTimerTimeoutMs(
    timeoutMs,
    SQLITE_INSPECTION_TIMEOUT_MS,
    SQLITE_INSPECTION_TIMEOUT_MS,
  );
}

export function readSqliteInspectionBudget(
  operation: string,
  pathname: string,
  mainSizeBytes?: bigint,
): { timeoutMs: number; size: string } {
  let sizeBytes = mainSizeBytes;
  try {
    sizeBytes ??= fs.statSync(pathname, { bigint: true }).size;
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      try {
        sizeBytes += fs.statSync(pathname + suffix, { bigint: true }).size;
      } catch (error) {
        if (!hasErrnoCode(error, "ENOENT")) {
          throw error;
        }
      }
    }
  } catch {}
  return resolveSqliteInspectionBudget(operation, pathname, sizeBytes);
}

export async function readSqliteInspectionBudgetAsync(
  operation: string,
  pathname: string,
  mainSizeBytes?: bigint,
): Promise<{ timeoutMs: number; size: string }> {
  let sizeBytes = mainSizeBytes;
  try {
    sizeBytes ??= (await fs.promises.stat(pathname, { bigint: true })).size;
    const sidecars = await Promise.allSettled(
      ["-wal", "-shm", "-journal"].map((suffix) =>
        fs.promises.stat(pathname + suffix, { bigint: true }),
      ),
    );
    for (const stat of sidecars) {
      if (stat.status === "fulfilled") {
        sizeBytes += stat.value.size;
      } else if (!hasErrnoCode(stat.reason, "ENOENT")) {
        break;
      }
    }
  } catch {}
  return resolveSqliteInspectionBudget(operation, pathname, sizeBytes);
}

export function sqliteInspectionTimeoutError(
  operation: string,
  pathname: string,
  timeoutMs: number,
  size: string,
): Error {
  return new Error(
    `SQLite ${operation} timed out after ${timeoutMs / 1000} seconds (budget for ${size}) for ${pathname}. Stop the Gateway service and other OpenClaw processes using this database, then retry; if already stopped, check storage performance.`,
  );
}

export async function withSqliteReadOnlyWorkerScope<T>(
  operation: () => Promise<T>,
  options?: { signal: AbortSignal; deadlineOwnedByCaller: boolean },
): Promise<T> {
  if (!options && readOnlyWorkerScope.getStore()?.active) {
    return operation();
  }
  const scope = createSqliteReadOnlyWorkerScope(options);
  try {
    return await scope.run(operation);
  } finally {
    await scope.close();
  }
}

export function isSqliteInspectionDeadlineOwnedByCaller(): boolean {
  return readOnlyWorkerScope.getStore()?.deadlineOwnedByCaller === true;
}

export function runScopedSqliteInspection<T>(
  signal: AbortSignal | undefined,
  inspect: (signal: AbortSignal | undefined) => Promise<T>,
): Promise<T> {
  const scope = readOnlyWorkerScope.getStore();
  if (!scope) {
    return inspect(signal);
  }
  if (!scope.active) {
    return Promise.reject(new SqliteReadOnlyWorkerScopeClosedError());
  }
  const scopedSignal = signal
    ? AbortSignal.any([signal, scope.controller.signal])
    : scope.controller.signal;
  const operation = inspect(scopedSignal);
  scope.pending.add(operation);
  void operation.then(
    () => scope.pending.delete(operation),
    () => scope.pending.delete(operation),
  );
  return operation;
}

function sqliteReadOnlyWorkerArgv(args: string[]) {
  const { moduleUrl, runtimeGeneration } = captureRuntimeWorkerSource(
    resolveRuntimeProcessEntrypointUrl(
      args[0] === "content-version" || args[0] === "file-generation"
        ? "sqliteSourceRevision"
        : "sqliteReadOnly",
    ),
  );
  return {
    moduleUrl,
    runtimeGeneration,
    argv: [
      ...resolveForwardedNodeCompilerArgs(),
      ...resolveRuntimeWorkerArgv(moduleUrl),
      SQLITE_READONLY_CHILD_ARG,
      ...args,
    ],
  };
}

export function captureSqliteReadOnlyWorkerLaunch(
  env?: NodeJS.ProcessEnv,
  source?: SqliteAuthProfileReadOptions["source"],
): SqliteReadOnlyWorkerLaunch {
  const broker = source === undefined ? undefined : getSpawnBroker();
  return {
    runtimeGeneration: captureRuntimeWorkerSource(
      resolveRuntimeProcessEntrypointUrl("sqliteReadOnly"),
    ).runtimeGeneration,
    env: {
      ...withSelectedSqliteLibraryEnv(resolveNodeCompileCacheEnv(env)),
      OPENCLAW_STATE_DIR: resolveStateDir(env),
    },
    cwd: tryProcessCwd() ?? tmpdir(),
    transport: broker ? { kind: "broker", owner: broker } : { kind: "native" },
  };
}

export function createScopedSqliteReadOnlyWorker(
  launch: ReturnType<typeof captureSqliteReadOnlyWorkerLaunch> & {
    retainLifetime?: boolean;
    retainOnOperationError?: boolean;
    pooledRead?: boolean;
  },
): ReturnType<typeof createSqliteReadOnlyWorkerSession> {
  const workerUrl = resolveRuntimeProcessEntrypointUrl("sqliteReadOnly");
  return runInDetachedAsyncContext(() =>
    createSqliteReadOnlyWorkerSession({
      ...launch,
      argv: [
        ...resolveForwardedNodeCompilerArgs(),
        ...resolveRuntimeWorkerArgv(
          resolveRuntimeWorkerGenerationUrl(workerUrl, launch.runtimeGeneration),
        ),
        SQLITE_READONLY_CHILD_ARG,
        "session",
      ],
      requestArgs: sqliteReadOnlyWorkerRequestArgs,
      readBudget: (pathname) => readSqliteInspectionBudgetAsync("read-only snapshot", pathname),
      deadlineOwnedByCaller:
        launch.retainLifetime === false ? () => false : isSqliteInspectionDeadlineOwnedByCaller,
      timeoutError: (pathname, timeoutMs, size) =>
        sqliteInspectionTimeoutError("read-only snapshot", pathname, timeoutMs, size),
      closeTimeoutMs: SQLITE_INSPECTION_TIMEOUT_MS,
    }),
  );
}

export async function runSqliteReadOnlyOperation<Key extends keyof SqliteReadOnlyOperations>(
  pathname: string,
  command: { type: Key; input: SqliteReadOnlyOperations[Key]["input"] },
  options: Omit<SqliteReadOnlyOperationOptions, "mode" | "command">,
): Promise<Awaited<SqliteReadOnlyOperations[Key]["output"]>> {
  const capturedCommand = structuredClone(command);
  const result = await runSqliteReadOnlyWorker(pathname, {
    ...options,
    mode: "operation",
    command: capturedCommand,
  });
  return readOperationResult(capturedCommand.type, result);
}

function readOperationResult<Key extends keyof SqliteReadOnlyOperations>(
  type: Key,
  result: SqliteReadOnlyWorkerValue,
): Awaited<SqliteReadOnlyOperations[Key]["output"]> {
  if (typeof result !== "object" || !("operation" in result) || result.operation !== type) {
    throw new Error("SQLite read-only worker returned a different operation");
  }
  // SAFETY: The registered handler and validated transfer envelope bind this command to its result.
  return result.value as Awaited<SqliteReadOnlyOperations[Key]["output"]>;
}

export function runSqliteReadOnlyWorker(
  pathname: string,
  options: {
    mode: "task-delivery-recovery";
    sourcePath: string;
    recoveryDirectory: string;
    signal?: AbortSignal;
  },
): Promise<PreservedOrphanTaskDelivery>;
export function runSqliteReadOnlyWorker(
  pathname: string,
  options: SqliteReadOnlyOperationOptions,
): Promise<SqliteReadOnlyWorkerValue>;
export function runSqliteReadOnlyWorker(
  pathname: string,
  options: SqliteAuthProfileReadOptions,
): Promise<SqliteAuthProfileRows>;
export function runSqliteReadOnlyWorker(
  pathname: string,
  options: SqliteBackupEngineReadOptions,
): Promise<BackupEngine>;
export function runSqliteReadOnlyWorker(
  pathname: string,
  options: {
    mode: "sync" | "async" | "file-generation";
    stagingRoot?: string;
    signal?: AbortSignal;
    expectedSourceIdentity?: DatabaseFileIdentity;
  },
): Promise<string>;
export function runSqliteReadOnlyWorker(
  pathname: string,
  options: { mode: "consolidated"; stagingRoot: string; signal?: AbortSignal },
): Promise<string>;
export function runSqliteReadOnlyWorker(
  pathname: string,
  inputOptions: SqliteReadOnlyWorkerOptions,
): Promise<SqliteReadOnlyWorkerValue> {
  const options: SqliteReadOnlyWorkerOptions =
    (inputOptions.mode === "auth-profile-rows" || inputOptions.mode === "operation") &&
    inputOptions.source === "canonical" &&
    isArtifactPreservingStateRead("agent", pathname)
      ? inputOptions.mode === "auth-profile-rows" && readCustodiedDrainedSqliteSource(pathname)
        ? { ...inputOptions, artifactPreserving: true, immutable: true }
        : { ...inputOptions, artifactPreserving: true }
      : inputOptions;
  return runScopedSqliteInspection(options.signal, (signal) => {
    const scope = readOnlyWorkerScope.getStore();
    if (!scope) {
      return runSqliteReadOnlyWorkerOnce(pathname, options);
    }
    const scopedOptions = { ...options, signal };
    const useScopedWorker = options.mode === "sync" && !scope.busy;
    if (useScopedWorker) {
      scope.busy = true;
    }
    if (
      scopedOptions.mode === "auth-profile-rows" ||
      scopedOptions.mode === "operation" ||
      scopedOptions.mode === "backup-engine" ||
      scopedOptions.mode === "backup-engine-preserving"
    ) {
      const launch =
        scopedOptions.mode === "auth-profile-rows" || scopedOptions.mode === "operation"
          ? captureSqliteReadOnlyWorkerLaunch(scopedOptions.env, scopedOptions.source)
          : captureSqliteReadOnlyWorkerLaunch(undefined, "canonical");
      return sqliteReadOnlyWorkerPool.run(pathname, scopedOptions, launch);
    }
    return (async () => {
      if (!useScopedWorker) {
        return runSqliteReadOnlyWorkerOnce(pathname, scopedOptions);
      }
      try {
        const launch = captureSqliteReadOnlyWorkerLaunch();
        if (!scope.worker?.compatible(launch)) {
          await scope.worker?.close();
          scopedOptions.signal?.throwIfAborted();
          scope.worker = createScopedSqliteReadOnlyWorker(launch);
        }
        return await scope.worker.run(pathname, scopedOptions);
      } finally {
        scope.busy = false;
      }
    })();
  });
}

const sqliteReadOnlyWorkerPool = createSqliteReadOnlyWorkerPool(createScopedSqliteReadOnlyWorker);

export function closeSqliteReadOnlyWorkersForBroker(broker: SpawnBrokerHost): Promise<void> {
  return sqliteReadOnlyWorkerPool.closeBroker(broker);
}

export async function reclaimAbandonedSqliteSnapshots(
  signal: AbortSignal,
): Promise<SqliteSnapshotReclamation> {
  const launch = captureSqliteReadOnlyWorkerLaunch();
  const { argv, runtimeGeneration } = sqliteReadOnlyWorkerArgv(["staging-sweep"]);
  return runScopedSqliteInspection(signal, (scopedSignal) => {
    scopedSignal?.throwIfAborted();
    return runOneShotSqliteInspection({
      mode: "staging-sweep",
      operation: "snapshot reclamation",
      argv,
      runtimeGeneration,
      signal: scopedSignal,
      env: launch.env,
      cwd: launch.cwd,
      stoppedFailure: "snapshot owner stopped",
      read: (output) => {
        scopedSignal?.throwIfAborted();
        return readSqliteReadOnlyWorkerValue(output, "staging-sweep");
      },
    });
  });
}

export function runSqliteReadOnlyWorkerOnce(
  pathname: string,
  options: SqliteReadOnlyWorkerOptions,
  launch?: Pick<SqliteReadOnlyWorkerLaunch, "env" | "cwd"> & {
    deadlineOwnedByCaller?: boolean;
  },
): Promise<SqliteReadOnlyWorkerValue> {
  if (
    options.mode === "auth-profile-rows" ||
    options.mode === "operation" ||
    options.mode === "backup-engine" ||
    options.mode === "backup-engine-preserving"
  ) {
    const workerLaunch =
      options.mode === "auth-profile-rows" || options.mode === "operation"
        ? captureSqliteReadOnlyWorkerLaunch(options.env, options.source)
        : captureSqliteReadOnlyWorkerLaunch(undefined, "canonical");
    return sqliteReadOnlyWorkerPool.run(pathname, options, workerLaunch);
  }
  const { argv, runtimeGeneration } = sqliteReadOnlyWorkerArgv(
    sqliteReadOnlyWorkerRequestArgs(pathname, options),
  );
  return runOneShotSqliteInspection({
    pathname,
    operation: "read-only snapshot",
    argv,
    runtimeGeneration,
    signal: options.signal,
    deadlineOwnedByCaller:
      launch?.deadlineOwnedByCaller ?? isSqliteInspectionDeadlineOwnedByCaller(),
    env: launch?.env,
    cwd: launch?.cwd,
    stoppedFailure: "snapshot owner stopped",
    read: (output) => {
      options.signal?.throwIfAborted();
      return readSqliteReadOnlyWorkerValue(output, options.mode);
    },
  });
}

export function runOneShotSqliteInspection<T>(
  params: {
    operation: string;
    argv: string[];
    runtimeGeneration?: ReturnType<typeof captureRuntimeWorkerSource>["runtimeGeneration"];
    signal?: AbortSignal;
    deadlineOwnedByCaller?: boolean;
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    stoppedFailure: string;
    read: (output: Extract<SqliteReadOnlyWorkerOutput, { kind: "launched" }>) => T;
  } & ({ pathname: string; mode?: never } | { mode: "staging-sweep"; pathname?: never }),
): Promise<T> {
  assertChildRuntimeAvailable();
  const pathname = params.mode === "staging-sweep" ? "snapshot staging" : params.pathname;
  const env = withSelectedSqliteLibraryEnv(params.env ?? resolveNodeCompileCacheEnv());
  const executable = process.execPath;
  const cwd = params.cwd ?? tryProcessCwd();
  const broker =
    process.platform === "linux" &&
    process.env.OPENCLAW_GATEWAY_HOST_LIFELINE?.trim() !== "stdin" &&
    supportsSpawnBrokerCommandTransport()
      ? getSpawnBroker()
      : undefined;
  let stopped = false;
  let stop = () => {
    stopped = true;
  };
  const operation = (async () => {
    const { timeoutMs, size } =
      params.mode === "staging-sweep"
        ? resolveSqliteInspectionBudget(params.operation, pathname, undefined)
        : await readSqliteInspectionBudgetAsync(params.operation, pathname);
    params.signal?.throwIfAborted();
    if (stopped) {
      throw new Error(params.stoppedFailure);
    }
    if (broker) {
      const controller = new AbortController();
      stop = () => controller.abort(new Error(params.stoppedFailure));
      const signal = params.signal
        ? AbortSignal.any([params.signal, controller.signal])
        : controller.signal;
      const { runUtf8CommandWithTimeout } = await import("../process/exec-runner.js");
      return runInDetachedAsyncContext(() =>
        runWithSpawnBroker(broker, async () => {
          const result = await runUtf8CommandWithTimeout([executable, ...params.argv], {
            cwd,
            preparedEnv: { ...env },
            signal,
            timeoutMs: params.deadlineOwnedByCaller ? undefined : timeoutMs,
            killSignal: "SIGKILL",
            maxOutputBytes: SQLITE_READONLY_WORKER_MAX_BUFFER,
            terminateOnOutputLimit: true,
            joinBrokerCleanup: true,
          }).catch(async (error: unknown) => {
            if (
              !signal.aborted &&
              (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ENOTDIR"))
            ) {
              const failure = await prepareChildRuntimeFailure({ error, probe: false });
              signal.throwIfAborted();
              throw failure ?? error;
            }
            throw error;
          });
          signal.throwIfAborted();
          const { stdout, stderr, code, termination } = result;
          if (termination !== "exit" || code !== 0) {
            const failure = await prepareChildRuntimeFailure({ stderr, probe: false });
            signal.throwIfAborted();
            if (failure) {
              throw failure;
            }
          }
          return params.read({
            kind: "launched",
            stdout,
            stderr,
            status: termination === "exit" ? code : null,
            failure: result.outputLimitExceeded
              ? "exceeded output limit"
              : termination === "timeout"
                ? sqliteInspectionTimeoutError(params.operation, pathname, timeoutMs, size).message
                : code !== 0
                  ? `exited unsuccessfully: ${result.signal ?? `code ${code}`}`
                  : undefined,
          });
        }),
      );
    }
    return new Promise<T>((resolve, reject) => {
      let output: Extract<SqliteReadOnlyWorkerOutput, { kind: "launched" }> = {
        kind: "launched",
        stderr: "",
        stdout: "",
        status: null,
      };
      let nativeClosed = false;
      const child = childProcess.execFile(
        executable,
        params.argv,
        {
          encoding: "utf8",
          windowsHide: true,
          env,
          ...(cwd === tryProcessCwd() ? {} : { cwd }),
          maxBuffer: SQLITE_READONLY_WORKER_MAX_BUFFER,
          timeout: params.deadlineOwnedByCaller ? undefined : timeoutMs,
          killSignal: "SIGKILL",
        },
        (error, stdout, stderr) => {
          const timedOut = error?.killed && error.signal === "SIGKILL" && error.code == null;
          output = {
            kind: "launched",
            status: child.exitCode,
            failure: error
              ? stopped
                ? params.stoppedFailure
                : timedOut
                  ? sqliteInspectionTimeoutError(params.operation, pathname, timeoutMs, size)
                      .message
                  : `exited unsuccessfully: ${error.message}`
              : undefined,
            stderr,
            stdout,
            cause: error ?? undefined,
          };
        },
      );
      const runtimeFailure = observeChildRuntime(child);
      const abort = () => {
        if (!stopped && !nativeClosed) {
          stopped = true;
          child.kill("SIGKILL");
        }
      };
      stop = abort;
      const finishClose = async () => {
        nativeClosed = true;
        try {
          const failure = await runtimeFailure();
          if (failure) {
            throw failure;
          }
          resolve(params.read(output));
        } catch (workerError) {
          reject(workerError instanceof Error ? workerError : new Error(String(workerError)));
        } finally {
          params.signal?.removeEventListener("abort", abort);
        }
      };
      child.once("close", () => {
        void finishClose();
      });
      params.signal?.addEventListener("abort", abort, { once: true });
      if (params.signal?.aborted) {
        abort();
      }
    });
  })();
  if (params.runtimeGeneration) {
    const settled = operation.then(
      () => undefined,
      () => undefined,
    );
    params.runtimeGeneration.retain(settled, () => settled);
  }
  return retainSnapshotWork(operation, () => stop());
}

export function runSqliteReadOnlyWorkerSync(
  pathname: string,
  stagingRoot: undefined,
  mode: "state-sqlite-populated",
): boolean;
export function runSqliteReadOnlyWorkerSync(
  pathname: string,
  stagingRoot: undefined,
  mode: "backup-engine" | "backup-engine-preserving",
): BackupEngine;
export function runSqliteReadOnlyWorkerSync(
  pathname: string,
  stagingRoot: string | undefined,
  mode?: "sync" | "content-version" | "file-generation" | "update-generation",
  expectedSourceIdentity?: DatabaseFileIdentity,
): string;
export function runSqliteReadOnlyWorkerSync(
  pathname: string,
  stagingRoot: string | undefined,
  mode:
    | "sync"
    | "content-version"
    | "file-generation"
    | "update-generation"
    | "backup-engine-preserving"
    | "state-sqlite-populated"
    | "backup-engine" = "sync",
  expectedSourceIdentity?: DatabaseFileIdentity,
): string | BackupEngine | boolean {
  assertChildRuntimeAvailable();
  const { timeoutMs, size } = readSqliteInspectionBudget("read-only snapshot", pathname);
  if (mode === "backup-engine" || mode === "backup-engine-preserving") {
    const {
      argv: sessionArgv,
      moduleUrl,
      runtimeGeneration,
    } = sqliteReadOnlyWorkerArgv(["session", SQLITE_READONLY_SESSION_READY_ARG]);
    const bridgeResult = runSqliteReadOnlySyncBridge({
      pathname,
      args: sqliteReadOnlyWorkerRequestArgs(pathname, { mode }),
      sessionArgv,
      env: resolveRuntimeWorkerEnv(
        moduleUrl,
        withSelectedSqliteLibraryEnv(resolveNodeCompileCacheEnv()),
      ),
      timeoutMs,
      timeoutErrorMessage: sqliteInspectionTimeoutError(
        "read-only snapshot",
        pathname,
        timeoutMs,
        size,
      ).message,
      runtimeGeneration,
    });
    const runtimeFailure = classifyChildRuntimeFailure(bridgeResult.runtimeCheck);
    if (runtimeFailure) {
      throw runtimeFailure;
    }
    return readSqliteReadOnlyWorkerValue(bridgeResult.output, mode);
  }
  const result = childProcess.spawnSync(
    process.execPath,
    sqliteReadOnlyWorkerArgv(
      sqliteReadOnlyWorkerRequestArgs(pathname, { mode, stagingRoot, expectedSourceIdentity }),
    ).argv,
    {
      encoding: "utf8",
      windowsHide: true,
      stdio: "pipe",
      env: withSelectedSqliteLibraryEnv(resolveNodeCompileCacheEnv()),
      maxBuffer: SQLITE_READONLY_WORKER_MAX_BUFFER,
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    },
  );
  const runtimeFailure = classifyChildRuntimeFailure({
    error: result.error,
    stderr: result.stderr,
    signal: result.signal,
    started: Boolean(result.stdout),
  });
  if (runtimeFailure) {
    throw runtimeFailure;
  }
  const output: SqliteReadOnlyWorkerOutput = result.error
    ? {
        kind: "launch-failed",
        error: new Error(
          hasErrnoCode(result.error, "ETIMEDOUT")
            ? sqliteInspectionTimeoutError("read-only snapshot", pathname, timeoutMs, size).message
            : `SQLite read-only worker failed to start for ${pathname}: ${result.error.message}`,
          { cause: result.error },
        ),
      }
    : {
        kind: "launched",
        stdout: result.stdout,
        stderr: result.stderr,
        status: result.status,
        failure:
          result.status === 0
            ? undefined
            : `exited with ${result.signal ? `signal ${result.signal}` : `code ${result.status}`}`,
      };
  if (mode === "state-sqlite-populated") {
    return readSqliteReadOnlyWorkerValue(output, mode);
  }
  return readSqliteReadOnlyWorkerValue(output, mode);
}
