import { resolveTimeoutMs } from "../../../config/timeout-defaults.js";
import {
  getAgentRunContext,
  getAgentRunLifecycleGeneration,
  hasLiveAgentRunContext,
} from "../../../infra/agent-run-registry.js";
import { ownsSwarmRunReservation } from "../swarm/swarm-scheduler.js";
import { hasSubagentKill } from "./subagent-control-kill-intent.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import {
  getSubagentRunRuntimeKey,
  isSameSubagentRunOwner,
  type SubagentRunIdentity,
} from "./subagent-run-generation.js";
import { resolveSubagentRunDurationMs } from "./subagent-run-timeout.js";
import { getSubagentSessionStartedAt } from "./subagent-session-metrics.js";

type SubagentRunLivenessRecord = Pick<
  SubagentRunRecord,
  "createdAt" | "sessionStartedAt" | "runTimeoutSeconds"
> & {
  execution: Pick<SubagentRunRecord["execution"], "startedAt" | "endedAt">;
};

export function isSubagentRunLive(
  entry:
    | (SubagentRunIdentity & { execution: Pick<SubagentRunRecord["execution"], "endedAt"> })
    | null
    | undefined,
): boolean {
  if (!entry || typeof entry.execution.endedAt === "number") {
    return false;
  }
  const current = subagentRuns.get(entry.runId);
  return Boolean(
    current &&
    typeof current.execution.endedAt !== "number" &&
    isSameSubagentRunOwner(current, entry) &&
    hasLiveAgentRunContext(entry.runId),
  );
}

export function isSubagentRunAwaitingStart(entry: SubagentRunRecord): boolean {
  const context = getAgentRunContext(entry.runId);
  return Boolean(
    context &&
    context.lifecycleGeneration === getAgentRunLifecycleGeneration() &&
    context.lifecycleStartedAt === undefined &&
    !entry.collect &&
    !hasSubagentKill(entry) &&
    typeof entry.execution.endedAt !== "number",
  );
}

export function isSubagentRunQueued(entry: SubagentRunIdentity | null | undefined): boolean {
  const current = entry ? subagentRuns.get(entry.runId) : undefined;
  return Boolean(
    current &&
    current.collect &&
    current.execution.status === "queued" &&
    isSameSubagentRunOwner(current, entry) &&
    ownsSwarmRunReservation(
      current.schedulerSlotId ?? current.runId,
      getSubagentRunRuntimeKey(current),
    ),
  );
}

const STALE_UNENDED_SUBAGENT_RUN_MS = 2 * 60 * 60 * 1_000;
export const RECENT_ENDED_SUBAGENT_CHILD_SESSION_MS = 30 * 60 * 1_000;
const EXPLICIT_TIMEOUT_STALE_GRACE_MS = 60_000;
const MIN_REALISTIC_RUN_TIMESTAMP_MS = Date.UTC(2020, 0, 1);

export function hasSubagentRunEnded<T extends { execution: { endedAt?: number } }>(
  entry: T,
): entry is T & { execution: T["execution"] & { endedAt: number } } {
  return typeof entry.execution.endedAt === "number" && Number.isFinite(entry.execution.endedAt);
}

export function isYieldedSubagentRun(entry: SubagentRunRecord): boolean {
  return (
    isSubagentPausedByYield(entry) &&
    !hasSubagentKill(entry) &&
    entry.suppressAnnounceReason !== "killed" &&
    entry.endedReason !== "subagent-killed"
  );
}

export function isRequesterSettleMemberReady(entry: SubagentRunRecord): boolean {
  return (
    entry.execution.status !== "running" &&
    !isSubagentPausedByYield(entry) &&
    hasSubagentRunEnded(entry)
  );
}

export function getSubagentRunStaleAt(entry: SubagentRunLivenessRecord): number {
  if (hasSubagentRunEnded(entry)) {
    return Infinity;
  }
  const startedAt = getSubagentSessionStartedAt(entry) ?? entry.createdAt;
  if (
    typeof startedAt !== "number" ||
    !Number.isFinite(startedAt) ||
    startedAt < MIN_REALISTIC_RUN_TIMESTAMP_MS
  ) {
    return Infinity;
  }
  const durationMs = resolveSubagentRunDurationMs(entry.runTimeoutSeconds);
  const cutoffMs =
    durationMs === undefined
      ? STALE_UNENDED_SUBAGENT_RUN_MS
      : Math.max(
          STALE_UNENDED_SUBAGENT_RUN_MS,
          durationMs +
            resolveTimeoutMs(
              "agents.explicit-timeout-stale-grace",
              EXPLICIT_TIMEOUT_STALE_GRACE_MS,
            ),
        );
  return startedAt + cutoffMs;
}

function isStaleUnendedSubagentRun(entry: SubagentRunLivenessRecord, now = Date.now()): boolean {
  return now > getSubagentRunStaleAt(entry);
}

export function isRetainedUnendedSubagentRun(
  entry: SubagentRunLivenessRecord & { runId: string },
  now = Date.now(),
): boolean {
  return (
    !hasSubagentRunEnded(entry) &&
    (isSubagentRunLive(entry) ||
      isSubagentRunQueued(entry) ||
      !isStaleUnendedSubagentRun(entry, now))
  );
}

export function shouldKeepSubagentRunChildLink(
  entry: SubagentRunLivenessRecord & { runId: string },
  options?: {
    activeDescendants?: number;
    now?: number;
  },
): boolean {
  const now = options?.now ?? Date.now();
  return (
    isRetainedUnendedSubagentRun(entry, now) ||
    (options?.activeDescendants ?? 0) > 0 ||
    (hasSubagentRunEnded(entry) &&
      now - entry.execution.endedAt <= RECENT_ENDED_SUBAGENT_CHILD_SESSION_MS)
  );
}
