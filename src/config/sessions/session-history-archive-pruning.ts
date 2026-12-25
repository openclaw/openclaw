import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { hasErrnoCode } from "../../infra/errno.js";
import { readProcessClockNs } from "../../infra/process-clock.js";
import type {
  SqliteWalCheckpointSnapshot,
  SqliteWalHealth,
} from "../../infra/sqlite-wal-checkpoint.js";
import { flushLargeSqliteWal } from "../../infra/sqlite-wal-flush.js";
import type { DatabaseFileIdentity } from "../../infra/sqlite-worker-identity.js";
import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import {
  measureSessionPhysicalDiskUsage,
  pruneSessionTranscriptArchivesToHighWater,
  type SessionPhysicalDiskUsage,
} from "./disk-budget.js";
import type { SqliteSessionArchivePruningDiagnostics } from "./session-accessor.sqlite-contract.js";
import {
  type SqliteSessionPageReclaimer,
  withSqliteSessionPageReclamation,
} from "./session-accessor.sqlite-page-reclamation.js";
import {
  observeSessionArchivePruning,
  timeArchivePruningAsync,
} from "./session-history-archive-pruning-diagnostics.js";
import type { SessionArchivePruningOperations } from "./session-history-archive-pruning.types.js";
import type { SessionHistoryCheckpointGate } from "./session-history-budget-state.js";

const CHECKPOINT_RETRY_DELAYS_MS = [5, 10, 20, 40] as const;
const RUNNING_CHECKPOINT_WAIT_MS = 30_000;
const RUNNING_CHECKPOINT_RETRY_MS = 100;

type PageReclamation = {
  reclaimPages?: SqliteSessionPageReclaimer;
  databaseIdentity?: DatabaseFileIdentity;
  onCheckpointIncomplete?: (checkpoint: SqliteWalCheckpointSnapshot | undefined) => void;
  assertCurrent?: () => void;
  checkpointGate?: SessionHistoryCheckpointGate;
  checkpointRetry?: { remainingMs: number };
};

type ArchivePruningParams = Pick<
  PageReclamation,
  "onCheckpointIncomplete" | "checkpointGate" | "checkpointRetry"
> & {
  archiveDirectory: string;
  databaseOptions: OpenClawAgentDatabaseOptions;
  diagnostics?: SqliteSessionArchivePruningDiagnostics;
  highWaterBytes: number;
  storePath: string;
};

type OwnedArchivePruningParams = ArchivePruningParams & {
  reclaimPages: NonNullable<PageReclamation["reclaimPages"]>;
  databaseIdentity: DatabaseFileIdentity;
  assertCurrent: () => void;
  archives: SessionArchivePruningOperations;
};

export type SessionArchivePruningResult = {
  removedFiles: number;
  usage: SessionPhysicalDiskUsage;
  checkpointIncomplete: number;
  checkpoint?: SqliteWalHealth;
};

