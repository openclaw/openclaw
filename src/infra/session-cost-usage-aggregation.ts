import { WorkerTaskError } from "@openclaw/worker-runtime";
import type { SessionActorStorageBinding } from "../config/sessions/session-actor-storage-binding.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import type { SessionCostUsageRollupRow } from "./session-cost-usage-cache.kernel.js";
import { publishSessionCostUsageUpdated } from "./session-cost-usage-events.js";
import { prepareUsageCostWorker, runUsageCostWorker } from "./session-cost-usage-worker-runtime.js";
import type { UsageCostPendingFile } from "./session-cost-usage-worker.types.js";

export const USAGE_COST_REFRESH_BATCH_SIZE = 50;

export class MissingUsageTranscriptsError extends WorkerTaskError {
  constructor(readonly sessionFiles: string[]) {
    super("Chat history for the requested usage is unavailable", "unavailable");
  }
}

const logger = createSubsystemLogger("usage-cost-cache");
// Archive names are immutable, so one warning per file and process stays actionable without flooding.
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
  onRemaining?: (files: UsageCostPendingFile[]) => void;
  storePath?: string;
  sessionFiles?: string[];
  startMs?: number;
  rebuildRows?: SessionCostUsageRollupRow[];
  sessionActor?: SessionActorStorageBinding;
  waitForRefresh?: boolean;
}): Promise<"refreshed" | "busy"> {
  const prepared = prepareUsageCostWorker(params);
  const agentId = normalizeAgentId(params.agentId);
  try {
    const missing: string[] = [];
    let sessionFiles =
      params.maxFiles === undefined ? params.sessionFiles?.slice() : params.sessionFiles;
    do {
      const operation = {
        kind: "refresh",
        background: params.background,
        maxFiles: params.maxFiles ?? USAGE_COST_REFRESH_BATCH_SIZE,
        sessionFiles:
          params.maxFiles === undefined
            ? sessionFiles?.splice(0, USAGE_COST_REFRESH_BATCH_SIZE)
            : sessionFiles,
        startMs: params.startMs,
        rebuildRows: params.rebuildRows,
      } satisfies Parameters<typeof runUsageCostWorker>[1];
      const result = await runUsageCostWorker(prepared, operation, params.waitForRefresh);
      if (result.kind === "busy") {
        if (missing.length > 0) {
          break;
        }
        return "busy";
      }
      if (result.kind !== "refresh") {
        throw new Error("Invalid usage refresh worker result");
      }
      if (result.changed) {
        publishSessionCostUsageUpdated(agentId);
      }
      if (result.missingTranscripts) {
        params.onMissingTranscripts?.(result.missingTranscripts);
      }
      for (const { sessionFile, message } of result.unreadableFiles ?? []) {
        if (!reportedUnreadableFiles.has(sessionFile)) {
          reportedUnreadableFiles.add(sessionFile);
          logger.warn(`kept the last usage for an archive that cannot be decoded: ${message}`, {
            sessionFile,
          });
        }
      }
      if (params.maxFiles !== undefined && result.remainingFiles?.length) {
        params.onRemaining?.(result.remainingFiles);
      }
      if (result.disappearedDuringScan?.length) {
        missing.push(...result.disappearedDuringScan);
      }
      if (params.maxFiles !== undefined) {
        break;
      }
      // Files a batch could not reach keep their place ahead of files not yet listed.
      sessionFiles ??= [];
      sessionFiles.unshift(...(result.remainingFiles ?? []).map((file) => file.sessionFile));
    } while (sessionFiles.length > 0);
    if (missing.length > 0) {
      throw new MissingUsageTranscriptsError(missing);
    }
    return "refreshed";
  } catch (error) {
    if (!getAsyncWorkSignal()?.aborted) {
      publishSessionCostUsageUpdated(agentId, true);
    }
    throw error;
  }
}
