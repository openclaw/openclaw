import { cloneEnvWithPlatformSemantics } from "../config/config-env-vars.js";
import { captureSessionActorStorageOwner } from "../config/sessions/session-actor-storage-binding.js";
import { resolveStateDir } from "../config/state-dir.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import type { OpenClawAgentDatabaseOptions } from "../state/openclaw-agent-db-contract.js";
import { withOpenClawAgentDatabaseWrite } from "../state/openclaw-agent-db-write.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.js";
import type { AgentDatabaseRequestExecutionSource } from "../state/openclaw-agent-execution-admission-contract.js";
import type { AgentDatabaseOperations } from "../state/openclaw-agent-execution-contract.js";
import { toAgentExecutionConstraints } from "../state/openclaw-agent-execution-scope.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "../state/openclaw-agent-execution.js";
import { runOpenClawAgentWorkerWrite } from "../state/openclaw-agent-write-admission.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "../state/openclaw-state-db-contract.js";
import { racePromiseWithAbortSignal } from "./abort-signal.js";
import {
  retireLegacySessionCostUsageCacheInDatabase,
  type SessionCostUsageRollupSnapshot,
} from "./session-cost-usage-cache.kernel.js";
import { isSessionActorUsageRefreshRunning } from "./session-cost-usage-memory.js";
import { runSqliteImmediateTransactionSync } from "./sqlite-transaction.js";
import {
  readDatabasePathIdentity,
  resolveDatabasePathKeyAsync,
  type DatabasePathIdentity,
} from "./sqlite-worker-identity.js";
import { createSqliteWorkerOperationAdmission } from "./sqlite-worker-operation-admission.js";

const activeRefreshes = new Map<string, Deferred>();
const claimedDatabases = new Set<string>();

function captureCacheDatabaseOptions(inputOptions: OpenClawAgentDatabaseOptions) {
  const options = {
    ...inputOptions,
    env: cloneEnvWithPlatformSemantics(inputOptions.env ?? process.env),
  };
  options.env.OPENCLAW_STATE_DIR = resolveStateDir(options.env);
  return { ...options, path: resolveOpenClawAgentSqlitePath(options) };
}

type CacheWriteAuthority = () => void;
type CacheWriteKey = Extract<keyof AgentDatabaseOperations, `usageCache.${string}`>;

function createCacheWriteSource(
  authority?: CacheWriteAuthority,
  signal?: AbortSignal,
): AgentDatabaseRequestExecutionSource {
  return {
    assertCurrent() {
      signal?.throwIfAborted();
      authority?.();
    },
    createAdmission(binding) {
      return () => ({
        nativeLocations: binding.nativeLocations,
        admission: createSqliteWorkerOperationAdmission((request, grant) => {
          binding.authorize(request);
          if (!grant()) {
            throw new Error("Usage cache write authority expired");
          }
        }, binding.attachment),
      });
    },
  };
}

function createCacheWriter(
  options: ReturnType<typeof captureCacheDatabaseOptions>,
  observed: DatabasePathIdentity,
) {
  const constraints = observed.key.startsWith("file:") ? toAgentExecutionConstraints(observed) : {};
  let execution = observed.key.startsWith("path:")
    ? captureOpenClawAgentDatabaseExecutionAsync(options, constraints, "inherit")
    : undefined;
  let prepared = false;
  return {
    async prepareExisting(authority: CacheWriteAuthority, signal?: AbortSignal) {
      if (!observed.key.startsWith("file:")) {
        await execution;
        return;
      }
      const source = createCacheWriteSource(authority, signal);
      await runOpenClawAgentWorkerWrite(
        { ...options, admissionScope: { resource: "preparation" } },
        async () => {
          source.assertCurrent();
          const captured = await (execution ??= captureOpenClawAgentDatabaseExecutionAsync(
            options,
            constraints,
            "inherit",
          ));
          if (!prepared) {
            await captured.prepare(source, signal);
            prepared = true;
          }
        },
        undefined,
        signal,
        "background",
      );
    },
    async write<Key extends CacheWriteKey>(
      type: Key,
      input: AgentDatabaseOperations[Key]["input"],
      authority?: CacheWriteAuthority,
      signal?: AbortSignal,
    ): Promise<AgentDatabaseOperations[Key]["output"]> {
      const source = createCacheWriteSource(authority, signal);
      return runOpenClawAgentWorkerWrite(
        type === "usageCache.writeRollup" || type === "usageCache.writeQuarters"
          ? { ...options, admissionScope: { resource: "usage-cache" } }
          : options,
        async () => {
          source.assertCurrent();
          const captured = await (execution ??= captureOpenClawAgentDatabaseExecutionAsync(
            options,
            constraints,
            "inherit",
          ));
          if (!prepared) {
            await captured.prepare(source, signal);
            prepared = true;
          }
          source.assertCurrent();
          const result = await captured.runExisting(source, async (worker) => {
            return { value: await worker.execute({ type, input }, { signal }) };
          });
          if (!result) {
            throw new Error("Usage cache database disappeared before write");
          }
          return result.value;
        },
        undefined,
        signal,
        "background",
      );
    },
    async close() {
      const captured = await execution?.catch(() => undefined);
      await captured?.release();
    },
  };
}

