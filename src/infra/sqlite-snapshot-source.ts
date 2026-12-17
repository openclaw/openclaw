import { AsyncLocalStorage } from "node:async_hooks";
import fs, { type BigIntStats } from "node:fs";
import path from "node:path";
import { coerceErrorMessage } from "@openclaw/normalization-core/error-coercion";
import {
  createRetainedOperation,
  mapRetainedOperation,
  type RetainedOperation,
} from "@openclaw/worker-runtime/lifecycle";
import {
  artifactPreservingReads,
  isArtifactPreservingStateRead,
} from "../state/artifact-preserving-state-reads.js";
import {
  getOpenClawDatabaseMaintenanceScope,
  readCustodiedDrainedSqliteSource,
} from "../state/openclaw-state-maintenance-context.js";
import { getDatabaseEngineInput } from "./database-engine/context.js";
import { openNodeSqliteDatabase, resolveImmutableSqliteFileUri } from "./node-sqlite.js";
import type { SqliteDatabaseAdmissionLocation } from "./sqlite-database-admission-record.js";
import {
  resolveSqliteDatabaseFilePath,
  retainSqliteDatabaseAdmissionForPath,
} from "./sqlite-database-admission.js";
import { SqliteSnapshotCleanupError } from "./sqlite-lifecycle-errors.js";
import { prepareSqliteSnapshotFromLiveOwner } from "./sqlite-live-snapshot.js";
import { resolvePrivateSqliteSnapshotStagingRoot } from "./sqlite-private-directory.js";
import { captureSqlitePrivateSnapshotFamily } from "./sqlite-private-snapshot-fork.js";
import {
  adoptPreparedLocation,
  removeTempDirectory,
  removeTempDirectoryAsync,
  registerRetainedSnapshotTempDirectory,
  retainSnapshotTempDirectory,
} from "./sqlite-readonly-location-cleanup.js";
import type {
  PreparedSqliteReadOnlyLocation,
  AsyncPreparedSqliteReadOnlyLocation,
  RetainedSqliteSnapshotPreparation,
  SqlitePrivateSnapshotFamily,
} from "./sqlite-readonly-location.types.js";
import { resolveSqliteInspectionSignal } from "./sqlite-readonly-worker-context.js";
import {
  captureSqliteReadOnlyWorkerLaunch,
  createScopedSqliteReadOnlyWorker,
  isSqliteInspectionDeadlineOwnedByCaller,
  runSqliteReadOnlyWorker,
  runSqliteReadOnlyWorkerSync,
  runSqliteReadOnlyWorkerOnce,
} from "./sqlite-readonly-worker.js";
import {
  bindReusableSqliteSource,
  captureFamily,
  captureReusableSqliteSource,
  createLeasedSqliteSnapshotPreparation,
  isSqliteSnapshotReuseActive,
  leaseReusableSqliteSnapshot,
  publishBoundReusableSqliteSnapshot,
  publishReusableSqliteSnapshot,
} from "./sqlite-snapshot-reuse.js";
import {
  prepareSingleFlightSqliteSnapshot,
  startSingleFlightSqliteSnapshot,
} from "./sqlite-snapshot-single-flight.js";
import { captureSqliteSnapshotStagingOwner } from "./sqlite-snapshot-staging-owner.js";
import {
  createSqliteSnapshotStagingDirectory,
  createSqliteSnapshotStagingDirectorySync,
} from "./sqlite-snapshot-staging.js";
import {
  readDatabasePathIdentitySync,
  readDatabaseFileIdentity,
  type DatabaseFileIdentity,
  type DatabasePathIdentity,
} from "./sqlite-worker-identity.js";
import { isUpdateRehearsalPrivateDatabase } from "./update-rehearsal-paths.js";

type ArtifactReadScope = Exclude<
  ReturnType<typeof artifactPreservingReads.getStore>,
  false | undefined
>;

function findArtifactSnapshot(scope: ArtifactReadScope, sourceIdentity: DatabasePathIdentity) {
  const snapshot = scope.snapshots.get(sourceIdentity.canonicalPath);
  if (
    snapshot &&
    (snapshot.sourceIdentity.key !== sourceIdentity.key ||
      snapshot.sourceIdentity.birthtime !== sourceIdentity.birthtime)
  ) {
    throw new Error("SQLite database file identity changed during inspection");
  }
  return snapshot;
}

