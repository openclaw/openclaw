import {
  formatSqliteSessionFileMarker,
  parseSqliteSessionFileMarker,
} from "../config/sessions/legacy-sqlite-marker.js";
import type { SessionActorMemoryUsageSnapshot } from "../config/sessions/session-actor-memory-usage-contract.js";
import type {
  captureSessionActorStorageOwner,
  SessionActorStorageBinding,
} from "../config/sessions/session-actor-storage-binding.js";
import { readSessionActorStorageResult } from "../config/sessions/session-actor-storage-result.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { racePromiseWithAbortSignal } from "./abort-signal.js";
import type {
  SessionCostUsageDeferredMetadata,
  SessionCostUsageRollupRow,
} from "./session-cost-usage-cache.kernel.js";
import type { UsageCostResolver } from "./session-cost-usage-pricing.js";
import {
  projectCostUsageSummary,
  projectSessionCostSummaries,
} from "./session-cost-usage-projection.js";
import {
  decodeUsageCostRollup,
  decodeUsageCostRollupEnvelope,
  encodeUsageCostRollup,
  isUsageCostRollupFresh,
} from "./session-cost-usage-rollup-codec.js";
import { scanMemoryUsageCostRollup } from "./session-cost-usage-rollup-scan.js";
import type {
  UsageCostWorkerOperation,
  UsageCostWorkerResult,
} from "./session-cost-usage-worker.types.js";
import type { UsageCostTranscriptFile } from "./session-cost-usage.types.js";

// Computation holds no actor FIFO turn. Direct detail waits; background overlaps return busy.
const refreshes = new Map<string, Deferred>();
type UsageCostOwnerLocation = Pick<SessionActorStorageBinding, "agentId" | "path">;
type CapturedUsageCostOwner = NonNullable<ReturnType<typeof captureSessionActorStorageOwner>>;
type UsageCostMemorySource = Omit<SessionActorStorageBinding, "actor"> & {
  actor?: SessionActorStorageBinding["actor"];
};

function refreshKey(binding: UsageCostOwnerLocation): string {
  return JSON.stringify([binding.agentId, binding.path]);
}
export function isSessionActorUsageRefreshRunning(binding: UsageCostOwnerLocation): boolean {
  return refreshes.has(refreshKey(binding));
}

function transcriptFile(
  binding: UsageCostOwnerLocation,
  instance: SessionActorMemoryUsageSnapshot,
): UsageCostTranscriptFile {
  const filePath = formatSqliteSessionFileMarker({
    agentId: binding.agentId,
    storePath: binding.path,
    sessionId: instance.sessionId,
  });
  return {
    kind: "sqlite",
    filePath,
    sourcePath: filePath,
    sessionId: instance.sessionId,
    mtimeMs: instance.stats.lastMutationAtMs ?? 0,
    size: instance.stats.sizeBytes,
    eventCount: instance.stats.eventCount,
    maxSeq: instance.stats.maxSeq,
  };
}

/** Selected memory acquisition bypasses the database worker and its host SQL requests completely. */
export async function runSessionActorUsage(
  binding: SessionActorStorageBinding | CapturedUsageCostOwner,
  operation: UsageCostWorkerOperation,
  prepareCost: () => Promise<UsageCostResolver>,
  waitForRefresh = false,
): Promise<UsageCostWorkerResult | { kind: "busy" }> {
  if ("actor" in binding) {
    return runCapturedSessionActorUsage(binding, operation, prepareCost, waitForRefresh);
  }
  const selected =
    binding.binding?.agentId === binding.agentId && binding.binding.path === binding.path
      ? binding.binding
      : undefined;
  const sessionKey =
    selected?.actor.target.sessionKey ??
    binding.owner?.listSessions(binding.authority)[0]?.target.sessionKey;
  const lifetime = {
    assertCurrent: () => binding.authority.assertCurrent(),
    assertReadable: () => binding.authority.assertCurrent(),
  };
  const actor = sessionKey
    ? binding.owner
      ? await binding.owner.acquireExisting(sessionKey, lifetime)
      : await selected?.actor.storage!.acquire(sessionKey, lifetime)
    : undefined;
  try {
    return await runCapturedSessionActorUsage(
      { ...binding, actor },
      operation,
      prepareCost,
      waitForRefresh,
    );
  } finally {
    await actor?.release();
  }
}

