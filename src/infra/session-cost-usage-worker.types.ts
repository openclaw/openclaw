import type { ModelCostConfig } from "@openclaw/llm-core";
import type { UserTurnTranscriptAdmissionReceipt } from "../sessions/user-turn-transcript.types.js";
import type { OpenClawStateWorkerErrorPayload } from "../state/openclaw-state-worker-error.js";
import type { SessionCostUsageRollupRow } from "./session-cost-usage-cache.kernel.js";
import type { UsageTimeFilter } from "./session-cost-usage-details.js";
import type {
  UsageLatencyOperation,
  UsageLatencyResult,
} from "./session-cost-usage-latency.worker.js";
import type { UsageOverviewBatch } from "./session-cost-usage-overview-batch.js";
import type {
  UsageOverviewSqlOperation,
  UsageOverviewSqlResult,
} from "./session-cost-usage-overview-sql.worker.js";
import type { SessionUsageRowsWrite } from "./session-cost-usage-partitions.worker.js";
import type { UsageCostQuarterBackfillRow } from "./session-cost-usage-quarters.worker.js";
import type { SessionUsageRows } from "./session-cost-usage-rows.js";
import type {
  CostUsageSummary,
  SessionCostSummary,
  SessionLogEntry,
  SessionUsageTimeSeries,
  UsageCacheStatus,
  UsageCostTranscriptFile,
  UsageDailyBucket,
} from "./session-cost-usage.types.js";
import type { DatabaseFileIdentity } from "./sqlite-worker-identity.js";
import type { WorkerTaskOptions } from "./worker-task-pool.types.js";

export type SessionCostUsageWorkerOptions = Pick<
  WorkerTaskOptions<UsageCostWorkerInput>,
  "signal" | "onRequest" | "inputBytes" | "timeoutMs" | "transferList" | "onInputConsumed"
> & { beforeDispatch?: () => void };

export type SessionCostUsageWorkerScope = {
  assertCurrent: () => void;
  run: (
    input: UsageCostWorkerInput,
    options: SessionCostUsageWorkerOptions,
  ) => Promise<UsageCostWorkerResult>;
  /** Register before acquisition can wait; a failed cleanup stays owned for close retry. */
  retainCleanup: (close: () => Promise<void>) => () => void;
};

export type UsageCostWorkerDatabase = { agentId: string; path: string };

export type UsageCostWorkerLocation = {
  agentId: string;
  databasePath: string;
  storePath: string;
  env: NodeJS.ProcessEnv;
};

type UsageCostWorkerRange = {
  startMs: number;
  endMs: number;
  dayBucket: UsageDailyBucket;
};

export type UsageCostWorkerSession = {
  sessionId?: string;
  sessionFile: string;
};

/** A SQLite transcript as `[stores index, session id]`, so worker inputs name each store once. */
export type UsageCostOverviewInstance = UsageCostWorkerSession | [store: number, sessionId: string];

export type UsageDetailOperation = {
  sessionId?: string;
  sessionFile: string;
  admission?: UserTurnTranscriptAdmissionReceipt;
  expectedIdentity?: DatabaseFileIdentity;
} & (
  | { kind: "logs"; limit: number }
  | { kind: "timeseries"; maxPoints: number; filter?: UsageTimeFilter }
);

export type UsageCostWorkerOperation =
  | {
      kind: "inventory";
      minMtimeMs?: number;
    }
  | ({ kind: "summary"; pricingFingerprint: string } & UsageCostWorkerRange)
  | {
      kind: "sessions";
      pricingFingerprint: string;
      sessions: Array<{
        sessionId?: string;
        sessionFile: string;
      }>;
      startMs?: number;
      endMs?: number;
      includeUntimestamped?: boolean;
      reportBudgetBytes?: number;
      dayBucket: UsageDailyBucket;
    }
  | ({
      kind: "overview";
      pricingFingerprint: string;
      /** Each family folds its instances into one row, in this order. */
      families: Array<UsageCostOverviewInstance[]>;
      stores: Array<{ agentId: string; storePath: string }>;
      includeUntimestamped?: boolean;
    } & UsageCostWorkerRange)
  | UsageOverviewSqlOperation
  | UsageLatencyOperation
  | UsageDetailOperation
  | {
      kind: "refresh";
      pricingFingerprint: string;
      /** The publication queue, never a direct caller awaiting a refresh. */
      background?: true;
      maxFiles?: number;
      sessionsDir?: string;
      sessionFiles?: string[];
      startMs?: number;
      rebuildRows?: SessionCostUsageRollupRow[];
    };