function retainArtifactSnapshot(
  scope: ArtifactReadScope,
  prepared: PreparedSqliteReadOnlyLocation,
  sourceIdentity: DatabasePathIdentity,
) {
  const releaseScope = retainSnapshotTempDirectory(
    prepared.cleanupRoot ?? path.dirname(prepared.location),
  );
  scope.privateRoots.add(prepared.cleanupRoot ?? path.dirname(prepared.location));
  const snapshot = {
    ...prepared,
    sourceIdentity,
    cleanup: () => {
      releaseScope();
      return prepared.cleanup();
    },
    cleanupAsync: () => {
      releaseScope();
      return prepared.cleanupAsync();
    },
  };
  scope.snapshots.set(sourceIdentity.canonicalPath, snapshot);
  return snapshot;
}

export function getArtifactPreservingSqliteRead(
  pathname: string,
): DatabasePathIdentity | undefined {
  const scope = artifactPreservingReads.getStore();
  if (!scope) {
    return undefined;
  }
  const sourceIdentity = readDatabasePathIdentitySync(pathname);
  const snapshot = findArtifactSnapshot(scope, sourceIdentity);
  if (!snapshot) {
    return isUpdateRehearsalPrivateDatabase(pathname, process.env) ? sourceIdentity : undefined;
  }
  return readDatabasePathIdentitySync(snapshot.location);
}

export async function prepareArtifactPreservingSqliteRead(
  pathname: string,
  signal?: AbortSignal,
): Promise<void> {
  const scope = artifactPreservingReads.getStore();
  if (
    !scope ||
    getDatabaseEngineInput("agent") ||
    !isArtifactPreservingStateRead("agent", pathname) ||
    isUpdateRehearsalPrivateDatabase(pathname, process.env) ||
    readCustodiedDrainedSqliteSource(pathname)
  ) {
    return;
  }
  const sourceIdentity = readDatabasePathIdentitySync(pathname);
  if (findArtifactSnapshot(scope, sourceIdentity)) {
    return;
  }
  const prepared = await prepareSqliteReadOnlyLocation(pathname, {
    preserveSourceArtifacts: true,
    signal,
    reuse: true,
    expectedSourceIdentity: sourceIdentity,
  });
  if (scope.snapshots.has(sourceIdentity.canonicalPath)) {
    await prepared.cleanupAsync();
  } else {
    retainArtifactSnapshot(scope, prepared, sourceIdentity);
  }
}

function assertCustodiedSourceUnchanged(pathname: string, before: BigIntStats): void {
  const after = fs.statSync(pathname, { bigint: true, throwIfNoEntry: false });
  if (
    !after ||
    after.ino !== before.ino ||
    after.size !== before.size ||
    after.mtimeNs !== before.mtimeNs ||
    readCustodiedDrainedSqliteSource(pathname) === undefined
  ) {
    throw new Error(`SQLite source changed during in-place inspection: ${pathname}`);
  }
}

type SelectedSqliteReadOnlySource = {
  location: string;
  scope?: ArtifactReadScope;
  release?: () => void;
  assertCurrent?: () => void;
};

export type SqliteReadOnlyDatabaseSource = {
  location: string;
  admission: SqliteDatabaseAdmissionLocation;
  assertCurrent: () => void;
};

function selectSqliteReadOnlySource(pathname: string): SelectedSqliteReadOnlySource {
  const scope = artifactPreservingReads.getStore();
  if (!scope || !isArtifactPreservingStateRead("agent", pathname)) {
    return { location: pathname };
  }
  const sourceIdentity = readDatabasePathIdentitySync(pathname);
  let snapshot = findArtifactSnapshot(scope, sourceIdentity);
  const drained = snapshot
    ? undefined
    : readCustodiedDrainedSqliteSource(sourceIdentity.canonicalPath);
  if (!snapshot && !drained && !isUpdateRehearsalPrivateDatabase(pathname, process.env)) {
    const prepared = prepareSqliteReadOnlyLocationSync(pathname);
    snapshot = retainArtifactSnapshot(scope, prepared, sourceIdentity);
  }
  return {
    location:
      snapshot?.location ??
      (drained ? resolveImmutableSqliteFileUri(sourceIdentity.canonicalPath) : pathname),
    scope,
    release: snapshot
      ? retainSnapshotTempDirectory(snapshot.cleanupRoot ?? path.dirname(snapshot.location))
      : undefined,
    assertCurrent: drained
      ? () => assertCustodiedSourceUnchanged(sourceIdentity.canonicalPath, drained)
      : undefined,
  };
}