export async function retireLegacySessionCostUsageCache(params: {
  agentId?: string;
  env?: NodeJS.ProcessEnv;
  databasePath?: string;
}): Promise<void> {
  const options = captureCacheDatabaseOptions({
    agentId: normalizeAgentId(params.agentId),
    env: params.env,
    ...(params.databasePath ? { path: params.databasePath } : {}),
  });
  const maintenance = getOpenClawDatabaseMaintenanceScope();
  if (maintenance?.ownsSchemaMaintenance) {
    await withOpenClawAgentDatabaseWrite(options, ({ db, path }) =>
      runSqliteImmediateTransactionSync(
        db,
        () => {
          maintenance.assertAdmission();
          retireLegacySessionCostUsageCacheInDatabase(db);
        },
        {
          busyTimeoutMs: OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
          databaseLabel: path,
          operationLabel: "session-cost-usage.legacy.retire",
          withCommit: (commit) => {
            maintenance.assertAdmission();
            commit();
          },
        },
      ),
    );
    return;
  }
  const writer = createCacheWriter(options, await readDatabasePathIdentity(options.path));
  try {
    await writer.write("usageCache.retireLegacy", undefined);
  } finally {
    await writer.close();
  }
}

export async function isSessionCostUsageRefreshRunning(
  agentId?: string,
  databasePath?: string,
): Promise<boolean> {
  const signal = getAsyncWorkSignal();
  const memory = captureSessionActorStorageOwner(
    { agentId, storePath: databasePath },
    { assertCurrent: () => signal?.throwIfAborted(), authorize() {} },
  );
  if (memory) {
    return isSessionActorUsageRefreshRunning(memory);
  }
  const options = captureCacheDatabaseOptions({
    agentId: normalizeAgentId(agentId),
    path: databasePath,
  });
  return activeRefreshes.has(await resolveDatabasePathKeyAsync(options.path));
}

export async function prepareSessionCostUsageRefreshLock(
  agentId?: string,
  databasePath?: string,
  owner?: {
    env?: NodeJS.ProcessEnv;
    storePaths?: readonly string[];
    assertCurrent?: CacheWriteAuthority;
  },
) {
  const options = captureCacheDatabaseOptions({
    agentId: normalizeAgentId(agentId),
    path: databasePath,
    env: owner?.env,
  });
  owner?.assertCurrent?.();
  const observed = await readDatabasePathIdentity(options.path);
  owner?.assertCurrent?.();
  const refreshKey = observed.canonicalPath;
  let releasing: Promise<void> | undefined;
  let closed = false;
  let claimedMoved = false;
  let acquired: ReturnType<typeof createCacheWriter> | undefined;
  let completion: Deferred | undefined;
  const assertCurrent = () => {
    if (closed || !acquired) {
      throw new Error("Usage cache refresh owner is closed");
    }
    owner?.assertCurrent?.();
    return acquired;
  };
  const release = (): Promise<void> => {
    closed = true;
    releasing ??= (acquired?.close() ?? Promise.resolve())
      .then(() => {
        acquired = undefined;
      })
      .catch((error: unknown) => {
        releasing = undefined;
        throw error;
      })
      .finally(() => {
        if (completion) {
          activeRefreshes.delete(refreshKey);
          completion.resolve();
          completion = undefined;
        }
      });
    return releasing;
  };
  return {
    get claimedMoved() {
      return claimedMoved;
    },
    async acquire(waitForRefresh = false): Promise<boolean> {
      const signal = getAsyncWorkSignal();
      while (!acquired) {
        if (closed) {
          throw new Error("Usage cache refresh owner is closed");
        }
        owner?.assertCurrent?.();
        const current = activeRefreshes.get(refreshKey);
        if (!current) {
          completion = createDeferredCore();
          activeRefreshes.set(refreshKey, completion);
          const identity = observed.key.startsWith("file:")
            ? observed
            : await readDatabasePathIdentity(options.path);
          if (closed) {
            throw new Error("Usage cache refresh owner is closed");
          }
          owner?.assertCurrent?.();
          if (identity.canonicalPath !== observed.canonicalPath) {
            throw new Error("Usage cache refresh changed its originally observed target");
          }
          acquired = createCacheWriter(options, identity);
          break;
        }
        if (!waitForRefresh) {
          return false;
        }
        await racePromiseWithAbortSignal(current.promise, signal, (aborted) => aborted.reason);
      }
      await assertCurrent().prepareExisting(assertCurrent, signal);
      const claimKey = JSON.stringify([options.path, observed.key]);
      if (observed.key.startsWith("file:") && !claimedDatabases.has(claimKey)) {
        claimedMoved = await assertCurrent().write(
          "usageCache.claimMoved",
          {
            agentId: options.agentId,
            databasePath: options.path,
            otherStorePaths: owner?.storePaths?.filter((entry) => entry !== options.path) ?? [],
          },
          assertCurrent,
          signal,
        );
        claimedDatabases.add(claimKey);
      }
      assertCurrent();
      return true;
    },
    release,
    writeRollup(
      params: AgentDatabaseOperations["usageCache.writeRollup"]["input"],
      signal?: AbortSignal,
    ) {
      return assertCurrent().write("usageCache.writeRollup", params, assertCurrent, signal);
    },
    writeQuarters(
      rows: AgentDatabaseOperations["usageCache.writeQuarters"]["input"],
      signal?: AbortSignal,
    ) {
      return assertCurrent().write("usageCache.writeQuarters", rows, assertCurrent, signal);
    },
    pruneRows(rows: readonly SessionCostUsageRollupSnapshot[], signal?: AbortSignal) {
      return assertCurrent().write("usageCache.prune", rows, assertCurrent, signal);
    },
  };
}
