import { hasExecYieldWake } from "../agents/bash-tools.exec-notify.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import {
  resolveSessionYieldedRequesterRunId,
  resolveSessionYieldWait,
} from "../agents/subagents/registry/subagent-registry-read.js";
import {
  isRestartResumeEntryOutOfScope,
  restartResumeMarkerMatchesRun,
} from "../config/sessions/session-restart-resume-scope.js";
import { SessionTranscriptWriterClaimReboundError } from "../config/sessions/session-transcript-writer-claim-error.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import { getAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import { hasAgentRunContextExecutionOwner } from "../infra/agent-run-registry.js";
import { throwCollectedErrors } from "../infra/error-graph-internal.js";
import { chatRef } from "../sessions/chat-ref.js";
import { shouldWake } from "../sessions/owed.js";
import { hasSessionControllerQueuedWork } from "../sessions/session-controller.context.js";
import { isSessionControllerWorkActive } from "../sessions/session-controller.lifecycle-observation.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import { hasRetainedSessionContinuation } from "./session-continuation-lifetime.js";
import { recordUnreachableYieldFailure } from "./session-restart-resume-failure.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import type { SessionRowProjection } from "./session-row-projection.js";

type ParkedSelection = { keys?: ReadonlySet<string> };
const parkedByProjection = new WeakMap<SessionRowProjection, ParkedSelection>();

function parkedSelection(projection: SessionRowProjection): ParkedSelection {
  const existing = parkedByProjection.get(projection);
  if (existing) {
    return existing;
  }
  const selection: ParkedSelection = {};
  projection.onSelectionChange((change) => {
    if (!selection.keys) {
      return;
    }
    if (
      change.kind === "reset" ||
      selection.keys.has(change.key) !==
        Boolean(change.row && isParkedSessionYield(change.row.entry))
    ) {
      selection.keys = undefined;
    }
  });
  parkedByProjection.set(projection, selection);
  return selection;
}

export async function sweepUnreachableSessionYields(
  resolveGatewayContext: GatewayContextResolver,
  signal: AbortSignal,
): Promise<void> {
  const projection = getSessionRowProjection(resolveGatewayContext());
  if (!projection) {
    return;
  }
  await projection.prepareSelection({ metadataOnly: true, includeCatalog: false });
  signal.throwIfAborted();
  const revision = projection.sharingRevision;
  const selection = parkedSelection(projection);
  const knownKeys = revision && selection.keys;
  const candidates = projection.selectEntries(
    { sortBy: null, candidateSessionIdsOrKeys: knownKeys },
    true,
  );
  const discoveredKeys = revision && !knownKeys ? new Set<string>() : undefined;
  const conflicts: SessionTranscriptWriterClaimReboundError[] = [];
  for (const { key: sessionKey, agentId, entry, storeTarget } of candidates) {
    signal.throwIfAborted();
    if (!isParkedSessionYield(entry)) {
      continue;
    }
    discoveredKeys?.add(sessionKey);
    if (
      hasAgentRunContextExecutionOwner(entry.lifecycleRunId!) ||
      isSessionControllerWorkActive(
        storeTarget.storePath,
        [sessionKey, entry.sessionId],
        agentId,
      ) ||
      hasSessionControllerQueuedWork(
        storeTarget.storePath,
        [sessionKey, entry.sessionId],
        agentId,
      ) ||
      hasRetainedSessionContinuation(sessionKey, agentId, resolveGatewayContext) ||
      hasExecYieldWake({ sessionKey, agentId }) ||
      resolveSessionYieldWait(sessionKey, entry, agentId) !== "unreachable" ||
      isAwaitingRestartRecovery(entry) ||
      (await shouldWake(chatRef({ agentId, storePath: storeTarget.storePath, sessionKey })))
    ) {
      continue;
    }
    try {
      await recordUnreachableYieldFailure({ sessionKey, agentId, entry, signal });
    } catch (error) {
      if (!(error instanceof SessionTranscriptWriterClaimReboundError)) {
        throw error;
      }
      conflicts.push(error);
    }
  }
  if (revision && discoveredKeys && projection.sharingRevision === revision) {
    selection.keys = discoveredKeys;
  }
  throwCollectedErrors(conflicts, "Writers changed while settling parked sessions");
}

function isParkedSessionYield(entry: InternalSessionEntry): boolean {
  return (
    entry.archivedAt === undefined &&
    !entry.incognito &&
    resolveSessionYieldedRequesterRunId(entry) !== undefined
  );
}

function isAwaitingRestartRecovery(entry: InternalSessionEntry): boolean {
  const marker = entry.resumeAfterRestart;
  if (
    marker &&
    !isRestartResumeEntryOutOfScope(entry) &&
    restartResumeMarkerMatchesRun(marker, entry.lifecycleRunId)
  ) {
    return true;
  }
  const run = subagentRuns.get(entry.lifecycleRunId!);
  return (
    run?.expectsCompletionMessage === true &&
    subagentRuns.isCompletionAuthorityRetired(run) &&
    run.execution.lifecycleGeneration !== getAgentEventLifecycleGeneration()
  );
}