function openSelectedSqliteReadOnlyDatabase(
  source: SelectedSqliteReadOnlySource,
  options: Parameters<typeof openNodeSqliteDatabase>[1],
  expectedAdmissionIdentity?: string,
) {
  let database: ReturnType<typeof openNodeSqliteDatabase>;
  try {
    database = openNodeSqliteDatabase(
      source.location,
      { ...options, readOnly: true },
      expectedAdmissionIdentity,
    );
  } catch (error) {
    source.release?.();
    throw error;
  }
  if (source.scope || source.release) {
    const dispose = database.close.bind(database);
    const close = () => {
      if (database.isOpen) {
        dispose();
        source.assertCurrent?.();
      }
      source.release?.();
      source.scope?.readers.delete(close);
    };
    source.scope?.readers.add(close);
    database.close = close;
  }
  return database;
}

export function openSqliteReadOnlyDatabase(
  pathname: string,
  options: Parameters<typeof openNodeSqliteDatabase>[1] = {},
) {
  return openSelectedSqliteReadOnlyDatabase(selectSqliteReadOnlySource(pathname), options);
}

export function openSqliteReadOnlyDatabaseWithSource(
  pathname: string,
  options: Parameters<typeof openNodeSqliteDatabase>[1] = {},
) {
  const selected = selectSqliteReadOnlySource(pathname);
  const maintenance = getOpenClawDatabaseMaintenanceScope();
  let retained: ReturnType<typeof retainSqliteDatabaseAdmissionForPath>;
  try {
    const physicalPath = resolveSqliteDatabaseFilePath(selected.location);
    retained = physicalPath ? retainSqliteDatabaseAdmissionForPath(physicalPath) : undefined;
    if (!retained) {
      throw new Error("SQLite inspection source admission is unavailable");
    }
    maintenance?.assertReadAdmission();
  } catch (error) {
    retained?.release();
    selected.release?.();
    throw error;
  }
  const lease = retained;
  const database = openSelectedSqliteReadOnlyDatabase(
    {
      ...selected,
      release: () => {
        selected.release?.();
        lease.release();
      },
    },
    options,
    lease.admissionIdentity,
  );
  const source: SqliteReadOnlyDatabaseSource = {
    location: selected.location,
    admission: {
      identity: lease.admissionIdentity,
      canonicalPath: lease.identity.canonicalPath,
    },
    assertCurrent: () => {
      maintenance?.assertReadAdmission();
      if (!database.isOpen || !lease.isCurrent()) {
        throw new Error("SQLite inspection source is no longer current");
      }
      selected.assertCurrent?.();
    },
  };
  return { database, source };
}

