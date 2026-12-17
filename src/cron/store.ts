import { pruneMapToMaxSize } from "../infra/map-size.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { deferSqlitePostCommitPublication } from "../infra/sqlite-post-commit.js";
import type { SqliteWorkerStore } from "../infra/sqlite-worker-store.js";
import { warnPluginSdkDeprecation } from "../plugins/sdk-deprecation.js";
import type { OpenClawStateDatabase } from "../state/openclaw-state-db-contract.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { runOpenClawStateWorkerOperation } from "../state/openclaw-state-worker-store.js";
import type { CronJobConfigRevisionResult } from "./config-revision.js";
import { runCronRuntimeMutation } from "./service/runtime-mutation.js";
import { invalidateCronJobNames, publishCronJobNames } from "./store/job-name.js";
import { readCronJobNamesInDatabase } from "./store/job-name.kernel.js";
import { restoreCronLoadError } from "./store/load-error.js";
import {
  resolveCronJobsStorePath,
  resolveCronJobsStorePathAsync,
  resolveDefaultCronStorePath,
  prepareMutableCronStoreKey,
  resolveCronStoreKeyInDatabase,
} from "./store/paths.js";
import {
  assertCronStoreCanPersist,
  readCronJobsFingerprint,
  readCronStoreFingerprints,
} from "./store/row-codec.js";
import type { CronJobFamilyIdentity } from "./store/row-codec.js";
import { prepareCronRunReceiptWriteSchema } from "./store/run-receipt-write-admission.js";
import { CronJobsStoreChangedError, restoreCronSaveError } from "./store/save-error.js";
import type {
  CronStoreSaveWorkerOperations,
  CronStoreWriteResult,
} from "./store/save-worker.types.js";
import {
  isCronRuntimeOnlySave,
  loadCronStoreForChanges,
  prepareCronStoreChanges,
  saveCronStoreChangesInDatabase,
  saveCronStoreInDatabase,
} from "./store/save.kernel.js";
import type { CronStoreChangesOptions, CronStoreSaveOptions } from "./store/save.types.js";
import type {
  CronAdmittedStoreTransactionHooks,
  CronStoreTransactionHooks,
} from "./store/transaction-hooks.types.js";
import type { LoadedCronStore } from "./store/types.js";
import type { CronStoreFile } from "./types.js";
export {
  resolveCronJobsStorePath,
  resolveCronJobsStorePathAsync,
  resolveCronJobsStorePathFromConfig,
  resolveCronJobsStorePathFromConfigAsync,
} from "./store/paths.js";
export { loadCronJobsStoreWithConfigJobsReadOnly } from "./store/read-only.js";
export { CronJobsStoreChangedError } from "./store/save-error.js";
export type { LoadedCronStore } from "./store/types.js";
export type { CronQuarantinedJob, QuarantinedCronConfigJob } from "./types-shared.js";
export { loadCronQuarantinedJobs, saveCronQuarantinedJobs } from "./store/quarantine.js";

const MAX_TRACKED_CRON_STORE_REVISIONS = 64;
const STALE_CRON_STORE_REVISION = -1;
const cronStoreRevisions = new Map<string, number>();
const cronMutationListeners = new Map<string, Set<() => void>>();
let nextCronStoreRevision = 0;

export function getCronJobsStoreRevision(storePath: string): number {
  return cronStoreRevisions.get(storePath) ?? nextCronStoreRevision;
}

export function noteCronJobsStoreCommit(storeKey?: string): void {
  invalidateCronJobNames(storeKey);
  if (storeKey === undefined) {
    cronStoreRevisions.clear();
    nextCronStoreRevision += 1;
    return;
  }
  cronStoreRevisions.delete(storeKey);
  cronStoreRevisions.set(storeKey, ++nextCronStoreRevision);
  pruneMapToMaxSize(cronStoreRevisions, MAX_TRACKED_CRON_STORE_REVISIONS);
}

export function subscribeCronJobsStoreMutations(
  storePath: string,
  listener: () => void,
): () => void {
  const storeKey = storePath;
  const listeners = cronMutationListeners.get(storeKey) ?? new Set<() => void>();
  cronMutationListeners.set(storeKey, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      cronMutationListeners.delete(storeKey);
    }
  };
}

