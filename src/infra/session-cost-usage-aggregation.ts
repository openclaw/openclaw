import path from "node:path";
import { WorkerTaskError } from "@openclaw/worker-runtime";
import { parseSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import type { SessionActorStorageBinding } from "../config/sessions/session-actor-storage-binding.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import type { SessionCostUsageRollupRow } from "./session-cost-usage-cache.kernel.js";
import {
  publishSessionCostUsageUpdated,
  recordSessionCostUsagePublishedSessions,
} from "./session-cost-usage-events.js";
import { prepareUsageCostWorker, runUsageCostWorker } from "./session-cost-usage-worker-runtime.js";
import type { UsageCostPendingFile } from "./session-cost-usage-worker.types.js";

export const USAGE_COST_REFRESH_BATCH_SIZE = 50;

export class MissingUsageTranscriptsError extends WorkerTaskError {
  constructor(readonly sessionFiles: string[]) {
    super("Chat history for the requested usage is unavailable", "unavailable");
  }
}

const logger = createSubsystemLogger("usage-cost-cache");
const reportedUnreadableFiles = new Set<string>();

export async function refreshCostUsageCacheForAgent(params: {
  config?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  agentId: string;
  agentDir?: string;
  databasePath?: string;
  background?: true;
  maxFiles?: number;
  onMissingTranscripts?: (files: string[]) => void;
  onArchiveSources?: (
    archives: ReadonlyMap<string, string>,
    missingPaths?: ReadonlyMap<string, string | undefined>,
    archiveSessionIds?: ReadonlyMap<string, string>,
  ) => void;
  onUnreadableTranscripts?: (files: string[], selectors?: string[]) => void;
  onBusyContinuation?: (sessionFiles: string[] | undefined) => void;
  onRemaining?: (files: UsageCostPendingFile[]) => void;
  forkRecount?: string[];
  onForkRecount?: (forks: string[] | undefined) => void;
  storePath?: string;
  sessionFiles?: string[];
  deferredArchives?: Map<string, string>;
  reselectedArchives?: Map<string, string>;
  startMs?: number;
  rebuildRows?: SessionCostUsageRollupRow[];
  sessionActor?: SessionActorStorageBinding;
  waitForRefresh?: boolean;
  publish?: boolean;
}): Promise<"refreshed" | "busy"> {
  const prepared = prepareUsageCostWorker(params);
  const agentId = normalizeAgentId(params.agentId);
  try {
    const missing = new Set<string>();
    const reselected = params.reselectedArchives ?? new Map<string, string>();
    let sessionFiles =
      params.maxFiles === undefined ? params.sessionFiles?.slice() : params.sessionFiles;
    const deferred = params.deferredArchives ?? new Map<string, string>();
    let forkRecount = params.forkRecount;
    do {
      const batch =
        params.maxFiles === undefined
          ? sessionFiles?.splice(0, USAGE_COST_REFRESH_BATCH_SIZE)
          : sessionFiles;
      const archives =
        deferred.size && batch
          ? new Map(
              batch.flatMap((file) => {
                const source = deferred.get(file);
                return source ? [[file, source] as const] : [];
              }),
            )
          : undefined;
      const operation = {
        kind: "refresh",
        background: params.background,
        maxFiles: params.maxFiles ?? USAGE_COST_REFRESH_BATCH_SIZE,
        sessionFiles: batch,
        ...(archives?.size ? { deferredArchives: archives } : {}),
        startMs: params.startMs,
        rebuildRows: params.rebuildRows,
        ...(forkRecount?.length ? { forkRecount } : {}),
      } satisfies Parameters<typeof runUsageCostWorker>[1];
      const result = await runUsageCostWorker(prepared, operation, params.waitForRefresh);
      if (result.kind === "busy") {
        if (params.maxFiles === undefined && operation.sessionFiles?.length) {
          params.onBusyContinuation?.(
            forkRecount?.length || deferred.size > 0
              ? undefined
              : [...operation.sessionFiles, ...(sessionFiles ?? [])],
          );
        }
        if (missing.size > 0) {
          break;
        }
        return "busy";
      }
      if (result.kind !== "refresh") {
        throw new Error("Invalid usage refresh worker result");
      }
      if (result.changed || params.publish) {
        let refreshedSessionIds: string[] | undefined;
        if (batch?.length && !params.rebuildRows?.length && !forkRecount?.length) {
          const parsedIds: string[] = [];
          let allSqlite = true;
          for (const file of batch) {
            const marker = parseSqliteSessionFileMarker(file);
            if (!marker) {
              allSqlite = false;
              break;
            }
            parsedIds.push(marker.sessionId);
          }
          if (allSqlite) {
            refreshedSessionIds = parsedIds;
          }
        }
        if (refreshedSessionIds) {
          recordSessionCostUsagePublishedSessions(agentId, refreshedSessionIds);
        }
        publishSessionCostUsageUpdated(agentId);
      }
      if (result.archiveSources) {
        params.onArchiveSources?.(
          result.archiveSources,
          result.missingArchivePaths,
          result.archiveSessionIds,
        );
      }
      if (result.missingTranscripts) {
        params.onMissingTranscripts?.(result.missingTranscripts);
        if (params.maxFiles === undefined) {
          for (const file of result.missingTranscripts) {
            const source = result.archiveSources?.get(file);
            if (
              reselected.has(file) ||
              (source && result.disappearedDuringScan?.includes(source))
            ) {
              missing.add(path.normalize(file));
            }
          }
        }
      }
      if (result.unreadableFiles?.length || result.unreadableSelectors?.length) {
        params.onUnreadableTranscripts?.(
          result.unreadableFiles?.map((file) => file.sessionFile) ?? [],
          result.unreadableSelectors,
        );
      }
      for (const { sessionFile, message } of result.unreadableFiles ?? []) {
        if (!reportedUnreadableFiles.has(sessionFile)) {
          reportedUnreadableFiles.add(sessionFile);
          logger.warn(
            `usage is incomplete for a transcript that cannot be read; reports keep any usage saved for it: ${message}`,
            { sessionFile },
          );
        }
      }
      const remaining = (result.remainingFiles ?? []).filter((file) => {
        if (!file.reselected) {
          return true;
        }
        if (reselected.delete(file.sessionFile)) {
          missing.add(file.sessionFile);
          return false;
        }
        reselected.set(
          file.sessionFile,
          result.archiveSources?.get(file.sessionFile) ?? file.sessionFile,
        );
        return true;
      });
      if (reselected.size) {
        const pending = new Set(remaining.map((file) => file.sessionFile));
        for (const file of batch ?? []) {
          const previous = reselected.get(file);
          if (!previous || pending.has(file)) {
            continue;
          }
          reselected.delete(file);
          const current = result.archiveSources?.get(file) ?? file;
          if (
            !result.missingTranscripts?.includes(file) &&
            !result.unreadableSelectors?.includes(file) &&
            !result.disappearedDuringScan?.includes(current) &&
            (current === previous ||
              !params.sessionFiles?.some((selector) => path.normalize(selector) === previous))
          ) {
            missing.delete(previous);
          }
        }
      }
      for (const file of result.disappearedDuringScan ?? []) {
        missing.add(file);
      }
      for (const file of archives?.keys() ?? []) {
        deferred.delete(file);
      }
      for (const { sessionFile, sourcePath } of remaining) {
        if (sourcePath) {
          deferred.set(sessionFile, sourcePath);
        }
      }
      forkRecount = result.forkRecount;
      if (params.maxFiles !== undefined) {
        params.onForkRecount?.(forkRecount);
        if (remaining.length) {
          params.onRemaining?.(remaining);
        }
        break;
      }
      sessionFiles ??= [];
      sessionFiles.unshift(...remaining.map((file) => file.sessionFile));
    } while (sessionFiles.length > 0);
    if (missing.size > 0) {
      throw new MissingUsageTranscriptsError([...missing]);
    }
    return "refreshed";
  } catch (error) {
    if (!getAsyncWorkSignal()?.aborted) {
      publishSessionCostUsageUpdated(agentId, true);
    }
    throw error;
  }
}
