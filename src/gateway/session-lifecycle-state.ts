import { normalizeOptionalString as normalizeLifecycleRunId } from "@openclaw/normalization-core/string-coerce";
import { WorkerTaskError } from "@openclaw/worker-runtime";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { getRuntimeConfig } from "../config/io.js";
import { applySessionEntryTargetOperation } from "../config/sessions/session-accessor.sqlite-entry.js";
import type { SessionEntryPatchOperation } from "../config/sessions/session-entry-patch-operation.js";
import {
  matchesProviderReviewWriter,
  resolveLifecyclePhase,
  type LifecycleEventLike,
  type LifecyclePhase,
  type SessionLifecyclePatchEffects,
} from "../config/sessions/session-run-lifecycle-projection.js";
import { composeSessionSourceAssertion } from "../config/sessions/session-source-authority.js";
import { runSessionReadWithCapacityWait } from "../config/sessions/session-transcript-worker-resources.js";
import { withOwnedSessionTranscriptWrites } from "../config/sessions/transcript-write-context.js";
import { isTerminalSessionStatus } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import { getAgentRunContext, isCronOwnedRestartRun } from "../infra/agent-run-registry.js";
import { measureDiagnosticsTimelineSpan } from "../infra/diagnostics-timeline.js";
import { isSqliteWorkerError } from "../infra/sqlite-worker-error.js";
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
import {
  captureTerminalCancellationReplayCheck,
  captureTerminalCancellationTarget,
  isCapturedRpcCancellationEvent,
  isPostgresStopSettlement,
} from "../sessions/terminal-cancellation-save.js";
import { runOutsideAsyncWorkScope, trackAsyncWork } from "../shared/async-work-scope.js";
import { isIncognitoSessionKey } from "../shared/incognito-session-key.js";
import { isProviderErrorDetailsEnabled } from "../shared/provider-run-failure-presentation.js";
import { resolveLifecycleFailureSummary } from "./session-lifecycle-projection.js";
import { captureSessionRestartOperatorSource } from "./session-restart-requester-source.js";
import { readVisibleSessionActivityAt } from "./session-row-transcript-backfill.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";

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

const TERMINAL_LIFECYCLE_READ_CAPACITY_WAIT_MS = 30_000;

export async function persistGatewaySessionLifecycleEvent(
  params: GatewaySessionLifecycleEventParams,
): Promise<void> {
  await runOutsideAsyncWorkScope(() => prepareGatewaySessionLifecycleEvent(params)());
}