export function publishCronJobsStoreMutation(storePath: string, db?: EngineConnection): void {
  const storeKey = storePath;
  const publish = () => {
    noteCronJobsStoreCommit(storeKey);
    for (const listener of cronMutationListeners.get(storeKey) ?? []) {
      listener();
    }
  };
  if (!db || !deferSqlitePostCommitPublication(db, publish)) {
    publish();
  }
}

export async function loadCronJobsStoreWithConfigJobs(
  storePath?: string,
): Promise<LoadedCronStore> {
  const context = captureOpenClawStateWorkerContext();
  const selectedPath = storePath?.trim();
  const storeKey = selectedPath
    ? await prepareMutableCronStoreKey(selectedPath, context)
    : undefined;
  return loadCronJobsStoreWithConfigJobsByKey(storeKey);
}

export async function loadCronJobsStoreWithConfigJobsByKey(
  storeKey: string | undefined,
  opts?: { includeConfigRevisions?: boolean },
): Promise<LoadedCronStore & { configRevisions: Map<string, CronJobConfigRevisionResult> }> {
  const context = captureOpenClawStateWorkerContext();
  const input =
    storeKey === undefined
      ? { defaultStorePath: resolveDefaultCronStorePath(process.env) }
      : { storeKey };
  let received = false;
  try {
    return await runOpenClawStateWorkerOperation(context, async (scope) => {
      const result = await scope.execute({
        type: "cron.loadMutable",
        input: { ...input, ...opts },
      });
      received = true;
      for (let index = 0; index < result.repairCommits; index += 1) {
        noteCronJobsStoreCommit(result.storeKey);
      }
      if (!result.ok) {
        if (result.repairCommits === 0) {
          noteCronJobsStoreCommit(result.storeKey);
        }
        throw restoreCronLoadError(result.error);
      }
      return result.loaded;
    });
  } catch (error) {
    if (!received) {
      noteCronJobsStoreCommit(storeKey);
    }
    throw error;
  }
}

export function assertCronJobsStoreUnchanged(
  db: EngineConnection,
  storePath: string,
  expectedJobsFingerprint: string,
): undefined {
  const storeKey = resolveCronStoreKeyInDatabase(db, storePath);
  if (readCronJobsFingerprint(db, storeKey) !== expectedJobsFingerprint) {
    throw new CronJobsStoreChangedError(storePath);
  }
}

export async function removeStaleCronJobFamilyRowsByKey(
  storeKey: string,
  family: CronJobFamilyIdentity,
  opts?: { commitGuard?: () => void },
): Promise<number> {
  const context = captureOpenClawStateWorkerContext();
  let removed = 0;
  await runCronRuntimeMutation({
    context,
    type: "cron.removeStaleFamily",
    input: { storeKey, family: { ...family } },
    assertCurrent: () => opts?.commitGuard?.(),
    snapshot: {},
    publish: (outcome) => {
      removed = outcome.removed;
      if (removed > 0) {
        invalidateCronJobNames();
      }
    },
    onSettled(outcome) {
      if (outcome === "unknown") {
        invalidateCronJobNames();
      }
    },
  });
  return removed;
}

export async function loadCronJobsStore(storePath?: string): Promise<CronStoreFile> {
  return (await loadCronJobsStoreWithConfigJobs(storePath)).store;
}

type SaveCronStoreOptions = {
  stateOnly?: boolean;
};

type SaveCronJobsStoreOptions = CronStoreSaveOptions & {
  transactionHooks?: CronStoreTransactionHooks;
};

type CronStoreCommit<Value> = {
  value: Value;
  revision: number;
  jobsFingerprint?: string;
  runtimeFingerprint?: string;
};

function publishCronStoreSaveRevision(storeKey: string, observedRevision: number): number {
  const unchanged = getCronJobsStoreRevision(storeKey) === observedRevision;
  noteCronJobsStoreCommit(storeKey);
  return unchanged ? nextCronStoreRevision : STALE_CRON_STORE_REVISION;
}

