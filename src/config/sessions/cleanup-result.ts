import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { formatErrorMessage } from "../../infra/errors.js";
import type {
  SessionDiskBudgetSweepResult,
  SessionUnreferencedArtifactSweepResult,
} from "./disk-budget.types.js";
import { resolveSqliteTargetFromSessionStorePath } from "./session-sqlite-target.js";
import type { ResolvedSessionMaintenanceConfig } from "./store-maintenance.js";
import type { SessionStoreTarget } from "./targets.js";

export type SessionCleanupSummary = {
  agentId: string;
  storePath: string;
  mode: ResolvedSessionMaintenanceConfig["mode"];
  dryRun: boolean;
  beforeCount: number;
  afterCount: number;
  missing: number;
  dmScopeRetired: number;
  modelRunPruned: number;
  archived?: number;
  capArchived?: number;
  pruned: number;
  capped: number;
  unreferencedArtifacts: SessionUnreferencedArtifactSweepResult;
  diskBudget: SessionDiskBudgetSweepResult | null;
  wouldMutate: boolean;
  applied?: true;
  appliedCount?: number;
};

export type SessionsCleanupFailure = {
  target: SessionStoreTarget;
  summary?: SessionCleanupSummary;
  message: string;
  lifecycleCommitted: boolean;
};

export function createSessionsCleanupFailure(
  target: SessionStoreTarget,
  cause: unknown,
  lifecycleCommitted: boolean,
): SessionsCleanupFailure {
  return {
    target,
    message: `Session cleanup failed for agent '${target.agentId}': ${formatErrorMessage(cause)}`,
    lifecycleCommitted,
  };
}

export class SessionsCleanupFailureError extends Error {
  constructor(
    readonly failure: SessionsCleanupFailure,
    cause: unknown,
  ) {
    super(failure.message, { cause });
    this.name = "SessionsCleanupFailureError";
  }
}

type SessionsCleanupPartialErrorDetail = {
  failingAgentId: string;
  summary?: SessionCleanupSummary;
  failingStorePath: string;
  message: string;
  lifecycleCommitted: boolean;
};

type SessionsCleanupAggregateResult = {
  allAgents: true;
  mode: ResolvedSessionMaintenanceConfig["mode"];
  dryRun: boolean;
  stores: SessionCleanupSummary[];
};

type SessionsCleanupPartialResult = SessionsCleanupAggregateResult & {
  partialError: SessionsCleanupPartialErrorDetail;
};

export type SessionsCleanupResult =
  | SessionCleanupSummary
  | (SessionsCleanupAggregateResult & { partialError?: never })
  | SessionsCleanupPartialResult;

function serializeSummary(summary: SessionCleanupSummary): SessionCleanupSummary {
  const { path } = resolveSqliteTargetFromSessionStorePath(summary.storePath, {
    agentId: summary.agentId,
  });
  return { ...summary, storePath: path };
}

export function serializeSessionCleanupResult(params: {
  mode: ResolvedSessionMaintenanceConfig["mode"];
  dryRun: boolean;
  summaries: SessionCleanupSummary[];
  failure?: SessionsCleanupFailure;
}): SessionsCleanupResult {
  const summaries = params.summaries.map(serializeSummary);
  const [summary] = summaries;
  if (summary && summaries.length === 1 && !params.failure) {
    return summary;
  }
  return {
    allAgents: true,
    mode: params.mode,
    dryRun: params.dryRun,
    stores: summaries,
    ...(params.failure
      ? {
          partialError: {
            failingAgentId: params.failure.target.agentId,
            ...(params.failure.summary
              ? { summary: serializeSummary(params.failure.summary) }
              : {}),
            failingStorePath: resolveSqliteTargetFromSessionStorePath(
              params.failure.target.storePath,
              { agentId: params.failure.target.agentId },
            ).path,
            message: params.failure.message,
            lifecycleCommitted: params.failure.lifecycleCommitted,
          },
        }
      : {}),
  };
}

function isSessionCleanupSummary(value: unknown): value is SessionCleanupSummary {
  if (!isRecord(value) || !isRecord(value.unreferencedArtifacts)) {
    return false;
  }
  return (
    typeof value.agentId === "string" &&
    typeof value.storePath === "string" &&
    (value.mode === "enforce" || value.mode === "warn") &&
    typeof value.dryRun === "boolean" &&
    typeof value.beforeCount === "number" &&
    typeof value.afterCount === "number" &&
    typeof value.missing === "number" &&
    typeof value.dmScopeRetired === "number" &&
    typeof value.modelRunPruned === "number" &&
    (value.archived === undefined || typeof value.archived === "number") &&
    (value.capArchived === undefined || typeof value.capArchived === "number") &&
    typeof value.pruned === "number" &&
    typeof value.capped === "number" &&
    typeof value.unreferencedArtifacts.removedFiles === "number" &&
    (value.diskBudget === null || isRecord(value.diskBudget)) &&
    typeof value.wouldMutate === "boolean" &&
    (value.applied === undefined || value.applied === true) &&
    (value.appliedCount === undefined || typeof value.appliedCount === "number")
  );
}

export function isSessionsCleanupPartialResult(
  value: unknown,
): value is SessionsCleanupPartialResult {
  if (!isRecord(value) || !isRecord(value.partialError)) {
    return false;
  }
  return (
    value.allAgents === true &&
    (value.mode === "enforce" || value.mode === "warn") &&
    typeof value.dryRun === "boolean" &&
    Array.isArray(value.stores) &&
    value.stores.every(isSessionCleanupSummary) &&
    (value.partialError.summary === undefined ||
      isSessionCleanupSummary(value.partialError.summary)) &&
    typeof value.partialError.failingAgentId === "string" &&
    typeof value.partialError.failingStorePath === "string" &&
    typeof value.partialError.message === "string" &&
    typeof value.partialError.lifecycleCommitted === "boolean"
  );
}
