import { normalizeOptionalString as normalizeLifecycleRunId } from "@openclaw/normalization-core/string-coerce";
import { isDefinitiveRunLifecycle } from "../agents/agent-run-terminal-outcome.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { getRuntimeConfig } from "../config/io.js";
import { applySessionEntryTargetOperation } from "../config/sessions/session-accessor.sqlite-entry.js";
import { readSessionPendingInputReceiptsInWorker } from "../config/sessions/session-pending-input-receipts.js";
import {
  matchesProviderReviewWriter,
  resolveLifecyclePhase,
  resolveSessionLifecycleTerminal,
  type LifecycleEventLike,
  type LifecyclePhase,
  type SessionLifecyclePatchEffects,
} from "../config/sessions/session-run-lifecycle-projection.js";
import { composeSessionSourceAssertion } from "../config/sessions/session-source-authority.js";
import { runSessionReadWithCapacityWait } from "../config/sessions/session-transcript-worker-resources.js";
import { offerLaterSave } from "../config/sessions/storage-wait.js";
import { withOwnedSessionTranscriptWrites } from "../config/sessions/transcript-write-context.js";
import { isTerminalSessionStatus } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  assertAgentRunLifecycleGenerationCurrent,
  getAgentEventLifecycleGeneration,
} from "../infra/agent-events.js";
import { getAgentRunContext, isCronOwnedRestartRun } from "../infra/agent-run-registry.js";
import { getDatabaseEngineInput } from "../infra/database-engine/context.js";
import { measureDiagnosticsTimelineSpan } from "../infra/diagnostics-timeline.js";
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
import { isProviderErrorDetailsEnabled } from "../shared/provider-run-failure-presentation.js";
import { resolveLifecycleFailureSummary } from "./session-lifecycle-projection.js";
import { captureSessionRestartSource } from "./session-restart-requester-source.js";
import { readVisibleSessionActivityAt } from "./session-row-transcript-backfill.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";