async function runCapturedSessionActorUsage(
  binding: UsageCostMemorySource,
  operation: UsageCostWorkerOperation,
  prepareCost: () => Promise<UsageCostResolver>,
  waitForRefresh: boolean,
): Promise<UsageCostWorkerResult | { kind: "busy" }> {
  if (
    operation.kind === "overview" ||
    operation.kind === "overview-sql" ||
    operation.kind === "logs" ||
    operation.kind === "timeseries" ||
    operation.kind === "latency"
  ) {
    // The overview loader reads private sessions through their whole in-memory rollups.
    throw new Error("Private session usage has no overview quarter rows");
  }
  const refresh = operation.kind === "refresh";
  const key = refreshKey(binding);
  if (refresh) {
    for (let current = refreshes.get(key); current; current = refreshes.get(key)) {
      if (!waitForRefresh) {
        return { kind: "busy" };
      }
      await racePromiseWithAbortSignal(
        current.promise,
        getAsyncWorkSignal(),
        (aborted) => aborted.reason,
      );
    }
  }
  const completion = refresh ? createDeferredCore() : undefined;
  if (completion) {
    refreshes.set(key, completion);
  }
  try {
    const requested =
      operation.kind === "sessions"
        ? operation.sessions.map((entry) => entry.sessionFile)
        : operation.kind === "refresh"
          ? operation.sessionFiles
          : undefined;
    const requestedSessionId = (file: string) => {
      const marker = parseSqliteSessionFileMarker(file);
      if (!marker || marker.agentId !== binding.agentId || marker.storePath !== binding.path) {
        throw new Error("Usage request belongs to another session owner");
      }
      return marker.sessionId;
    };
    const ids = requested?.map(requestedSessionId);
    const metadataLimit = Math.min(ids ? new Set(ids).size : 20_000, 20_000);
    const reportBudget =
      operation.kind === "summary" || operation.kind === "sessions"
        ? {
            remainingBytes:
              (operation.kind === "sessions"
                ? (operation.reportBudgetBytes ?? 32 * 1024 * 1024)
                : 32 * 1024 * 1024) -
              metadataLimit * 256,
            metadataLimit,
            pricingFingerprint: operation.pricingFingerprint,
          }
        : undefined;
    if (operation.kind === "refresh") {
      operation.rebuildRows?.forEach((row) => requestedSessionId(row.key));
    }
    const instances = binding.actor
      ? await binding.actor.storage!.read(
          {
            type: "session.usage.snapshot",
            input: {
              includeEvents: refresh,
              includeRollupBodies: operation.kind === "summary" || operation.kind === "sessions",
              ...(reportBudget ? { reportBudget } : {}),
              ...(ids ? { sessionIds: ids } : {}),
            },
          },
          binding.authority,
        )
      : [];
    const files = new Map(
      instances.map((instance) => {
        const file = transcriptFile(binding, instance);
        return [file.filePath, { file, instance }] as const;
      }),
    );
    const selectedFiles = requested?.map((file) => files.get(file)?.file);
    if (operation.kind === "inventory") {
      return {
        kind: "inventory",
        files: [...files.values()]
          .map(({ file }) => file)
          .filter(
            (file) => operation.minMtimeMs === undefined || file.mtimeMs >= operation.minMtimeMs,
          )
          .map(({ kind, sourcePath, sessionId, mtimeMs }) => ({
            kind,
            sourcePath,
            sessionId,
            mtimeMs,
          })),
      };
    }
    const rows = new Map<string, SessionCostUsageRollupRow>();
    const deferredPaths = new Set<string>();
    const deferredMetadata = new Map<string, SessionCostUsageDeferredMetadata>();
    for (const [filePath, { instance }] of files) {
      if (instance.rollup) {
        rows.set(filePath, {
          key: filePath,
          valueJson: instance.rollup.valueJson,
          updatedAt: instance.rollup.updatedAt,
          ...(instance.rollup.bodyBytes === undefined
            ? {}
            : { bodyBytes: instance.rollup.bodyBytes }),
        });
        if (reportBudget) {
          reportBudget.remainingBytes -=
            2 * instance.rollup.valueJson.length + (instance.rollup.blob?.byteLength ?? 0);
        }
      }
      if (instance.rollupDeferred) {
        deferredPaths.add(filePath);
      }
      if (instance.deferredRollupMetadata) {
        deferredMetadata.set(filePath, instance.deferredRollupMetadata);
      }
    }
    if (operation.kind === "summary" || operation.kind === "sessions") {
      const decodeBudget = { remainingBytes: reportBudget?.remainingBytes ?? 0 };
      const consumed = new Set<string>();
      const invalidRows = new Map<string, SessionCostUsageRollupRow>();
      const source = {
        deferredPaths,
        deferredMetadata,
        readRow(filePath: string) {
          consumed.add(filePath);
          return rows.get(filePath);
        },
        readBody(row: SessionCostUsageRollupRow) {
          return files.get(row.key)?.instance.rollup?.blob ?? null;
        },
        async readEntry(row: SessionCostUsageRollupRow) {
          getAsyncWorkSignal()?.throwIfAborted();
          return decodeUsageCostRollup(
            row.valueJson,
            operation.pricingFingerprint,
            files.get(row.key)?.instance.rollup?.blob ?? null,
            decodeBudget,
          );
        },
        onInvalidBody(filePath: string) {
          const row = rows.get(filePath);
          if (row) {
            invalidRows.set(filePath, row);
          }
        },
        remainingRows: (function* () {
          for (const row of rows.values()) {
            if (!consumed.has(row.key)) {
              yield row;
            }
          }
        })(),
      };
      const result =
        operation.kind === "summary"
          ? {
              kind: "summary" as const,
              summary: await projectCostUsageSummary({
                ...source,
                ...operation,
                files: [...files.values()].map(({ file }) => file),
              }),
              staleSessionFiles: [],
            }
          : {
              kind: "sessions" as const,
              ...(await projectSessionCostSummaries({
                ...source,
                ...operation,
                files: selectedFiles ?? [],
              })),
              remainingReportBytes: Math.max(0, decodeBudget.remainingBytes),
            };
      // This is the disclosure boundary; ordinary bookkeeping uses the captured immutable snapshot.
      binding.actor?.snapshot(binding.authority);
      return { ...result, invalidRows: [...invalidRows.values()] };
    }
    if (!binding.actor) {
      return { kind: "refresh", changed: false };
    }
    if (selectedFiles?.some((file) => !file)) {
      throw new Error("Chat history for the requested usage is unavailable");
    }
    const rebuild = new Set(operation.rebuildRows?.map((row) => row.key));
    const selected = requested && new Set(requested);
    const stale = [...files.values()]
      .filter(({ file }) => {
        if (
          selected?.size
            ? !selected.has(file.filePath)
            : operation.startMs !== undefined && file.mtimeMs < operation.startMs
        ) {
          return false;
        }
        const row = rows.get(file.filePath);
        if (row && Buffer.byteLength(row.valueJson) > 64 * 1024) {
          return true;
        }
        const envelope =
          row && decodeUsageCostRollupEnvelope(row.valueJson, operation.pricingFingerprint);
        return (
          rebuild.has(file.filePath) ||
          (row?.bodyBytes !== undefined && envelope?.body.storedBytes !== row.bodyBytes) ||
          !isUsageCostRollupFresh({ file, checkpoint: envelope?.checkpoint })
        );
      })
      .toSorted(
        (a, b) => a.file.size - b.file.size || a.file.filePath.localeCompare(b.file.filePath),
      );
    const limit =
      operation.maxFiles && Number.isFinite(operation.maxFiles) && operation.maxFiles > 0
        ? Math.floor(operation.maxFiles)
        : undefined;
    let changed = false;
    for (const { file, instance } of stale.slice(0, limit)) {
      getAsyncWorkSignal()?.throwIfAborted();
      const entry = await scanMemoryUsageCostRollup({
        file,
        events: instance.events ?? [],
        pricingFingerprint: operation.pricingFingerprint,
        resolveCosts: async (pairs) => pairs.map(await prepareCost()),
      });
      const encoded = encodeUsageCostRollup(entry);
      const outcome = await binding.actor.storage!.mutate(
        {
          type: "session.usage.write",
          input: {
            sessionId: instance.sessionId,
            rollup: { ...encoded, updatedAt: entry.scannedAt },
          },
        },
        binding.authority,
      );
      const saved = readSessionActorStorageResult(outcome);
      changed ||= saved;
    }
    if (!limit || stale.length <= limit) {
      return { kind: "refresh", changed };
    }
    return {
      kind: "refresh",
      changed,
      remainingFiles: stale.slice(limit).map(({ file }) => ({
        sessionFile: file.sourcePath,
        rollupId: file.filePath,
      })),
    };
  } finally {
    if (completion) {
      refreshes.delete(key);
      completion.resolve();
    }
  }
}
