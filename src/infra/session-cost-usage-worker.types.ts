import type { ModelCostConfig } from "@openclaw/llm-core";
import type { UserTurnTranscriptAdmissionReceipt } from "../sessions/user-turn-transcript.types.js";
import type { UsageCreatorModelVerification } from "../shared/usage-creator-model.js";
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
import type {
  CostUsageSummary,
  SessionCostSummary,
  SessionLogEntry,
  SessionUsageTimeSeries,
  UsageCacheStatus,
  UsageCostTranscriptFile,
  UsageDailyBucket,
  UsageModelMode,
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
  | ({
      kind: "summary";
      pricingFingerprint: string;
      recheckArchives?: string[];
    } & UsageCostWorkerRange)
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
      modelMode?: UsageModelMode;
      verifyCreatorModel?: UsageCreatorModelVerification;
      dayBucket: UsageDailyBucket;
    }
  | ({
      kind: "overview";
      pricingFingerprint: string;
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
      background?: true;
      maxFiles?: number;
      sessionsDir?: string;
      sessionFiles?: string[];
      deferredArchives?: ReadonlyMap<string, string>;
      startMs?: number;
      rebuildRows?: SessionCostUsageRollupRow[];
      forkRecount?: string[];
    };

export type UsageCostWorkerInput = {
  kind: "usage-cost";
  location: UsageCostWorkerLocation;
  databases: UsageCostWorkerDatabase[];
  stores: Array<{ agentId: string; storePath: string; database: UsageCostWorkerDatabase }>;
  archiveStorePaths: string[];
  operation: UsageCostWorkerOperation;
};

export type UsageCostPendingFile = {
  sessionFile: string;
  rollupId: string;
  sourcePath?: string;
  reselected?: boolean;
};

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
      archiveCoverageLost?: boolean;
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
      missingSessionIndexes?: number[];
    }
  | {
      kind: "overview";
      batch: UsageOverviewBatch;
      computing: boolean[];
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
      archiveSources?: Map<string, string>;
      archiveSessionIds?: Map<string, string>;
      missingArchivePaths?: Map<string, string | undefined>;
      disappearedDuringScan?: string[];
      forkRecount?: string[];
      unreadableSelectors?: string[];
      unreadableFiles?: Array<{ sessionFile: string; message: string }>;
    };

export type UsageCostWorkerFailure = {
  message: string;
  error?: OpenClawStateWorkerErrorPayload;
};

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
  usage?: Pick<
    SessionUsageRowsWrite,
    "pricingFingerprint" | "facts" | "untimestamped" | "tailCosts"
  >;
  recount?: true;
};

type UsageCostPruneRow = {
  key: string;
  value: Uint8Array<ArrayBuffer>;
  updatedAt: number;
};

export type UsageCostWorkerHostEffects = {
  "refresh-session": { input: { sessionFile: string; sourcePath?: string }; output: void };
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
      forkRecountCompletedAt?: number;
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