type GatewaySessionLifecycleEventParams = {
  sessionKey: string;
  stopRequested?: boolean;
  agentId?: string;
  clientRunId?: string;
  event: LifecycleEventLike & { preserveSessionActivity?: true; controlUiVisible?: boolean };
  assertCommitAllowed?: () => void;
  expectedStart?: { at: number | undefined; runId: string | undefined };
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

const TERMINAL_LIFECYCLE_READ_CAPACITY_WAIT_MS = 30_000;

export async function persistGatewaySessionLifecycleEvent(
  params: GatewaySessionLifecycleEventParams,
): Promise<void> {
  await runOutsideAsyncWorkScope(() => prepareGatewaySessionLifecycleEvent(params)());
}

export function captureSessionLifecycleContext(
  params: GatewaySessionLifecycleEventParams,
  config = getRuntimeConfig(),
) {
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
  const operation = resumeOnShutdown
    ? ((runId ? findSessionControllerOperationByRunId(runId) : undefined) ??
      (clientRunId ? findSessionControllerOperationByRunId(clientRunId) : undefined))
    : undefined;
  const restartSource = captureSessionRestartSource(operation);
  return { config, resumeOnShutdown, restartSource } as const;
}

type LifecycleReadPriority = "stop" | AbortSignal | undefined;
type LifecycleReadOptions = { pointRead?: true; signal?: AbortSignal };

async function readForLifecycle<T>(
  priority: LifecycleReadPriority,
  phase: LifecyclePhase,
  read: (options: LifecycleReadOptions) => Promise<T>,
): Promise<T> {
  const attempt = (options: LifecycleReadOptions) =>
    phase === "start"
      ? read(options)
      : runSessionReadWithCapacityWait(
          () => read(options),
          TERMINAL_LIFECYCLE_READ_CAPACITY_WAIT_MS,
          options.signal,
        );
  if (priority !== "stop" && !priority?.aborted) {
    try {
      return await attempt({ signal: priority });
    } catch (error) {
      if (!priority?.aborted || error !== priority.reason) {
        throw error;
      }
    }
  }
  return attempt({ pointRead: true });
}

export function prepareGatewaySessionLifecycleEvent(
  params: GatewaySessionLifecycleEventParams,
  context = captureSessionLifecycleContext(params),
  promote?: AbortSignal,
) {
  const phase = resolveLifecyclePhase(params.event);
  if (!phase) {
    return async () => {};
  }
  const { config, resumeOnShutdown, restartSource } = context;
  const runId = params.event.runId;
  const priority = params.stopRequested ? "stop" : promote;
  const load = ({ pointRead, signal }: LifecycleReadOptions) =>
    loadGatewaySessionEntryReadOnlyInWorker({
      cfg: config,
      key: params.sessionKey,
      signal,
      pointRead,
      reuseAdmittedStore: pointRead,
      excludeInternalEffects: true,
      ...(params.agentId ? { agentId: params.agentId } : {}),
    });
  const prepared = measureDiagnosticsTimelineSpan(
    "gateway.session_lifecycle.read",
    () => readForLifecycle(priority, phase, load),
    { config, attributes: { runId: runId ?? null, phase }, omitErrorMessage: true },
  );
  void prepared.catch(() => undefined);
  return async () => {
    const sessionEntry = await prepared;
    const persist = (
      assertCommitAllowed = params.assertCommitAllowed,
      expectedStart?: { at: number | undefined; runId: string | undefined },
    ) =>
      persistPreparedGatewaySessionLifecycleEvent(
        { ...params, assertCommitAllowed, expectedStart },
        phase,
        sessionEntry,
        config,
        resumeOnShutdown,
        restartSource,
        priority,
      );
    try {
      await persist();
    } catch (error) {
      if (isDefinitiveRunLifecycle({ phase: params.event.data?.phase, data: params.event.data })) {
        const generation = params.event.lifecycleGeneration ?? getAgentEventLifecycleGeneration();
        const startedAt = sessionEntry.entry?.startedAt;
        offerLaterSave(error, JSON.stringify([sessionEntry.canonicalKey, runId, startedAt]), () =>
          persist(() => assertAgentRunLifecycleGenerationCurrent(generation), {
            at: startedAt,
            runId: sessionEntry.entry?.lifecycleRunId,
          }),
        );
      }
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
            persist,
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
  config: OpenClawConfig,
  resumeOnShutdown?: true,
  restartSource?: ReturnType<typeof captureSessionRestartSource>,
  priority?: LifecycleReadPriority,
): Promise<void> {
  const { entry: previousEntry } = sessionEntry;
  if (!previousEntry) {
    return;
  }
  const trace = {
    config,
    attributes: { runId: params.event.runId ?? null, phase },
    omitErrorMessage: true,
  };
  const startedRunId = phase === "start" ? normalizeLifecycleRunId(params.event.runId) : undefined;
  if (
    startedRunId &&
    previousEntry.lifecycleRunId === startedRunId &&
    previousEntry.status === undefined &&
    previousEntry.endedAt === undefined &&
    previousEntry.abortedLastRun !== true
  ) {
    return;
  }
  const lifecycleRevision = previousEntry.lifecycleRevision;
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
    matchesProviderReviewWriter(previousEntry, terminalReview)
      ? terminalReview
      : undefined;
  const stop =
    params.event.data?.stopReason === "rpc" &&
    resolveSessionLifecycleTerminal(params.event).status === "killed" &&
    !isIncognitoSessionKey(sessionEntry.canonicalKey) &&
    Boolean(getDatabaseEngineInput("agent"));
  const readActivity = () =>
    phase === "start" ||
    params.event.preserveSessionActivity ||
    isIncognitoSessionKey(sessionEntry.canonicalKey)
      ? undefined
      : measureDiagnosticsTimelineSpan(
          "gateway.session_lifecycle.activity_backfill",
          () =>
            readVisibleSessionActivityAt({
              agentId: sessionEntry.agentId,
              storePath: sessionEntry.storePath,
              sessionKey: sessionEntry.canonicalKey,
              sessionId: previousEntry.sessionId,
              sessionEntry: previousEntry,
            }),
          trace,
        );
  const visibleActivityAt = stop ? undefined : await readActivity();
  const orderedRunIds = phase === "start" ? undefined : previousEntry.queueOrder?.slice(0, 50);
  const settledQueueRunIds =
    orderedRunIds &&
    (await readForLifecycle(priority, phase, (options) =>
      readSessionPendingInputReceiptsInWorker(
        {
          agentId: sessionEntry.agentId,
          storePath: sessionEntry.storePath,
          sessionKey: sessionEntry.canonicalKey,
          sessionId: previousEntry.sessionId,
        },
        { runIds: orderedRunIds, ...options },
      ),
    ).then(
      (receipts) => {
        const waiting = new Set(
          receipts.flatMap((receipt) =>
            receipt.state === "pending" && !receipt.cancelled ? [receipt.runId] : [],
          ),
        );
        return orderedRunIds.filter((runId) => !waiting.has(runId));
      },
      () => undefined,
    ));
  let effects: SessionLifecyclePatchEffects | undefined;
  const failureSummary = resolveLifecycleFailureSummary(
    params.event,
    isProviderErrorDetailsEnabled(config, "history"),
  );
  const write = () =>
    applySessionEntryTargetOperation(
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
          lastRunError: failureSummary,
          canonicalKey: sessionEntry.canonicalKey,
          lifecycleRevision,
          exactCronRun: parseCronRunScopeSuffix(sessionEntry.canonicalKey).runId !== undefined,
          gatewayShutdown: resumeOnShutdown,
          restartSource,
          visibleActivityAt,
          settledQueueRunIds,
          expectedWriter: params.expectedWriter,
          expectedStart: params.expectedStart,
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
        readStopActivity: stop ? readActivity : undefined,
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
            scope: "runtime",
            facts: { kind: "unchanged" },
          });
        },
      },
    );
  const persisted = await measureDiagnosticsTimelineSpan(
    "gateway.session_lifecycle.write",
    write,
    trace,
  );
  const { failedRun } = effects ?? {};
  if (persisted && failedRun && params.recordFailureNotice !== false) {
    const {
      runId,
      error,
      errorKind,
      sessionRefreshRequired,
      suppressErrorNotice,
      notice,
      desktopNotice,
      summaryAsTitle,
      errorObservation,
    } = failedRun;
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
      sessionRefreshRequired,
      suppressErrorNotice,
      notice,
      desktopNotice,
      summaryAsTitle,
      errorObservation,
      assertCommitAllowed: params.assertCommitAllowed,
      controlUiVisible:
        params.event.controlUiVisible ??
        (getAgentRunContext(runId)?.unreadVisible === false ||
        getAgentRunContext(runId)?.isControlUiVisible === false
          ? false
          : undefined),
      preserveSessionActivity:
        params.event.preserveSessionActivity ?? getAgentRunContext(runId)?.preserveSessionActivity,
    };
    await measureDiagnosticsTimelineSpan(
      "gateway.session_lifecycle.failure_notice",
      () =>
        withOwnedSessionTranscriptWrites(
          {
            sessionTarget: receipt.target,
            assertCommitAllowed: params.assertCommitAllowed,
            withTranscriptWrite: trackAsyncWork,
          },
          () => recordGatewaySessionRunFailure(receipt),
        ),
      trace,
    );
    params.onFailureNoticeRecorded?.();
  }
}