export async function reclaimSqliteFreePages(
  databaseOptions: OpenClawAgentDatabaseOptions,
  diagnostics?: SqliteSessionArchivePruningDiagnostics,
  limits?: PageReclamation & { maxPages?: number; maxElapsedMs?: number },
): Promise<boolean> {
  const reclaimPages = limits?.reclaimPages;
  if (!reclaimPages) {
    return withSqliteSessionPageReclamation(
      databaseOptions,
      (reclaim, assertCurrent, preparedOptions, _archives, databaseIdentity) =>
        reclaimSqliteFreePages(preparedOptions, diagnostics, {
          ...limits,
          reclaimPages: reclaim,
          databaseIdentity,
          assertCurrent: () => {
            limits?.assertCurrent?.();
            assertCurrent();
          },
        }),
    );
  }
  let remaining = limits?.maxPages;
  let retries = 0;
  let runningCheckpointSince: number | undefined;
  let checkpointPending = false;
  let deadline: number | undefined;
  const flushLog = () =>
    flushLargeSqliteWal(
      resolveOpenClawAgentSqlitePath(databaseOptions),
      limits?.databaseIdentity,
      () => {
        limits?.assertCurrent?.();
        return deadline !== undefined && performance.now() >= deadline ? undefined : () => {};
      },
    );
  if (remaining === undefined || remaining > 0) {
    await flushLog();
  }
  if (limits?.maxElapsedMs !== undefined) {
    deadline = performance.now() + limits.maxElapsedMs;
  }
  const gate = limits?.checkpointGate ?? { afterNs: readProcessClockNs(), completedAtNs: 0n };
  for (let pass = 0; checkpointPending || remaining === undefined || remaining > 0; pass++) {
    if (pass > 0) {
      await setImmediate();
    }
    limits?.assertCurrent?.();
    if (pass > 0 && !checkpointPending && deadline !== undefined && performance.now() >= deadline) {
      break;
    }
    const result = await reclaimPages(remaining, deadline);
    if (result.vacuumPasses > 0) {
      gate.afterNs = result.checkpoint?.observedAtNs ?? readProcessClockNs();
    }
    const completedAtNs = result.checkpoint?.lastCompletedAtNs ?? 0n;
    if (completedAtNs > gate.completedAtNs) {
      gate.completedAtNs = completedAtNs;
    }
    // SQLite reports -1 frames when another connection is running a checkpoint.
    const checkpointRunning =
      !result.checkpointCompleted && result.checkpoint?.health.logFrames === -1;
    const checkpointCompleted =
      result.checkpointCompleted || (!checkpointRunning && gate.completedAtNs >= gate.afterNs);
    if (diagnostics) {
      for (const key of [
        "checkpointCalls",
        "checkpointMs",
        "queryMs",
        "vacuumMs",
        "vacuumPasses",
        "vacuumPagesRequested",
      ] as const) {
        diagnostics[key] = (diagnostics[key] ?? 0) + result[key];
      }
      diagnostics.checkpointMaxMs = Math.max(
        diagnostics.checkpointMaxMs ?? 0,
        result.checkpointMaxMs,
      );
      diagnostics.checkpoint = result.checkpoint?.health;
      diagnostics.checkpointIncomplete ??= 0;
    }
    checkpointPending = !checkpointCompleted;
    if (checkpointPending && remaining !== undefined) {
      remaining = Math.max(0, remaining - result.vacuumPagesRequested);
    }
    if (checkpointRunning) {
      const now = performance.now();
      runningCheckpointSince ??= now;
      const waitUntil = Math.min(
        runningCheckpointSince + RUNNING_CHECKPOINT_WAIT_MS,
        deadline ?? Infinity,
      );
      if (now + RUNNING_CHECKPOINT_RETRY_MS < waitUntil) {
        await delay(RUNNING_CHECKPOINT_RETRY_MS);
        await flushLog();
        continue;
      }
    }
    if (!checkpointCompleted) {
      const budget = limits?.checkpointRetry;
      const waitMs = CHECKPOINT_RETRY_DELAYS_MS[retries];
      if (
        budget &&
        result.checkpoint?.health.state === "blocked" &&
        waitMs !== undefined &&
        waitMs <= budget.remainingMs
      ) {
        // The writer has been released. Reacquire it and recheck custody on the next attempt.
        budget.remainingMs -= waitMs;
        retries++;
        await delay(waitMs);
        continue;
      }
      if (diagnostics) {
        diagnostics.checkpointIncomplete = (diagnostics.checkpointIncomplete ?? 0) + 1;
      }
      limits?.onCheckpointIncomplete?.(result.checkpoint);
      return false;
    }
    retries = 0;
    runningCheckpointSince = undefined;
    const before = result.freePagesBefore;
    const after = result.remainingFreePages;
    if (before === null || after === null || before <= 0 || after >= before) {
      return true;
    }
    remaining = Math.min(remaining ?? before, before) - (before - after);
  }
  return true;
}

