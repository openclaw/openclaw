export type MemorySessionBackfillOptions = {
  agent?: string;
  from?: string;
  to?: string;
  limitDays?: number;
  apply?: boolean;
  rollback?: boolean;
  archiveFiles?: string[];
  json?: boolean;
};

export function assertSessionBackfillRollbackOptions(
  opts: Pick<MemorySessionBackfillOptions, "rollback" | "apply" | "from" | "to" | "archiveFiles">,
): void {
  if (
    opts.rollback &&
    (opts.apply || opts.from !== undefined || opts.to !== undefined || opts.archiveFiles?.length)
  ) {
    throw new Error(
      "Memory session-backfill --rollback cannot be combined with input, range, or --apply options.",
    );
  }
}

export type SessionBackfillDay = {
  day: string;
  candidateCount: number;
  topCandidates: string[];
};

type SessionBackfillBatchProgress = {
  batch: number;
  days: number;
  candidates: number;
  stagedEntries: number;
};

export type SessionBackfillResult = {
  agentId: string;
  workspaceDir: string;
  applied: boolean;
  days: SessionBackfillDay[];
  candidateCount: number;
  stagedEntries: number;
  legacyProgress?: Array<{ source: string; firstLine: number; count: number }>;
  batchCount?: number;
  batches?: SessionBackfillBatchProgress[];
  rollback?: {
    removedStagedEntries: number;
  };
};

type SessionBackfillContinuation = {
  advanced: boolean;
  hasMore: boolean;
};

export type SessionBackfillExecution = {
  result: SessionBackfillResult;
  continuation: SessionBackfillContinuation;
};

export function sessionBackfillCliJson(result: SessionBackfillResult) {
  return {
    ...result,
    rem: false,
    writtenDiaryEntries: 0,
    replacedDiaryEntries: 0,
    ...(result.rollback ? { rollback: { ...result.rollback, removedDiaryEntries: 0 } } : {}),
  };
}