function commitCronStoreNative<Value>(
  storeKey: string,
  operation: (
    database: OpenClawStateDatabase,
    admittedHooks: CronAdmittedStoreTransactionHooks | undefined,
  ) => Value,
  hooks: CronStoreTransactionHooks | undefined,
  operationLabel?: string,
): CronStoreCommit<Value> {
  const context = captureOpenClawStateWorkerContext();
  const observedRevision = getCronJobsStoreRevision(storeKey);
  let committed = false;
  try {
    const result = runOpenClawStateWriteTransaction(
      (database) => {
        const admittedHooks = hooks
          ? { hooks, receiptSchema: prepareCronRunReceiptWriteSchema(database.db) }
          : undefined;
        const value = operation(database, admittedHooks);
        deferSqlitePostCommitPublication(database.db, () => {
          committed = true;
        });
        return {
          value,
          names: readCronJobNamesInDatabase(database.db, undefined, storeKey),
          ...readCronStoreFingerprints(database.db, storeKey),
        };
      },
      {},
      operationLabel ? { operationLabel } : undefined,
    );
    const revision = publishCronStoreSaveRevision(storeKey, observedRevision);
    if (committed && revision !== STALE_CRON_STORE_REVISION) {
      publishCronJobNames(storeKey, context, result.names);
    }
    hooks?.afterCommit?.();
    return { ...result, revision };
  } catch (error) {
    if (committed) {
      noteCronJobsStoreCommit(storeKey);
    }
    throw error;
  }
}

async function saveCronStoreWithWorker<Value>(
  storeKey: string,
  operation: (
    scope: Pick<SqliteWorkerStore<CronStoreSaveWorkerOperations>, "execute">,
  ) => Promise<CronStoreWriteResult<Value>>,
): Promise<CronStoreCommit<Value>> {
  const context = captureOpenClawStateWorkerContext();
  const observedRevision = getCronJobsStoreRevision(storeKey);
  let received = false;
  try {
    return await runOpenClawStateWorkerOperation(context, async (scope) => {
      const result = await operation(scope);
      received = true;
      const revision =
        result.committed || !result.ok
          ? publishCronStoreSaveRevision(storeKey, observedRevision)
          : observedRevision;
      if (!result.ok) {
        throw restoreCronSaveError(result.error);
      }
      if (revision !== STALE_CRON_STORE_REVISION) {
        publishCronJobNames(storeKey, context, result.names);
      }
      return {
        value: result.value,
        revision,
        jobsFingerprint: result.jobsFingerprint,
        runtimeFingerprint: result.runtimeFingerprint,
      };
    });
  } catch (error) {
    if (!received) {
      noteCronJobsStoreCommit(storeKey);
    }
    throw error;
  }
}

function saveCronJobsStoreChangesNative(
  storePath: string,
  previous: CronStoreFile,
  next: CronStoreFile,
  opts: CronStoreChangesOptions & { transactionHooks?: CronStoreTransactionHooks },
): CronStoreFile {
  assertCronStoreCanPersist(next);
  const storeKey = storePath;
  const prepared = prepareCronStoreChanges(previous, next);
  if (prepared.changedIds.size === 0) {
    return previous;
  }
  const { transactionHooks, ...options } = opts ?? {};
  return commitCronStoreNative(
    storeKey,
    ({ db }, admittedHooks) =>
      saveCronStoreChangesInDatabase(
        db,
        storeKey,
        storeKey,
        prepared,
        loadCronStoreForChanges(db, storeKey),
        options,
        admittedHooks,
      ),
    transactionHooks,
    "cron.config-mutation",
  ).value;
}

function snapshotCronSaveForDispatch<
  TPayload,
  TOpts extends { transactionHooks?: CronStoreTransactionHooks },
>(payload: TPayload, opts?: TOpts) {
  const { transactionHooks, ...options } = (opts ?? {}) as TOpts; // SAFETY: fallback empty object has all optional fields undefined
  // Native hooks can edit the caller's jobs; only worker-bound saves need a snapshot.
  const snapshot = transactionHooks ? { payload, options } : structuredClone({ payload, options });
  return { transactionHooks, ...snapshot };
}

