import fs from "node:fs/promises";
import path from "node:path";
import {
  collectErrorGraphCandidates,
  toErrorObject,
} from "@openclaw/normalization-core/error-coercion";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { WorkerTaskError } from "@openclaw/worker-runtime";
import { resolveAgentDir } from "../agents/agent-scope-config.js";
import { cloneEnvWithPlatformSemantics } from "../config/config-env-vars.js";
import {
  resolveSessionArchiveReadPathPrefix,
  sessionArchiveCachePrefix,
  SESSION_ARCHIVE_ZSTD_SUFFIX,
} from "../config/sessions/archive-compression.js";
import { isUsageCountedSessionTranscriptFileName } from "../config/sessions/artifacts.js";
import { parseSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import { resolveSessionArtifactDirectory } from "../config/sessions/paths.js";
import {
  resolveSqliteReadScope,
  toDatabaseOptions,
} from "../config/sessions/session-accessor.sqlite-scope.js";
import {
  captureSessionActorStorageOwner,
  type SessionActorStorageBinding,
} from "../config/sessions/session-actor-storage-binding.js";
import { listDurableSqliteTargetPathsForSessionStorePath } from "../config/sessions/session-sqlite-target.js";
import { resolveSessionStorePathForScope } from "../config/sessions/session-store-path.js";
import { resolveStateDir } from "../config/state-dir.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { MAX_PLUGIN_STORE_KEY_BYTES } from "../plugin-state/plugin-store-validation.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import type { OpenClawAgentDatabaseOptions } from "../state/openclaw-agent-db-contract.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.js";
import {
  hydrateOpenClawStateWorkerError,
  retainOpenClawStateWorkerErrorPayload,
} from "../state/openclaw-state-worker-error.js";
import { getDatabaseEngineInput } from "./database-engine/context.js";
import { ignoreMissingPath } from "./errno.js";
import { boundedJsonUtf16Length } from "./json-utf8-bytes.js";
import { prepareSessionCostUsageRefreshLock } from "./session-cost-usage-cache.sqlite.js";
import { isUsageCostMemoryFailure } from "./session-cost-usage-expressions.js";
import { runSessionActorUsage } from "./session-cost-usage-memory.js";
import {
  createUsageCostResolver,
  prepareUsageCostPricing,
} from "./session-cost-usage-pricing-context.js";
import type { UsageCostResolver } from "./session-cost-usage-pricing.js";
import { openUsageCostRefreshFailures } from "./session-cost-usage-refresh-health.js";
import { withSessionCostUsageWorkerDatabases } from "./session-cost-usage-worker-scope.js";
import {
  UsageCostWorkerReplyError,
  type UsageCostWorkerHostEffects,
  type UsageCostWorkerHostRequest,
  type UsageCostWorkerInput,
  type UsageCostWorkerLocation,
  type UsageCostWorkerOperation,
  type UsageCostWorkerResult,
} from "./session-cost-usage-worker.types.js";
import type { UsageDailyBucket } from "./session-cost-usage.types.js";
import { withSqliteWorkerCleanupFailure } from "./sqlite-worker-broker-reply.js";
import { readDatabasePathIdentity } from "./sqlite-worker-identity.js";

const getUsageCostWorkerTimeoutMs = () => resolveTimeoutMs("infra.usage-cost-worker", 5 * 60_000);
const logger = createSubsystemLogger("usage-cost-cache");

export type PreparedUsageCostWorker = {
  reportSignal?: AbortSignal;
  location: UsageCostWorkerLocation;
  config?: OpenClawConfig;
  agentDir: string;
  databases: Array<OpenClawAgentDatabaseOptions & { agentId: string; path: string }>;
  stores: UsageCostWorkerInput["stores"];
  archiveStorePaths: string[];
  sessionActor?: SessionActorStorageBinding;
  memory?: NonNullable<ReturnType<typeof captureSessionActorStorageOwner>>;
};

export function resolveUsageCostSignal(report?: AbortSignal): AbortSignal | undefined {
  const owner = getAsyncWorkSignal();
  return report && owner ? AbortSignal.any([owner, report]) : (report ?? owner);
}

export function prepareUsageCostWorker(params: {
  reportSignal?: AbortSignal;
  agentId: string;
  config?: OpenClawConfig;
  agentDir?: string;
  databasePath?: string;
  storePath?: string;
  sessionsDir?: string;
  sessionFiles?: readonly string[];
  env?: NodeJS.ProcessEnv;
  sessionActor?: SessionActorStorageBinding;
}): PreparedUsageCostWorker {
  const signal = resolveUsageCostSignal(params.reportSignal);
  const reportSignal = params.reportSignal ? signal : undefined;
  const authority = { assertCurrent: () => signal?.throwIfAborted(), authorize() {} };
  let memory: ReturnType<typeof captureSessionActorStorageOwner>;
  for (const scope of [
    { ...params, storePath: params.storePath ?? params.databasePath },
    ...(params.sessionFiles ?? []).flatMap((file) => {
      const marker = parseSqliteSessionFileMarker(file);
      return marker ? [{ ...marker, env: params.env }] : [];
    }),
  ]) {
    memory = captureSessionActorStorageOwner(scope, authority);
    if (memory) {
      break;
    }
  }
  if (memory) {
    const env = cloneEnvWithPlatformSemantics(params.env ?? process.env);
    env.OPENCLAW_STATE_DIR = resolveStateDir(env);
    return {
      location: {
        agentId: memory.agentId,
        databasePath: memory.path,
        storePath: memory.path,
        env: { ...env },
      },
      config: params.config,
      agentDir: params.agentDir ?? resolveAgentDir(params.config ?? {}, memory.agentId),
      databases: [],
      stores: [],
      archiveStorePaths: [],
      sessionActor: memory.binding,
      memory,
      reportSignal,
    };
  }
  const agentId = normalizeAgentId(params.agentId);
  const env = cloneEnvWithPlatformSemantics(params.env ?? process.env);
  env.OPENCLAW_STATE_DIR = resolveStateDir(env);
  const storePath = resolveSessionStorePathForScope(
    {
      agentId,
      env,
      storePath:
        params.storePath ??
        (params.sessionsDir ? path.join(params.sessionsDir, "sessions.json") : undefined),
    },
    params.config,
  );
  const databasePath = resolveOpenClawAgentSqlitePath({ agentId, env, path: params.databasePath });
  const databases = new Map<
    string,
    OpenClawAgentDatabaseOptions & { agentId: string; path: string }
  >();
  const add = (options: OpenClawAgentDatabaseOptions & { agentId: string }) => {
    const prepared = { ...options, env, path: resolveOpenClawAgentSqlitePath(options) };
    databases.set(JSON.stringify([prepared.agentId, prepared.path]), prepared);
  };
  add({ agentId, path: databasePath, env });
  const archiveStorePaths = listDurableSqliteTargetPathsForSessionStorePath(storePath);
  const targets = [
    { agentId, storePath },
    ...archiveStorePaths.map((targetPath) => ({
      agentId,
      storePath: targetPath,
    })),
  ];
  for (const file of params.sessionFiles ?? []) {
    const marker = parseSqliteSessionFileMarker(file);
    if (marker) {
      targets.push(marker);
    }
  }
  const seen = new Set<string>();
  const stores = new Map<string, UsageCostWorkerInput["stores"][number]>();
  for (const target of targets) {
    const key = JSON.stringify([target.agentId, target.storePath]);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const options = toDatabaseOptions(resolveSqliteReadScope({ ...target, env }));
    const database = { agentId: options.agentId, path: resolveOpenClawAgentSqlitePath(options) };
    add(options);
    stores.set(key, { agentId: target.agentId, storePath: target.storePath, database });
    stores.set(JSON.stringify([target.agentId, database.path]), {
      agentId: target.agentId,
      storePath: database.path,
      database,
    });
  }
  return {
    location: {
      agentId,
      databasePath,
      storePath,
      env: { ...env, OPENCLAW_STATE_DIR: env.OPENCLAW_STATE_DIR },
    },
    config: params.config,
    agentDir: params.agentDir ?? resolveAgentDir(params.config ?? {}, agentId),
    databases: [...databases.values()],
    stores: [...stores.values()],
    archiveStorePaths,
    reportSignal,
  };
}

export function resolveUsageCostWorkerDayBucket(dayBucket?: UsageDailyBucket): UsageDailyBucket {
  return dayBucket
    ? { ...dayBucket }
    : { mode: "time-zone", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}

function restoreWorkerFailure(error: unknown, hostErrors: Set<Error>): unknown {
  let result = error;
  for (const current of collectErrorGraphCandidates(error, (entry) =>
    entry instanceof Error
      ? [entry.cause, ...(entry instanceof AggregateError ? entry.errors : [])]
      : [],
  )) {
    if (current instanceof UsageCostWorkerReplyError) {
      const failure = current.failure;
      const remote = new Error(failure.message);
      if (failure.error) {
        retainOpenClawStateWorkerErrorPayload(remote, failure.error);
      }
      const restored = hydrateOpenClawStateWorkerError(remote, { includeOrdinary: true });
      result =
        current === error
          ? restored
          : withSqliteWorkerCleanupFailure(
              toErrorObject(restored, "Usage cost worker failed"),
              result,
            );
    }
  }
  const restoredErrors = new Set(
    collectErrorGraphCandidates(result, (entry) =>
      entry instanceof Error
        ? [entry.cause, ...(entry instanceof AggregateError ? entry.errors : [])]
        : [],
    ),
  );
  for (const failure of hostErrors) {
    if (!restoredErrors.has(failure)) {
      result = withSqliteWorkerCleanupFailure(failure, result);
    }
  }
  return result;
}

type UsageCostWorkerRequest =
  | Exclude<UsageCostWorkerOperation, { kind: "refresh" }>
  | Omit<Extract<UsageCostWorkerOperation, { kind: "refresh" }>, "pricingFingerprint">;

export async function runUsageCostWorker(
  prepared: PreparedUsageCostWorker,
  operation: UsageCostWorkerRequest,
  waitForRefresh = false,
): Promise<UsageCostWorkerResult | { kind: "busy" }> {
  if (prepared.memory) {
    const pricing =
      operation.kind === "refresh"
        ? await prepareUsageCostPricing(prepared.config, prepared.agentDir)
        : undefined;
    const request: UsageCostWorkerOperation =
      operation.kind === "refresh"
        ? { ...operation, pricingFingerprint: pricing!.fingerprint() }
        : operation;
    let resolver: Promise<UsageCostResolver> | undefined;
    return runSessionActorUsage(
      prepared.memory,
      request,
      () => (resolver ??= createUsageCostResolver(prepared, pricing)),
      waitForRefresh,
    );
  }
  return runPreparedUsageCostWorker(prepared, operation, waitForRefresh);
}

async function runPreparedUsageCostWorker(
  prepared: PreparedUsageCostWorker,
  operation: UsageCostWorkerRequest,
  waitForRefresh: boolean,
): Promise<UsageCostWorkerResult | { kind: "busy" }> {
  const { location, archiveStorePaths, stores } = prepared;
  const capturedOperation = structuredClone(operation);
  const signal = prepared.reportSignal ?? getAsyncWorkSignal();
  return withSessionCostUsageWorkerDatabases(prepared.databases, async (scope) => {
    const assertCurrent = () => {
      scope.assertCurrent();
      signal?.throwIfAborted();
    };
    if (
      capturedOperation.kind === "refresh" &&
      !capturedOperation.sessionFiles &&
      !capturedOperation.rebuildRows?.length &&
      !getDatabaseEngineInput("agent")
    ) {
      let allDatabasesAbsent = true;
      for (const database of prepared.databases) {
        const identity = await readDatabasePathIdentity(database.path);
        assertCurrent();
        if (!identity.key.startsWith("path:")) {
          allDatabasesAbsent = false;
          break;
        }
      }
      if (allDatabasesAbsent) {
        const entries = await fs
          .readdir(
            capturedOperation.sessionsDir ?? resolveSessionArtifactDirectory(location.storePath),
            {
              withFileTypes: true,
            },
          )
          .catch(ignoreMissingPath);
        assertCurrent();
        if (
          !entries?.some(
            (entry) => entry.isFile() && isUsageCountedSessionTranscriptFileName(entry.name),
          )
        ) {
          return { kind: "refresh", changed: false };
        }
      }
    }
    const lock =
      capturedOperation.kind === "refresh"
        ? await prepareSessionCostUsageRefreshLock(location.agentId, location.databasePath, {
            env: location.env,
            storePaths: stores.map((store) => store.database.path),
            assertCurrent,
          })
        : undefined;
    if (lock) {
      scope.retainCleanup(lock.release);
    }
    const requireLock = (action: string) => {
      if (!lock) {
        throw new Error(`Usage report cannot ${action}`);
      }
      return lock;
    };
    if (lock) {
      if (!(await lock.acquire(waitForRefresh))) {
        return { kind: "busy" };
      }
    }
    assertCurrent();
    let workerOperation: UsageCostWorkerOperation;
    let resolveCost: UsageCostResolver | undefined;
    if (capturedOperation.kind === "refresh") {
      const pricing = await prepareUsageCostPricing(prepared.config, prepared.agentDir);
      workerOperation = { ...capturedOperation, pricingFingerprint: pricing.fingerprint() };
      resolveCost = await createUsageCostResolver(prepared, pricing);
    } else {
      workerOperation = capturedOperation;
    }
    const inputBytes =
      2 *
      boundedJsonUtf16Length(
        { location, operation: workerOperation, archiveStorePaths, stores },
        4 * 1024 * 1024,
      );
    if (inputBytes > 8 * 1024 * 1024) {
      throw new WorkerTaskError(
        "Usage request is too large. Try narrowing the request.",
        "unavailable",
      );
    }
    const failures = openUsageCostRefreshFailures(location.env);
    const failureKey = (sessionFile: string) => {
      const key = JSON.stringify([location.databasePath, sessionFile]);
      return Buffer.byteLength(key) <= MAX_PLUGIN_STORE_KEY_BYTES ? key : sha256Hex(key);
    };
    const failureReason =
      "Usage refresh failed; cached totals may be incomplete. Check Gateway logs.";
    const failureEntries = lock
      ? await failures.entries().catch((error: unknown) => {
          logger.warn("Could not read usage refresh failure history", { error });
          return [];
        })
      : [];
    const failedKeys = new Set(failureEntries.map((entry) => entry.key));
    const matchingFailureKeys = (sessionFile: string) => {
      const current = failureKey(sessionFile);
      const keys = failedKeys.has(current) ? [current] : [];
      if (failedKeys.size && sessionFile.endsWith(SESSION_ARCHIVE_ZSTD_SUFFIX)) {
        const prefix = path.basename(resolveSessionArchiveReadPathPrefix(sessionFile, "."));
        const database = `[${JSON.stringify(location.databasePath)},`;
        for (const { key, value } of failureEntries) {
          if (
            key === current ||
            !key.startsWith(database) ||
            typeof value?.sessionFile !== "string"
          ) {
            continue;
          }
          if (
            value.sessionFile === sessionFile ||
            sessionArchiveCachePrefix(value.sessionFile) === prefix
          ) {
            keys.push(key);
          }
        }
      }
      return keys;
    };
    const recordFailure = async (sessionFile: string, reason = failureReason) => {
      const [existing, ...duplicates] = matchingFailureKeys(sessionFile);
      await failures.register(
        existing ?? failureKey(sessionFile),
        { agentId: location.agentId, sessionFile, failedAt: Date.now(), reason },
        { assertCurrent },
      );
      for (const key of duplicates) {
        await failures.delete(key, { assertCurrent, signal });
      }
    };
    const uncommittedSessionFiles = new Map<string, string>();
    const hostErrors = new Set<Error>();
    let result: UsageCostWorkerResult;
    try {
      result = await scope.run(
        {
          kind: "usage-cost",
          location,
          operation: workerOperation,
          databases: [],
          stores,
          archiveStorePaths,
        },
        {
          signal,
          beforeDispatch: assertCurrent,
          inputBytes,
          timeoutMs: getUsageCostWorkerTimeoutMs(),
          onRequest: async (value, context) => {
            try {
              const assertRequestCurrent = () => {
                assertCurrent();
                context.signal.throwIfAborted();
              };
              assertRequestCurrent();
              // SAFETY: The paired worker constructs this union; host effects still check current authority.
              const request = value as UsageCostWorkerHostRequest;
              let output: UsageCostWorkerHostEffects[keyof UsageCostWorkerHostEffects]["output"] =
                undefined;
              switch (request.kind) {
                case "refresh-session":
                  requireLock("refresh sessions");
                  uncommittedSessionFiles.set(
                    request.input.sessionFile,
                    request.input.sourcePath ?? request.input.sessionFile,
                  );
                  break;
                case "pricing":
                  resolveCost ??= await createUsageCostResolver(
                    prepared,
                    undefined,
                    workerOperation.kind !== "logs" && workerOperation.kind !== "timeseries",
                  );
                  output = request.input.map(resolveCost);
                  break;
                case "prune-rows":
                  await requireLock("prune cache rows").pruneRows(
                    request.input.map((row) => ({
                      key: row.key,
                      valueJson: row.value,
                      updatedAt: row.updatedAt,
                    })),
                    context.signal,
                  );
                  break;
                case "write":
                  output = await requireLock("write cache rows").writeRollup(
                    request.input.map((row) => ({
                      rollupId: row.key,
                      valueJson: row.value,
                      blob: row.blob,
                      updatedAt: row.updatedAt,
                      partitions: row.partitions,
                      removedDates: row.removedDates,
                      replacePartitions: row.replacePartitions,
                      usage: row.usage,
                      ...(row.recount ? { recount: row.recount } : {}),
                    })),
                    context.signal,
                  );
                  for (const row of request.input) {
                    if (!output) {
                      continue;
                    }
                    const source = uncommittedSessionFiles.get(row.key);
                    uncommittedSessionFiles.delete(row.key);
                    if (!failedKeys.size || (source !== row.key && !row.sourcePath)) {
                      continue;
                    }
                    const sessionFile = row.sourcePath ?? row.key;
                    for (const key of matchingFailureKeys(sessionFile)) {
                      await failures
                        .delete(key, {
                          assertCurrent: assertRequestCurrent,
                          signal: context.signal,
                        })
                        .catch((error: unknown) => {
                          logger.warn("Could not clear usage refresh failure fact", { error });
                        });
                    }
                  }
                  break;
                case "write-quarters":
                  output = await requireLock("write cache rows").writeQuarters(
                    request.input,
                    context.signal,
                  );
                  break;
                default:
                  throw new Error("Unknown usage worker host request");
              }
              assertRequestCurrent();
              return { input: output, timeoutMs: getUsageCostWorkerTimeoutMs() };
            } catch (error) {
              const failure = toErrorObject(error, "Usage host effect failed");
              hostErrors.add(failure);
              throw failure;
            }
          },
        },
      );
      assertCurrent();
    } catch (error) {
      let failure = restoreWorkerFailure(error, hostErrors);
      const reason = isUsageCostMemoryFailure(failure)
        ? "Usage refresh reached the transcript worker memory limit. Cached totals may be incomplete. Check Gateway logs."
        : failureReason;
      for (const sessionFile of signal?.aborted ? [] : uncommittedSessionFiles.values()) {
        try {
          await recordFailure(sessionFile, reason);
        } catch (healthError) {
          failure = withSqliteWorkerCleanupFailure(
            toErrorObject(failure, "Usage refresh failed"),
            healthError,
          );
        }
      }
      throw failure;
    }
    if (result.kind === "refresh" && result.disappearedDuringScan) {
      for (const sessionFile of result.disappearedDuringScan) {
        await recordFailure(sessionFile).catch((error: unknown) => {
          assertCurrent();
          logger.warn("Could not record usage refresh failure for Doctor", { error });
        });
      }
    }
    return result.kind === "refresh" && lock?.claimedMoved ? { ...result, changed: true } : result;
  });
}
