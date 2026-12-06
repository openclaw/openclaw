import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { hasErrnoCode } from "../../infra/errno.js";
import type {
  SqliteWalCheckpointSnapshot,
  SqliteWalHealth,
} from "../../infra/sqlite-wal-checkpoint.js";
import type { SqliteWalReclamationResult } from "../../infra/sqlite-wal-reclamation.js";
import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db.js";
import {
  measureSessionPhysicalDiskUsage,
  pruneSessionTranscriptArchivesToHighWater,
  type SessionPhysicalDiskUsage,
} from "./disk-budget.js";
import type { SqliteSessionArchivePruningDiagnostics } from "./session-accessor.sqlite-contract.js";
import { withSqliteSessionPageReclamation } from "./session-accessor.sqlite-page-reclamation.js";
import {
  observeSessionArchivePruning,
  timeArchivePruningAsync,
} from "./session-history-archive-pruning-diagnostics.js";
import type { SessionArchivePruningOperations } from "./session-history-archive-pruning.types.js";
import type { SessionHistoryCheckpointGate } from "./session-history-budget-state.js";

type PageReclamation = {
  reclaimPages?: (maxPages?: number) => Promise<SqliteWalReclamationResult>;
  onCheckpointIncomplete?: (checkpoint: SqliteWalCheckpointSnapshot | undefined) => void;
  assertCurrent?: () => void;
  checkpointGate?: SessionHistoryCheckpointGate;
};

type ArchivePruningParams = Pick<PageReclamation, "onCheckpointIncomplete" | "checkpointGate"> & {
  archiveDirectory: string;
  databaseOptions: OpenClawAgentDatabaseOptions;
  diagnostics?: SqliteSessionArchivePruningDiagnostics;
  highWaterBytes: number;
  storePath: string;
};

type OwnedArchivePruningParams = ArchivePruningParams & {
  reclaimPages: NonNullable<PageReclamation["reclaimPages"]>;
  assertCurrent: () => void;
  archives: SessionArchivePruningOperations;
};

// A busy Gateway keeps short reads in flight, so a checkpoint blocked by a
// reader's older snapshot usually completes once that read ends. Disk-budget
// passes (the callers holding a checkpoint gate) retry briefly before
// deferring to later activity.
const CHECKPOINT_RETRY_WINDOW_MS = 2_000;
const CHECKPOINT_RETRY_FIRST_DELAY_MS = 5;

export type SessionArchivePruningResult = {
  removedFiles: number;
  usage: SessionPhysicalDiskUsage;
  checkpointIncomplete: number;
  checkpoint?: SqliteWalHealth;
};

export async function reclaimSqliteFreePages(
  databaseOptions: OpenClawAgentDatabaseOptions,
  diagnostics?: SqliteSessionArchivePruningDiagnostics,
  limits?: PageReclamation & { maxPages?: number },
): Promise<boolean> {
  const reclaimPages = limits?.reclaimPages;
  if (!reclaimPages) {
    return withSqliteSessionPageReclamation(
      databaseOptions,
      (reclaim, assertCurrent, preparedOptions) =>
        reclaimSqliteFreePages(preparedOptions, diagnostics, {
          ...limits,
          reclaimPages: reclaim,
          assertCurrent: () => {
            limits?.assertCurrent?.();
            assertCurrent();
          },
        }),
    );
  }
  let remaining = limits?.maxPages;
  const gate = limits?.checkpointGate ?? { afterNs: process.hrtime.bigint(), completedAtNs: 0n };
  let retryDeadline: number | undefined;
  let retryDelayMs = CHECKPOINT_RETRY_FIRST_DELAY_MS;
  for (let pass = 0; remaining === undefined || remaining > 0; pass++) {
    if (pass > 0 && retryDeadline === undefined) {
      await setImmediate();
    }
    limits?.assertCurrent?.();
    const result = await reclaimPages(remaining);
    // A vacuum commit needs its own completion; a pre-vacuum receipt cannot cover it.
    if (result.vacuumPasses > 0) {
      gate.afterNs = result.checkpoint?.observedAtNs ?? process.hrtime.bigint();
    }
    const completedAtNs = result.checkpoint?.lastCompletedAtNs ?? 0n;
    if (completedAtNs > gate.completedAtNs) {
      gate.completedAtNs = completedAtNs;
    }
    const checkpointCompleted = result.checkpointCompleted || gate.completedAtNs >= gate.afterNs;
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
    if (!checkpointCompleted) {
      retryDeadline ??=
        performance.now() + (limits?.checkpointGate ? CHECKPOINT_RETRY_WINDOW_MS : 0);
      if (performance.now() + retryDelayMs <= retryDeadline) {
        // No cleanup work runs until a checkpoint completes after it.
        await delay(retryDelayMs);
        retryDelayMs *= 2;
        continue;
      }
      if (diagnostics) {
        diagnostics.checkpointIncomplete = (diagnostics.checkpointIncomplete ?? 0) + 1;
      }
      limits?.onCheckpointIncomplete?.(result.checkpoint);
      return false;
    }
    retryDeadline = undefined;
    retryDelayMs = CHECKPOINT_RETRY_FIRST_DELAY_MS;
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
    // Directory scans must not reserve the foreground writer. Concurrent shrinkage
    // can remove one extra oldest archive; the next measurement ends the sweep.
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
        // Keep the canonical recovery copy if its derived file could not be removed.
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
        params.checkpointGate.afterNs = process.hrtime.bigint();
      }
      return true;
    });
    if (!removed) {
      break;
    }
    // Each page unit owns separate FIFO admission after this item's writer settles.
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
      (reclaimPages, assertCurrent, databaseOptions, archives) =>
        pruneSessionArchivesWithOwner({
          ...input,
          diagnostics,
          reclaimPages,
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
  // Unreclaimable WAL pressure must not destroy archives or create more WAL frames.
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
