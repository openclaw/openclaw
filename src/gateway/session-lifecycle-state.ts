import { normalizeOptionalString as normalizeLifecycleRunId } from "@openclaw/normalization-core/string-coerce";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { isVisibleSpawnedSession } from "../agents/subagents/spawn/subagent-capabilities.js";
import { getRuntimeConfig } from "../config/io.js";
import { applySessionEntryTargetOperation } from "../config/sessions/session-accessor.sqlite-entry.js";
import { hasAdmittedRestartSource } from "../config/sessions/session-restart-resume-scope.js";
import {
  matchesProviderReviewWriter,
  resolveLifecyclePhase,
  type LifecycleEventLike,
  type LifecyclePhase,
  type SessionLifecyclePatchEffects,
  type SessionLifecyclePatchInput,
} from "../config/sessions/session-run-lifecycle-projection.js";
import { composeSessionSourceAssertion } from "../config/sessions/session-source-authority.js";
import { withOwnedSessionTranscriptWrites } from "../config/sessions/transcript-write-context.js";
import { isTerminalSessionStatus } from "../config/sessions/types.js";
import { getAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import { getAgentRunContext, isCronOwnedRestartRun } from "../infra/agent-run-registry.js";
import { getGatewayRestartDrainSignal } from "../process/gateway-work-admission.js";
import { readAgentRunProviderReview } from "../sessions/provider-review-terminal.js";
import { readReplyOperationAcceptedUserReply } from "../sessions/reply-operation-accepted-reply.js";
import {
  AgentDeletionPendingError,
  retainAgentDeletionTerminalWrite,
} from "../sessions/session-agent-work-admission.js";
import { findSessionControllerOperationByRunId } from "../sessions/session-controller.queries.js";
import { parseCronRunScopeSuffix } from "../sessions/session-key-utils.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { recordGatewaySessionRunFailure } from "../sessions/session-run-error.js";
import { runOutsideAsyncWorkScope, trackAsyncWork } from "../shared/async-work-scope.js";
import { isIncognitoSessionKey } from "../shared/incognito-session-key.js";
import { resolveLifecycleFailureSummary } from "./session-lifecycle-projection.js";
import {
  captureRunningLocalChat,
  captureSessionRestartOperatorSource,
} from "./session-restart-requester-source.js";
import { readVisibleSessionActivityAt } from "./session-row-transcript-backfill.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";

type LifecycleRestartCapture = Pick<
  SessionLifecyclePatchInput,
  "gatewayShutdown" | "restartOperatorSource" | "runningChat"
>;

type GatewaySessionLifecycleEventParams = {
  sessionKey: string;
  agentId?: string;
  clientRunId?: string;
  event: LifecycleEventLike & { preserveSessionActivity?: true };
  assertCommitAllowed?: () => void;
  recordFailureNotice?: false;
  onFailureNoticeRecorded?: () => void;
  expectedWriter?: {
    allowUnstartedFailure?: true;
    requireYielded?: true;
    runId: string;
    sessionId: string;
    lifecycleRevision?: string;
  };
};

export async function persistGatewaySessionLifecycleEvent(
  params: GatewaySessionLifecycleEventParams,
): Promise<void> {
  await runOutsideAsyncWorkScope(() => prepareGatewaySessionLifecycleEvent(params)());
}

/** Capture lookup custody before the lifecycle owner waits for an earlier event. */
export function prepareGatewaySessionLifecycleEvent(params: GatewaySessionLifecycleEventParams) {
  const phase = resolveLifecyclePhase(params.event);
  if (!phase) {
    return async () => {};
  }
  const runId = params.event.runId;
  const resumeOnShutdown =
    getGatewayRestartDrainSignal().aborted &&
    !(
      runId &&
      isCronOwnedRestartRun(getAgentRunContext(runId)) &&
      !readReplyOperationAcceptedUserReply(findSessionControllerOperationByRunId(runId))
    )
      ? true
      : undefined;
  const clientRunId = params.clientRunId ?? params.event.clientRunId;
  const operation =
    resumeOnShutdown || phase === "start"
      ? ((runId ? findSessionControllerOperationByRunId(runId) : undefined) ??
        (clientRunId ? findSessionControllerOperationByRunId(clientRunId) : undefined))
      : undefined;
  // The controller lookup selects one live operation; the lifecycle writer owns target checks.
  const restart: LifecycleRestartCapture = {
    gatewayShutdown: resumeOnShutdown,
    restartOperatorSource: resumeOnShutdown
      ? captureSessionRestartOperatorSource(operation)
      : undefined,
    runningChat:
      !resumeOnShutdown && phase === "start"
        ? captureRunningLocalChat(operation, params.sessionKey, params.event.sessionId)
        : undefined,
  };
  const prepared = loadGatewaySessionEntryReadOnlyInWorker({
    cfg: getRuntimeConfig(),
    key: params.sessionKey,
    excludeInternalEffects: true,
    ...(params.agentId ? { agentId: params.agentId } : {}),
  });
  // Queue waits must not leave an early read rejection unobserved.
  void prepared.catch(() => undefined);
  return async () => {
    const sessionEntry = await prepared;
    try {
      await persistPreparedGatewaySessionLifecycleEvent(params, phase, sessionEntry, restart);
    } catch (error) {
      // Drain settlement transfers the outcome to deletion, not to a successful write.
      if (
        phase === "start" ||
        !(error instanceof AgentDeletionPendingError) ||
        !retainAgentDeletionTerminalWrite(
          { agentId: sessionEntry.agentId },
          {
            target: sessionEntry.capturedReadSource ?? {
              agentId: sessionEntry.agentId,
              path: sessionEntry.storePath,
            },
            // The run has drained. Deletion now owns replay of this captured outcome.
            persist: (assertCommitAllowed) =>
              persistPreparedGatewaySessionLifecycleEvent(
                { ...params, assertCommitAllowed },
                phase,
                sessionEntry,
                restart,
              ),
          },
        )
      ) {
        throw error;
      }
    }
  };
}

async function persistPreparedGatewaySessionLifecycleEvent(
  params: GatewaySessionLifecycleEventParams,
  phase: LifecyclePhase,
  sessionEntry: Awaited<ReturnType<typeof loadGatewaySessionEntryReadOnlyInWorker>>,
  restart: LifecycleRestartCapture,
): Promise<void> {
  if (!sessionEntry.entry) {
    return;
  }
  const startedRunId = phase === "start" ? normalizeLifecycleRunId(params.event.runId) : undefined;
  if (
    startedRunId &&
    (!restart.runningChat ||
      hasAdmittedRestartSource(sessionEntry.entry.resumeAfterRestart, startedRunId)) &&
    sessionEntry.entry.lifecycleRunId === startedRunId &&
    sessionEntry.entry.status === undefined &&
    sessionEntry.entry.endedAt === undefined &&
    sessionEntry.entry.abortedLastRun !== true
  ) {
    // Fresh plain-input admission already committed the marker. Live events carry backend
    // timing until settlement persists it; yielded runs still need a resume write.
    return;
  }
  const lifecycleRevision = sessionEntry.entry.lifecycleRevision;
  // Incognito keeps its existing native lifecycle writer. The runtime's private fact
  // joins that same entry update; public event data cannot introduce a review pause.
  const terminalReview =
    (phase === "error" || (phase === "end" && params.event.data?.stopReason === "error")) &&
    isIncognitoSessionKey(sessionEntry.canonicalKey) &&
    params.event.runId
      ? readAgentRunProviderReview(params.event.runId)
      : undefined;
  const providerReview =
    terminalReview &&
    terminalReview.target.sessionKey === sessionEntry.canonicalKey &&
    terminalReview.target.storePath === sessionEntry.storePath &&
    terminalReview.target.sessionId === params.event.sessionId &&
    terminalReview.review.runId === params.event.runId &&
    terminalReview.lifecycleGeneration === params.event.lifecycleGeneration &&
    params.event.ts >= terminalReview.capturedAtMs &&
    (terminalReview.lifecycleStartedAt === undefined ||
      terminalReview.lifecycleStartedAt === params.event.data?.startedAt) &&
    matchesProviderReviewWriter(sessionEntry.entry, terminalReview)
      ? terminalReview
      : undefined;
  // Incognito transcripts stay in the Gateway process; the agent database has no row to read.
  const visibleActivityAt =
    phase === "start" || isIncognitoSessionKey(sessionEntry.canonicalKey)
      ? undefined
      : await readVisibleSessionActivityAt({
          agentId: sessionEntry.agentId,
          storePath: sessionEntry.storePath,
          sessionKey: sessionEntry.canonicalKey,
          sessionId: sessionEntry.entry.sessionId,
          sessionEntry: sessionEntry.entry,
        });
  let effects: SessionLifecyclePatchEffects | undefined;
  const persisted = await applySessionEntryTargetOperation(
    {
      agentId: sessionEntry.agentId,
      storePath: sessionEntry.storePath,
      readSource: sessionEntry.capturedReadSource,
      target: {
        canonicalKey: sessionEntry.canonicalKey,
        storeKeys: sessionEntry.storeKeys,
      },
    },
    {
      kind: "lifecycle",
      lifecycle: {
        // Runtime event metadata includes non-enumerable generation and host-only callbacks.
        event: {
          ts: params.event.ts,
          sessionId: params.event.sessionId,
          runId: params.event.runId,
          clientRunId: params.clientRunId ?? params.event.clientRunId,
          lifecycleGeneration: params.event.lifecycleGeneration,
          contextClaimId: params.event.contextClaimId,
          data: params.event.data,
        },
        currentLifecycleGeneration: getAgentEventLifecycleGeneration(),
        lastRunError: resolveLifecycleFailureSummary(params.event),
        canonicalKey: sessionEntry.canonicalKey,
        lifecycleRevision,
        exactCronRun: parseCronRunScopeSuffix(sessionEntry.canonicalKey).runId !== undefined,
        ...restart,
        ...(restart.runningChat &&
          isVisibleSpawnedSession(sessionEntry.canonicalKey, { entry: sessionEntry.entry }) && {
            runningChat: { ...restart.runningChat, directChat: true },
          }),
        visibleActivityAt,
        expectedWriter: params.expectedWriter,
        providerReview: providerReview
          ? {
              target: providerReview.target,
              expectedWriterRunId: providerReview.expectedWriterRunId,
              review: providerReview.review,
            }
          : undefined,
      },
    },
    {
      preserveActivity: params.event.preserveSessionActivity,
      skipMaintenance: true,
      takeCacheOwnership: true,
      requireWriteSuccess: true,
      workerGuard: {
        source: composeSessionSourceAssertion([
          params.assertCommitAllowed,
          providerReview?.assertCurrent,
        ]),
      },
      ...(providerReview ? { providerReviewMutation: true } : {}),
      onCommitted: (entry, _predicate, lifecycleEffects) => {
        effects = lifecycleEffects;
        if (isTerminalSessionStatus(entry.status) && entry.lastRunId) {
          subagentRuns.recordRequesterCompletion(
            sessionEntry.canonicalKey,
            sessionEntry.agentId,
            entry.lastRunId,
          );
        }
        sessionChanges.emit({
          sessionKey: sessionEntry.canonicalKey,
          agentId: sessionEntry.agentId,
          storePath: sessionEntry.storePath,
          // The writer already published stored facts; this adapter only projects run state.
          scope: "runtime",
          facts: { kind: "unchanged" },
        });
      },
    },
  );
  const { failedRun } = effects ?? {};
  if (persisted && failedRun && params.recordFailureNotice !== false) {
    const {
      runId,
      error,
      errorKind,
      suppressErrorNotice,
      notice,
      desktopNotice,
      summaryAsTitle,
      errorObservation,
    } = failedRun;
    // Only accepted errors pay for branch navigation; assistant detection and
    // report deduplication share the appender's authoritative write snapshot.
    const receipt = {
      target: {
        agentId: sessionEntry.agentId,
        storePath: sessionEntry.storePath,
        sessionKey: sessionEntry.canonicalKey,
        sessionId: persisted.sessionId,
        expectedLifecycleRevision: persisted.lifecycleRevision,
        expectedWriterRunId: persisted.activeWriterRunId,
      },
      runId,
      error,
      errorKind,
      suppressErrorNotice,
      notice,
      desktopNotice,
      summaryAsTitle,
      errorObservation,
      assertCommitAllowed: params.assertCommitAllowed,
    };
    // An accepted terminal owns its receipt, independently of an ambient requester turn.
    await withOwnedSessionTranscriptWrites(
      {
        sessionTarget: receipt.target,
        assertCommitAllowed: params.assertCommitAllowed,
        withTranscriptWrite: trackAsyncWork,
      },
      () => recordGatewaySessionRunFailure(receipt),
    );
    params.onFailureNoticeRecorded?.();
  }
}