async function pruneCanonicalSessionTranscriptArchivesToHighWater(
  params: OwnedArchivePruningParams,
): Promise<{ removedFiles: number; usage: SessionPhysicalDiskUsage }> {
  const { diagnostics } = params;
  const measure = () =>
    timeArchivePruningAsync(diagnostics, "measurementMs", () =>
      measureSessionPhysicalDiskUsage(params.storePath),
    );
  let usage = await measure();
  let removedFiles = 0;
  while (usage.totalBytes > params.highWaterBytes) {
    const removed = await params.archives.withWriter(async () => {
      const row = await timeArchivePruningAsync(diagnostics, "queryMs", () =>
        params.archives.read(),
      );
      params.assertCurrent();
      if (!row) {
        return false;
      }
      const archivePath = path.resolve(params.archiveDirectory, row.archive_name);
      if (
        path.dirname(archivePath) !== path.resolve(params.archiveDirectory) ||
        path.basename(archivePath) !== row.archive_name
      ) {
        throw new Error(`Invalid canonical session archive name for ${row.session_id}`);
      }
      await params.archives.revalidateSource();
      try {
        await timeArchivePruningAsync(diagnostics, "fileRemovalMs", () => {
          params.assertCurrent();
          return fs.promises.rm(archivePath);
        });
        removedFiles += 1;
        if (diagnostics) {
          diagnostics.removedFiles = (diagnostics.removedFiles ?? 0) + 1;
        }
      } catch (error) {
        if (!hasErrnoCode(error, "ENOENT")) {
          if (diagnostics) {
            diagnostics.failedRemovals = (diagnostics.failedRemovals ?? 0) + 1;
          }
          return false;
        }
        if (diagnostics) {
          diagnostics.missingFiles = (diagnostics.missingFiles ?? 0) + 1;
        }
      }
      await timeArchivePruningAsync(diagnostics, "rowDeletionMs", () =>
        params.archives.deletePublished(row),
      );
      if (params.checkpointGate) {
        params.checkpointGate.afterNs = readProcessClockNs();
      }
      return true;
    });
    if (!removed) {
      break;
    }
    const checkpointCompleted = await reclaimSqliteFreePages(
      params.databaseOptions,
      diagnostics,
      params,
    );
    usage = await measure();
    if (!checkpointCompleted) {
      break;
    }
  }
  return { removedFiles, usage };
}

export function pruneAllSessionTranscriptArchivesToHighWater(
  input: ArchivePruningParams,
): Promise<SessionArchivePruningResult> {
  const diagnostics: SqliteSessionArchivePruningDiagnostics = input.diagnostics ?? {
    trigger: "initial",
  };
  diagnostics.highWaterBytes = input.highWaterBytes;
  return observeSessionArchivePruning(diagnostics, () =>
    withSqliteSessionPageReclamation(
      input.databaseOptions,
      (reclaimPages, assertCurrent, databaseOptions, archives, databaseIdentity) =>
        pruneSessionArchivesWithOwner({
          ...input,
          diagnostics,
          reclaimPages,
          databaseIdentity,
          assertCurrent,
          databaseOptions,
          archives,
        }),
    ),
  );
}

async function pruneSessionArchivesWithOwner(
  params: OwnedArchivePruningParams & { diagnostics: SqliteSessionArchivePruningDiagnostics },
): Promise<SessionArchivePruningResult> {
  const { diagnostics } = params;
  const measure = () =>
    timeArchivePruningAsync(diagnostics, "measurementMs", () =>
      measureSessionPhysicalDiskUsage(params.storePath),
    );
  const before = await measure();
  diagnostics.totalBytesBefore = before.totalBytes;
  diagnostics.walBytesBefore = before.databaseWalBytes;
  const finish = (result: {
    removedFiles: number;
    usage: SessionPhysicalDiskUsage;
  }): SessionArchivePruningResult => {
    params.assertCurrent();
    diagnostics.totalBytesAfter = result.usage.totalBytes;
    diagnostics.walBytesAfter = result.usage.databaseWalBytes;
    const checkpointIncomplete = diagnostics.checkpointIncomplete ?? 0;
    diagnostics.completed = checkpointIncomplete === 0 && !diagnostics.failedRemovals;
    return {
      ...result,
      checkpointIncomplete,
      checkpoint: diagnostics.checkpoint,
    };
  };
  if (before.totalBytes <= params.highWaterBytes) {
    return finish({ removedFiles: 0, usage: before });
  }
  if (!(await reclaimSqliteFreePages(params.databaseOptions, diagnostics, params))) {
    return finish({ removedFiles: 0, usage: await measure() });
  }
  const canonical = await pruneCanonicalSessionTranscriptArchivesToHighWater(params);
  if (diagnostics.checkpointIncomplete || canonical.usage.totalBytes <= params.highWaterBytes) {
    return finish(canonical);
  }
  const legacy = await pruneSessionTranscriptArchivesToHighWater({
    diagnostics,
    highWaterBytes: params.highWaterBytes,
    storePath: params.storePath,
    removeFile: async (file) => {
      const usage = await measure();
      params.assertCurrent();
      if (usage.totalBytes <= params.highWaterBytes) {
        return "preserved";
      }
      return params.archives.withWriter(() =>
        timeArchivePruningAsync(diagnostics, "fileRemovalMs", () =>
          params.archives.removeLegacy(file.path),
        ),
      );
    },
  });
  return finish({
    removedFiles: canonical.removedFiles + legacy.removedFiles,
    usage: legacy.usage,
  });
}