/** Commits maintenance changes against authoritative SQLite state. */
export async function saveCronJobsStoreChanges(
  storePath: string,
  previous: CronStoreFile,
  next: CronStoreFile,
  opts?: CronStoreChangesOptions & { transactionHooks?: CronStoreTransactionHooks },
): Promise<CronStoreFile> {
  assertCronStoreCanPersist(next);
  const context = captureOpenClawStateWorkerContext();
  const { transactionHooks, payload, options } = snapshotCronSaveForDispatch(
    { previous, next },
    opts,
  );
  const prepared = prepareCronStoreChanges(payload.previous, payload.next);
  if (prepared.changedIds.size === 0) {
    return previous;
  }
  const storeKey = await prepareMutableCronStoreKey(storePath, context);
  if (transactionHooks) {
    return saveCronJobsStoreChangesNative(storeKey, payload.previous, payload.next, {
      ...options,
      transactionHooks,
    });
  }
  const committed = await saveCronStoreWithWorker(storeKey, (scope) =>
    scope.execute({
      type: "cron.saveChanges",
      input: { storeKey, changes: prepared, options },
    }),
  );
  return committed.value;
}

function saveCronJobsStoreWithRevisionNative(
  storePath: string,
  store: CronStoreFile,
  opts: SaveCronJobsStoreOptions | undefined,
): CronStoreCommit<undefined> {
  const storeKey = storePath;
  if (!isCronRuntimeOnlySave(opts)) {
    assertCronStoreCanPersist(store);
  }
  const { transactionHooks, ...options } = opts ?? {};
  return commitCronStoreNative(
    storeKey,
    (database, admittedHooks) => {
      saveCronStoreInDatabase(database, storeKey, store, options, admittedHooks);
      return undefined;
    },
    transactionHooks,
    undefined,
  );
}

async function saveCronJobsStoreWithRevisionDispatch(
  storePathOrKey: string,
  prepareKey: boolean,
  store: CronStoreFile,
  opts?: SaveCronJobsStoreOptions,
): Promise<CronStoreCommit<undefined>> {
  if (!isCronRuntimeOnlySave(opts)) {
    assertCronStoreCanPersist(store);
  }
  const context = prepareKey ? captureOpenClawStateWorkerContext() : undefined;
  const { transactionHooks, payload, options } = snapshotCronSaveForDispatch(store, opts);
  const storeKey = prepareKey
    ? await prepareMutableCronStoreKey(storePathOrKey, context!)
    : storePathOrKey;
  if (transactionHooks) {
    return saveCronJobsStoreWithRevisionNative(storeKey, payload, {
      ...options,
      transactionHooks,
    });
  }
  return await saveCronStoreWithWorker(storeKey, (scope) =>
    scope.execute({ type: "cron.save", input: { storeKey, store: payload, options } }),
  );
}

/** Persist cron data and return only this operation's publication revision. */
async function saveCronJobsStoreWithRevision(
  storePath: string,
  store: CronStoreFile,
  opts?: SaveCronJobsStoreOptions,
): Promise<CronStoreCommit<undefined>> {
  return saveCronJobsStoreWithRevisionDispatch(storePath, true, store, opts);
}

export async function saveCronJobsStoreWithRevisionByKey(
  storeKey: string,
  store: CronStoreFile,
  opts?: SaveCronJobsStoreOptions,
): Promise<CronStoreCommit<undefined>> {
  return saveCronJobsStoreWithRevisionDispatch(storeKey, false, store, opts);
}

export async function saveCronJobsStore(
  storePath: string,
  store: CronStoreFile,
  opts?: SaveCronJobsStoreOptions,
): Promise<void> {
  await saveCronJobsStoreWithRevision(storePath, store, opts);
}

/** @deprecated Await resolveCronStorePathAsync. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
export function resolveCronStorePath(storePath?: string) {
  warnPluginSdkDeprecation({
    family: "cron-store-path",
    method: "resolveCronStorePath",
    replacement: "resolveCronStorePathAsync",
  });
  return resolveCronJobsStorePath(storePath);
}

export async function resolveCronStorePathAsync(storePath?: string): Promise<string> {
  return resolveCronJobsStorePathAsync(storePath);
}

export async function loadCronStore(storePath: string): Promise<CronStoreFile> {
  return await loadCronJobsStore(storePath);
}

export async function saveCronStore(
  storePath: string,
  store: CronStoreFile,
  opts?: SaveCronStoreOptions,
) {
  await saveCronJobsStore(storePath, store, opts);
}