export type UsageCostWorkerInput = {
  kind: "usage-cost";
  location: UsageCostWorkerLocation;
  databases: UsageCostWorkerDatabase[];
  /** Logical selectors and their physical owners captured before acquiring custody. */
  stores: Array<{ agentId: string; storePath: string; database: UsageCostWorkerDatabase }>;
  /** Archive metadata discovery shares the roster captured before database custody. */
  archiveStorePaths: string[];
  operation: UsageCostWorkerOperation;
};

export type UsageCostPendingFile = { sessionFile: string; rollupId: string };

export type UsageCostWorkerResult =
  | {
      kind: "inventory";
      files: Array<Pick<UsageCostTranscriptFile, "kind" | "sourcePath" | "sessionId" | "mtimeMs">>;
    }
  | UsageOverviewSqlResult
  | UsageLatencyResult
  | { kind: "logs"; logs: SessionLogEntry[] }
  | { kind: "timeseries"; timeseries: SessionUsageTimeSeries }
  | {
      kind: "summary";
      summary: CostUsageSummary;
      /** Sessions to refresh before the summary is current; private sessions report none. */
      staleSessionFiles: string[];
      invalidRows: SessionCostUsageRollupRow[];
    }
  | {
      kind: "sessions";
      summaries: Array<SessionCostSummary | null>;
      cacheStatus: UsageCacheStatus;
      staleSessionFiles: string[];
      invalidRows: SessionCostUsageRollupRow[];
      remainingReportBytes?: number;
    }
  | {
      kind: "overview";
      /** One packed row per requested family, in order. */
      batch: UsageOverviewBatch;
      /** Families with an instance whose usage is not summarized yet. */
      computing: boolean[];
      /** Instances whose quarter rows are not written yet (refresh or upgrade backfill). */
      summarizing: number;
      cacheStatus: UsageCacheStatus;
      staleSessionFiles: string[];
      invalidRows: SessionCostUsageRollupRow[];
    }
  | {
      kind: "refresh";
      changed: boolean;
      remainingFiles?: UsageCostPendingFile[];
      missingTranscripts?: string[];
      disappearedDuringScan?: string[];
      /** Archives that cannot be decoded; their last rollup is kept and the batch completes. */
      unreadableFiles?: Array<{ sessionFile: string; message: string }>;
    };

export type UsageCostWorkerFailure = {
  message: string;
  error?: OpenClawStateWorkerErrorPayload;
};

/** Retain the domain failure while the pool proves native retirement. */
export class UsageCostWorkerReplyError extends Error {
  constructor(readonly failure: UsageCostWorkerFailure) {
    super(failure.message);
    this.name = "UsageCostWorkerReplyError";
  }
}

export type UsageCostWorkerReply =
  | { ok: true; value: UsageCostWorkerResult; closedDatabases: UsageCostWorkerDatabase[] }
  | { ok: false; error: UsageCostWorkerFailure };

type UsageCostPreparedRollup = {
  key: string;
  sourcePath?: string;
  value: Uint8Array;
  blob: Uint8Array;
  updatedAt: number;
  partitions?: import("./session-cost-usage-partitions.js").UsageCostPartition[];
  removedDates?: string[];
  replacePartitions?: boolean;
  usage?: { pricingFingerprint: string; facts: string; untimestamped: SessionUsageRows };
};

type UsageCostPruneRow = {
  key: string;
  value: Uint8Array<ArrayBuffer>;
  updatedAt: number;
};

export type UsageCostWorkerHostEffects = {
  "refresh-session": { input: { sessionFile: string }; output: void };
  pricing: {
    input: Array<{ provider?: string; model?: string }>;
    output: Array<ModelCostConfig | undefined>;
  };
  "prune-rows": { input: UsageCostPruneRow[]; output: void };
  write: { input: UsageCostPreparedRollup[]; output: boolean };
  "write-quarters": {
    input: {
      quarters: UsageCostQuarterBackfillRow[];
      usage: SessionUsageRowsWrite[];
    };
    output: boolean;
  };
};

export type UsageCostWorkerHostRequest = {
  [Kind in keyof UsageCostWorkerHostEffects]: {
    kind: Kind;
    input: UsageCostWorkerHostEffects[Kind]["input"];
  };
}[keyof UsageCostWorkerHostEffects];