export async function prepareSqliteReadOnlyLocation(
  pathname: string,
  options: {
    preserveSourceArtifacts?: boolean;
    signal?: AbortSignal;
    allowLiveOwner?: boolean;
    requireCleanup?: boolean;
    shared?: false;
    reuse?: true;
    expectedSourceIdentity?: DatabaseFileIdentity;
  } = {},
): Promise<PreparedSqliteReadOnlyLocation> {
  const signal = resolveSqliteInspectionSignal(options.signal);
  const preserveSourceArtifacts =
    options.preserveSourceArtifacts === true || isArtifactPreservingStateRead("agent", pathname);
  try {
    signal?.throwIfAborted();
    if (!preserveSourceArtifacts && options.allowLiveOwner !== false) {
      const owned = prepareSqliteSnapshotFromLiveOwner(pathname, signal);
      if (owned) {
        return await owned;
      }
    }
    signal?.throwIfAborted();
    const reusable = options.reuse === true && preserveSourceArtifacts;
    const lease = reusable
      ? leaseReusableSqliteSnapshot(pathname, options.expectedSourceIdentity)
      : undefined;
    if (lease) {
      return lease;
    }
    const requireCleanup = options.requireCleanup ?? options.signal !== undefined;
    const flight = prepareSingleFlightSqliteSnapshot(
      pathname,
      `${preserveSourceArtifacts ? "worker-sync" : "worker-async"}:${requireCleanup ? "strict" : "best-effort"}:sync-token${options.expectedSourceIdentity ? `:${JSON.stringify(options.expectedSourceIdentity)}` : ""}`,
      async (flightSignal, recordCleanupFailure) => {
        let stagingRoot: string | undefined;
        const source = reusable ? captureReusableSqliteSource(pathname) : undefined;
        try {
          flightSignal.throwIfAborted();
          stagingRoot = await createSqliteSnapshotStagingDirectory(undefined, false, flightSignal);
          flightSignal.throwIfAborted();
          const location = await runSqliteReadOnlyWorker(pathname, {
            mode: preserveSourceArtifacts ? "sync" : "async",
            signal: flightSignal,
            stagingRoot,
            expectedSourceIdentity: options.expectedSourceIdentity,
          });
          flightSignal.throwIfAborted();
          bindReusableSqliteSource(location, source);
          const prepared = adoptPreparedLocation(location, stagingRoot, requireCleanup);
          if (reusable) {
            prepared.privateFamily = captureFamily(prepared);
          }
          return prepared;
        } catch (error) {
          if (stagingRoot && !(await removeTempDirectoryAsync(stagingRoot))) {
            const failure = new SqliteSnapshotCleanupError(
              `${coerceErrorMessage(error)}; SQLite snapshot cleanup failed: ${stagingRoot}`,
              { cause: error },
            );
            recordCleanupFailure?.(failure);
            throw failure;
          }
          if (error instanceof SqliteSnapshotCleanupError) {
            recordCleanupFailure(error);
            throw error;
          }
          flightSignal.throwIfAborted();
          throw error;
        }
      },
      signal,
      options.shared === false ? { scope: {} } : undefined,
    );
    return reusable
      ? flight.then((prepared) =>
          publishBoundReusableSqliteSnapshot(pathname, prepared, () => prepared.cleanup()),
        )
      : flight;
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
}

export function startSqliteReadOnlyLocationAsync(
  inputPathname: string,
  options: {
    preserveSourceArtifacts?: boolean;
    signal?: AbortSignal;
    expectedSourceIdentity?: DatabaseFileIdentity;
    reuse?: true;
  } = {},
): RetainedSqliteSnapshotPreparation {
  const signal = resolveSqliteInspectionSignal(options.signal);
  signal?.throwIfAborted();
  const pathname = path.resolve(inputPathname);
  const preserveSourceArtifacts =
    options.preserveSourceArtifacts === true || isArtifactPreservingStateRead("agent", pathname);
  const expectedSourceIdentity =
    options.expectedSourceIdentity === undefined
      ? undefined
      : readDatabaseFileIdentity(options.expectedSourceIdentity);
  if (expectedSourceIdentity && !preserveSourceArtifacts) {
    throw new Error("SQLite source identity requires artifact-preserving preparation");
  }
  const lease =
    options.reuse && preserveSourceArtifacts
      ? leaseReusableSqliteSnapshot(pathname, expectedSourceIdentity)
      : undefined;
  if (lease) {
    return createLeasedSqliteSnapshotPreparation(lease);
  }
  const requireCleanup = options.signal !== undefined;
  const { env, cwd } = captureSqliteReadOnlyWorkerLaunch();
  const root = resolvePrivateSqliteSnapshotStagingRoot();
  const deadlineOwnedByCaller = isSqliteInspectionDeadlineOwnedByCaller();
  const staging = captureSqliteSnapshotStagingOwner();
  const runInContext = AsyncLocalStorage.snapshot();
  return startSingleFlightSqliteSnapshot(
    pathname,
    `${preserveSourceArtifacts ? "worker-sync" : "worker-async"}:${requireCleanup ? "strict" : "best-effort"}:async-token${expectedSourceIdentity ? `:${JSON.stringify(expectedSourceIdentity)}` : ""}`,
    (flightSignal) =>
      runInContext(() => {
        const task = staging.start(
          {
            type: "prepare",
            root,
            pathname,
            allowLegacyWorker: false,
            preserveSourceArtifacts,
            expectedSourceIdentity,
            deadlineOwnedByCaller,
            launch: { env, cwd, transport: { kind: "native" } },
          },
          flightSignal,
        );
        return {
          ...mapRetainedOperation(task, (reply) => {
            if (reply.type !== "prepared") {
              throw new Error(
                "SQLite snapshot producer returned an allocation without its prepared location",
              );
            }
            const prepared = adoptPreparedLocation(reply.location, reply.directory, requireCleanup);
            prepared.privateFamily = preserveSourceArtifacts
              ? captureSqlitePrivateSnapshotFamily(reply.location, reply.directory)
              : undefined;
            return prepared;
          }),
          startClose: () => task.startClose(),
        };
      }),
    signal,
    { scope: staging },
  );
}

export async function prepareSqliteReadOnlyLocationAwaited(
  inputPathname: string,
  options: {
    signal: AbortSignal;
    expectedSourceIdentity: DatabaseFileIdentity;
    allowLiveOwner?: boolean;
    reuse?: true;
  },
): Promise<AsyncPreparedSqliteReadOnlyLocation> {
  const signal = resolveSqliteInspectionSignal(options.signal);
  const pathname = path.resolve(inputPathname);
  const expectedSourceIdentity = readDatabaseFileIdentity(options.expectedSourceIdentity);
  const lease = options.reuse
    ? leaseReusableSqliteSnapshot(pathname, expectedSourceIdentity)
    : undefined;
  if (lease) {
    return lease;
  }
  if (options.reuse && !options.allowLiveOwner && isSqliteSnapshotReuseActive()) {
    return prepareSqliteReadOnlyLocation(pathname, {
      preserveSourceArtifacts: true,
      signal,
      requireCleanup: true,
      reuse: true,
      expectedSourceIdentity,
    });
  }
  return prepareSingleFlightSqliteSnapshot(
    pathname,
    `worker-${options.allowLiveOwner ? "metadata" : "sync"}:strict:awaited-token:${JSON.stringify(expectedSourceIdentity)}`,
    async (flightSignal, recordCleanupFailure) => {
      const allowLiveOwner = options.allowLiveOwner;
      return useAwaitedSnapshotWorker(
        flightSignal,
        recordCleanupFailure,
        async (worker, directory) => {
          const request = {
            mode: allowLiveOwner ? ("metadata" as const) : ("sync" as const),
            stagingRoot: directory,
            expectedSourceIdentity,
            signal: flightSignal,
          };
          const location = allowLiveOwner
            ? await runSqliteReadOnlyWorkerOnce(pathname, request)
            : await worker.run(pathname, request);
          if (typeof location !== "string") {
            throw new Error("SQLite snapshot preparation returned an invalid location");
          }
          flightSignal.throwIfAborted();
          return adoptPreparedLocation(location, directory, true);
        },
      );
    },
    signal,
  );
}

async function useAwaitedSnapshotWorker<T>(
  signal: AbortSignal,
  recordCleanupFailure: ((error: unknown) => void) | undefined,
  inspect: (
    worker: ReturnType<typeof createScopedSqliteReadOnlyWorker>,
    directory: string,
  ) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const launch = captureSqliteReadOnlyWorkerLaunch();
  let worker = createScopedSqliteReadOnlyWorker({ ...launch, retainOnOperationError: true });
  let directory: string | undefined;
  let retirement: RetainedOperation<void> | undefined;
  const retire = (): RetainedOperation<void> => {
    if (retirement && retirement.read().status !== "rejected") {
      return retirement;
    }
    const completion = createRetainedOperation<void>(() => {});
    retirement = completion.operation;
    void (async () => {
      if (directory) {
        const recover = worker.isRetired();
        if (recover) {
          await worker.close();
          worker = createScopedSqliteReadOnlyWorker(launch);
        }
        await worker.run(directory, { mode: recover ? "staging-reconcile" : "staging-retire" });
      }
      await worker.close();
      await worker.closed;
      if (directory) {
        await fs.promises.rm(directory, {
          recursive: true,
          force: true,
          maxRetries: 3,
          retryDelay: 20,
        });
      }
    })().then(completion.resolve, completion.reject);
    return retirement;
  };
  try {
    const allocated = await worker.run(resolvePrivateSqliteSnapshotStagingRoot(), {
      mode: "staging-create",
      signal,
    });
    if (typeof allocated !== "string") {
      throw new Error("SQLite snapshot allocation returned an invalid directory");
    }
    directory = allocated;
    registerRetainedSnapshotTempDirectory(directory, retire);
    signal.throwIfAborted();
    const value = await inspect(worker, directory);
    signal.throwIfAborted();
    return value;
  } catch (error) {
    try {
      if (directory) {
        if (!(await removeTempDirectoryAsync(directory))) {
          throw new SqliteSnapshotCleanupError(`SQLite snapshot cleanup failed: ${directory}`);
        }
      } else {
        await worker.close();
        await worker.closed;
      }
    } catch (cleanupError) {
      const failure = new AggregateError(
        [error, cleanupError],
        "SQLite snapshot preparation and cleanup failed",
      );
      recordCleanupFailure?.(failure);
      throw failure;
    }
    throw error;
  }
}

export async function forkSqlitePrivateSnapshot(
  pathname: string,
  family: SqlitePrivateSnapshotFamily,
  signal: AbortSignal,
  assertCurrent: () => void,
): Promise<PreparedSqliteReadOnlyLocation> {
  return useAwaitedSnapshotWorker(signal, undefined, async (worker, directory) => {
    const location = await worker.run(pathname, {
      mode: "private-fork",
      family,
      stagingRoot: directory,
      signal,
    });
    if (typeof location !== "string") {
      throw new Error("SQLite private fork returned an invalid location");
    }
    signal.throwIfAborted();
    assertCurrent();
    return adoptPreparedLocation(location, directory);
  });
}

export function prepareSqliteReadOnlyLocationSync(
  pathname: string,
  expectedSourceIdentity?: DatabaseFileIdentity,
  options: {
    reuse?: true;
  } = {},
): PreparedSqliteReadOnlyLocation {
  const lease = options.reuse
    ? leaseReusableSqliteSnapshot(pathname, expectedSourceIdentity)
    : undefined;
  if (lease) {
    return lease;
  }
  const source = options.reuse ? captureReusableSqliteSource(pathname) : undefined;
  const stagingRoot = createSqliteSnapshotStagingDirectorySync();
  try {
    const prepared = adoptPreparedLocation(
      runSqliteReadOnlyWorkerSync(pathname, stagingRoot, "sync", expectedSourceIdentity),
      stagingRoot,
    );
    return source
      ? publishReusableSqliteSnapshot(pathname, source, prepared, () => prepared.cleanup())
      : prepared;
  } catch (error) {
    if (!removeTempDirectory(stagingRoot)) {
      throw new SqliteSnapshotCleanupError(
        `${coerceErrorMessage(error)}; SQLite snapshot cleanup failed: ${stagingRoot}`,
        { cause: error },
      );
    }
    throw error;
  }
}

async function prepareSqliteSnapshotSource(
  pathname: string,
  onPrepare?: (phase: "start" | "done", bytes: number) => void,
): Promise<PreparedSqliteReadOnlyLocation | undefined> {
  const canonicalPath = fs.realpathSync.native(pathname);
  const journalPath = `${canonicalPath}-journal`;
  let journal: BigIntStats;
  try {
    journal = fs.lstatSync(journalPath, { bigint: true });
  } catch (error) {
    // SAFETY: lstatSync on this canonical string path reports Node errno failures.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  if (!journal.isFile()) {
    throw new Error(`SQLite rollback journal must be a regular file: ${journalPath}`);
  }
  onPrepare?.("start", fs.statSync(canonicalPath).size);
  return await prepareSqliteReadOnlyLocation(canonicalPath);
}

export async function withSqliteSnapshotSource<T>(
  pathname: string,
  operation: (sourcePath: string) => Promise<T>,
  onPrepare?: (phase: "start" | "done", bytes: number) => void,
): Promise<T> {
  let prepared = await prepareSqliteSnapshotSource(pathname, onPrepare);
  try {
    if (prepared) {
      onPrepare?.("done", fs.statSync(prepared.location).size);
    }
    return await operation(prepared ? prepared.location : pathname);
  } catch (error) {
    if (prepared) {
      throw error;
    }
    prepared = await prepareSqliteSnapshotSource(pathname, onPrepare);
    if (!prepared) {
      throw error;
    }
    onPrepare?.("done", fs.statSync(prepared.location).size);
    return await operation(prepared.location);
  } finally {
    await prepared?.cleanupAsync();
  }
}

export function readSqliteSourceContentVersionSync(pathname: string): string | undefined {
  return runSqliteReadOnlyWorkerSync(pathname, undefined, "content-version") || undefined;
}