export function prepareGatewaySessionLifecycleEvent(params: GatewaySessionLifecycleEventParams) {
  const phase = resolveLifecyclePhase(params.event);
  if (!phase) {
    return async () => {};
  }
  const requiresCommitReceipt = isCapturedRpcCancellationEvent(params.event);
  const runId = params.event.runId;
  const resumeOnShutdown =
    !requiresCommitReceipt &&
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
  const restartOperatorSource = captureSessionRestartOperatorSource(operation);
  const config = getRuntimeConfig();
  const load = () =>
    loadGatewaySessionEntryReadOnlyInWorker({
      cfg: config,
      key: params.sessionKey,
      excludeInternalEffects: true,
      ...(params.agentId ? { agentId: params.agentId } : {}),
    });
  const prepared = measureDiagnosticsTimelineSpan(
    "gateway.session_lifecycle.read",
    () =>
      phase === "start"
        ? load()
        : runSessionReadWithCapacityWait(load, TERMINAL_LIFECYCLE_READ_CAPACITY_WAIT_MS),
    { config, attributes: { runId: runId ?? null, phase }, omitErrorMessage: true },
  );
  void prepared.catch(() => undefined);
  return async () => {
    const sessionEntry = await prepared;
    if (requiresCommitReceipt && !sessionEntry.entry) {
      throw new Error("Reserved RPC cancellation target disappeared before persistence");
    }
    const target = captureTerminalCancellationTarget(params.event, sessionEntry);
    if (requiresCommitReceipt && !target) {
      throw new Error("Reserved RPC cancellation did not select its original physical target");
    }
    try {
      await persistPreparedGatewaySessionLifecycleEvent(
        params,
        phase,
        sessionEntry,
        config,
        resumeOnShutdown,
        restartOperatorSource,
        { target, requiresCommitReceipt },
      );
    } catch (error) {
      if (phase === "start" || !(error instanceof AgentDeletionPendingError)) {
        throw error;
      }
      const isReplaySuperseded = requiresCommitReceipt
        ? captureTerminalCancellationReplayCheck(params.event)
        : undefined;
      if (
        !retainAgentDeletionTerminalWrite(
          { agentId: sessionEntry.agentId },
          {
            target: sessionEntry.capturedReadSource ?? {
              agentId: sessionEntry.agentId,
              path: sessionEntry.storePath,
            },
            persist: async (assertCommitAllowed) => {
              if (isReplaySuperseded) {
                assertCommitAllowed();
                if (isReplaySuperseded()) {
                  return;
                }
                const refreshed = await runSessionReadWithCapacityWait(
                  load,
                  TERMINAL_LIFECYCLE_READ_CAPACITY_WAIT_MS,
                );
                assertCommitAllowed();
                const original = sessionEntry.capturedReadSource;
                const current = refreshed.capturedReadSource;
                if (
                  !original ||
                  !current ||
                  current.databaseIdentity !== original.databaseIdentity ||
                  current.databaseBirthtime !== original.databaseBirthtime ||
                  current.agentId !== original.agentId ||
                  current.path !== original.path ||
                  refreshed.canonicalKey !== sessionEntry.canonicalKey ||
                  !refreshed.storeKeys.includes(sessionEntry.canonicalKey) ||
                  !refreshed.entry
                ) {
                  throw new Error(
                    "Terminal cancellation replay could not confirm its original physical target",
                    { cause: error },
                  );
                }
                const row = refreshed.entry;
                if (
                  isReplaySuperseded() ||
                  (row.sessionId && row.sessionId !== sessionEntry.entry?.sessionId) ||
                  (row.lifecycleRevision &&
                    row.lifecycleRevision !== sessionEntry.entry?.lifecycleRevision) ||
                  (row.activeWriterRunId && row.activeWriterRunId !== params.event.runId) ||
                  (row.lifecycleRunId && row.lifecycleRunId !== params.event.runId)
                ) {
                  return;
                }
                if (
                  row.status === "killed" &&
                  row.lastRunId === params.event.runId &&
                  row.lifecycleRunId === undefined &&
                  row.sessionId === sessionEntry.entry?.sessionId &&
                  row.lifecycleRevision === sessionEntry.entry?.lifecycleRevision
                ) {
                  return;
                }
              }
              await persistPreparedGatewaySessionLifecycleEvent(
                { ...params, assertCommitAllowed },
                phase,
                sessionEntry,
                config,
                resumeOnShutdown,
                restartOperatorSource,
                { target, requiresCommitReceipt, deletionGuard: assertCommitAllowed },
              );
            },
          },
        ) ||
        requiresCommitReceipt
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
  resumeOnShutdown: true | undefined,
  restartOperatorSource: ReturnType<typeof captureSessionRestartOperatorSource>,
  {
    target,
    requiresCommitReceipt,
    deletionGuard,
  }: {
    target: ReturnType<typeof captureTerminalCancellationTarget>;
    requiresCommitReceipt: boolean;
    deletionGuard?: () => void;
  },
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
  if (
    isPostgresStopSettlement(params.event) &&
    !providerReview &&
    !params.expectedWriter &&
    !resumeOnShutdown &&
    !requiresCommitReceipt &&
    previousEntry.status === "killed" &&
    previousEntry.abortedLastRun === true &&
    !previousEntry.lifecycleRunId &&
    params.event.runId &&
    previousEntry.lastRunId === params.event.runId &&
    previousEntry.activeWriterRunId === params.event.runId &&
    previousEntry.sessionId === params.event.sessionId
  ) {
    return;
  }
  const candidate =
    !params.expectedWriter &&
    !providerReview &&
    !resumeOnShutdown &&
    !parseCronRunScopeSuffix(sessionEntry.canonicalKey).runId &&
    !(params.clientRunId && params.clientRunId !== params.event.runId) &&
    !(params.event.clientRunId && params.event.clientRunId !== params.event.runId)
      ? target
      : undefined;
  if (requiresCommitReceipt && !candidate) {
    throw new Error("Reserved RPC cancellation cannot use an ordinary lifecycle projection");
  }
  const allowSessionWrite =
    candidate && !deletionGuard && sessionEntry.capturedReadSource
      ? await (async () => {
          const { readSessionMembersInWorker } =
            await import("../config/sessions/session-sharing-store.js");
          const membership = await readSessionMembersInWorker({
            agentId: sessionEntry.agentId,
            storePath: sessionEntry.capturedReadSource!.path,
            sessionKey: sessionEntry.canonicalKey,
          }).catch((error: unknown) => {
            if (
              !(error instanceof Error) ||
              error.cause !== undefined ||
              !(
                isSqliteWorkerError(error, "overloaded") ||
                isSqliteWorkerError(error, "unavailable") ||
                (error instanceof WorkerTaskError &&
                  error.constructor === WorkerTaskError &&
                  (error.code === "overloaded" ||
                    error.code === "timeout" ||
                    error.code === "unavailable"))
              )
            ) {
              throw error;
            }
            return undefined;
          });
          return (
            membership?.members.length === 0 &&
            membership.entry?.sessionId === previousEntry.sessionId &&
            membership.entry.lifecycleRevision === previousEntry.lifecycleRevision
          );
        })()
      : false;
  const readActivity = async () =>
    phase === "start" ||
    params.event.preserveSessionActivity ||
    isIncognitoSessionKey(sessionEntry.canonicalKey)
      ? undefined
      : await measureDiagnosticsTimelineSpan(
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
  const visibleActivityAt = candidate ? undefined : await readActivity();
  let effects: SessionLifecyclePatchEffects | undefined;
  const operation: SessionEntryPatchOperation = {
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
      lastRunError: resolveLifecycleFailureSummary(
        params.event,
        isProviderErrorDetailsEnabled(config, "history"),
      ),
      canonicalKey: sessionEntry.canonicalKey,
      lifecycleRevision,
      exactCronRun: parseCronRunScopeSuffix(sessionEntry.canonicalKey).runId !== undefined,
      gatewayShutdown: resumeOnShutdown,
      restartOperatorSource,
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
  };
  candidate?.(operation, readActivity, {
    allowSessionWrite: allowSessionWrite ? undefined : false,
    ...(deletionGuard ? { deletionGuard } : {}),
  });
  const write = () =>
    applySessionEntryTargetOperation(
      {
        agentId: sessionEntry.agentId,
        storePath: sessionEntry.storePath,
        readSource: sessionEntry.capturedReadSource,
        target: {
          canonicalKey: sessionEntry.canonicalKey,
          storeKeys: requiresCommitReceipt ? [sessionEntry.canonicalKey] : sessionEntry.storeKeys,
        },
      },
      operation,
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
