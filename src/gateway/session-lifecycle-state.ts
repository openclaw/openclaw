import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString as normalizeLifecycleRunId } from "@openclaw/normalization-core/string-coerce";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { getRuntimeConfig } from "../config/io.js";
import { applySessionEntryTargetOperation } from "../config/sessions/session-accessor.sqlite-entry.js";
import { loadTranscriptEvents } from "../config/sessions/session-accessor.transcript.js";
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
import { getGatewayRestartDrainSignal } from "../process/gateway-work-admission.js";
import {
  GOAL_CONTINUATION_SOURCE_TOOL,
  normalizeInputProvenance,
} from "../sessions/input-provenance.js";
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
import { captureSessionRestartOperatorSource } from "./session-restart-requester-source.js";
import { readVisibleSessionActivityAt } from "./session-row-transcript-backfill.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";

type GatewaySessionLifecycleEventParams = {
  sessionKey: string;
  agentId?: string;
  clientRunId?: string;
  event: LifecycleEventLike & { preserveSessionActivity?: true; controlUiVisible?: boolean };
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
  const restartOperatorSource = captureSessionRestartOperatorSource(operation);
  return { config, resumeOnShutdown, restartOperatorSource } as const;
}

export function prepareGatewaySessionLifecycleEvent(
  params: GatewaySessionLifecycleEventParams,
  context = captureSessionLifecycleContext(params),
) {
  const phase = resolveLifecyclePhase(params.event);
  if (!phase) {
    return async () => {};
  }
  const { config, resumeOnShutdown, restartOperatorSource } = context;
  const runId = params.event.runId;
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
    try {
      await persistPreparedGatewaySessionLifecycleEvent(
        params,
        phase,
        sessionEntry,
        config,
        resumeOnShutdown,
        restartOperatorSource,
      );
    } catch (error) {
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
            persist: (assertCommitAllowed) =>
              persistPreparedGatewaySessionLifecycleEvent(
                { ...params, assertCommitAllowed },
                phase,
                sessionEntry,
                config,
                resumeOnShutdown,
                restartOperatorSource,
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
  config: OpenClawConfig,
  resumeOnShutdown?: true,
  restartOperatorSource?: ReturnType<typeof captureSessionRestartOperatorSource>,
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
  const visibleActivityAt =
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
    if (
      failedRun.suppressErrorNotice !== true &&
      (await shouldAdvanceUnreadActivityAfterFailureNotice({
        event: params.event,
        sessionKey: sessionEntry.canonicalKey,
        sessionId: persisted.sessionId,
        agentId: sessionEntry.agentId,
        storePath: sessionEntry.storePath,
      }))
    ) {
      await advanceUnreadActivityAfterFailureNotice({
        sessionEntry,
        sessionId: persisted.sessionId,
        assertCommitAllowed: params.assertCommitAllowed,
        trace,
      });
    }
  }
}

function isHiddenGoalSourceTool(sourceTool: string | undefined): boolean {
  return sourceTool === GOAL_CONTINUATION_SOURCE_TOOL || sourceTool === "session_goal_resume";
}

function readTranscriptUserMessage(event: unknown) {
  const record = asOptionalRecord(event);
  if (record?.type !== "message") {
    return undefined;
  }
  return asOptionalRecord(record.message);
}

async function shouldAdvanceUnreadActivityAfterFailureNotice(params: {
  event: GatewaySessionLifecycleEventParams["event"];
  sessionKey: string;
  sessionId: string;
  agentId: string;
  storePath: string;
}): Promise<boolean> {
  const runId = params.event.runId;
  const runContext = runId ? getAgentRunContext(runId) : undefined;
  if (
    params.event.preserveSessionActivity ||
    runContext?.preserveSessionActivity ||
    params.event.controlUiVisible === false ||
    runContext?.isControlUiVisible === false ||
    runContext?.projectSessionMessages === false
  ) {
    return false;
  }
  try {
    const events = await loadTranscriptEvents({
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      sessionId: params.sessionId,
      storePath: params.storePath,
    });
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const message = readTranscriptUserMessage(events[index]);
      if (message?.role !== "user") {
        continue;
      }
      if (message.display === false) {
        return false;
      }
      const provenance = normalizeInputProvenance(message.provenance);
      return !(
        provenance?.kind === "internal_system" && isHiddenGoalSourceTool(provenance.sourceTool)
      );
    }
  } catch {
    return false;
  }
  return false;
}

async function advanceUnreadActivityAfterFailureNotice(params: {
  sessionEntry: Awaited<ReturnType<typeof loadGatewaySessionEntryReadOnlyInWorker>>;
  sessionId: string;
  assertCommitAllowed?: () => void;
  trace: {
    config: OpenClawConfig;
    attributes: { runId: string | null; phase: LifecyclePhase };
    omitErrorMessage: boolean;
  };
}): Promise<void> {
  const current = (
    await loadGatewaySessionEntryReadOnlyInWorker({
      cfg: params.trace.config,
      key: params.sessionEntry.canonicalKey,
      excludeInternalEffects: true,
      agentId: params.sessionEntry.agentId,
    })
  ).entry;
  if (!current) {
    return;
  }
  const visibleActivityAt = await measureDiagnosticsTimelineSpan(
    "gateway.session_lifecycle.activity_backfill",
    () =>
      readVisibleSessionActivityAt({
        agentId: params.sessionEntry.agentId,
        storePath: params.sessionEntry.storePath,
        sessionKey: params.sessionEntry.canonicalKey,
        sessionId: params.sessionId,
        sessionEntry: current,
      }),
    params.trace,
  );
  if ((visibleActivityAt ?? 0) <= (current.lastActivityAt ?? 0)) {
    return;
  }
  await applySessionEntryTargetOperation(
    {
      agentId: params.sessionEntry.agentId,
      storePath: params.sessionEntry.storePath,
      readSource: params.sessionEntry.capturedReadSource,
      target: {
        canonicalKey: params.sessionEntry.canonicalKey,
        storeKeys: params.sessionEntry.storeKeys,
      },
    },
    {
      kind: "fields",
      patch: { lastActivityAt: visibleActivityAt },
    },
    {
      skipMaintenance: true,
      takeCacheOwnership: true,
      requireWriteSuccess: true,
      workerGuard: {
        source: composeSessionSourceAssertion([params.assertCommitAllowed]),
      },
      onCommitted: () => {
        sessionChanges.emit({
          sessionKey: params.sessionEntry.canonicalKey,
          agentId: params.sessionEntry.agentId,
          storePath: params.sessionEntry.storePath,
          scope: "runtime",
          facts: { kind: "unchanged" },
        });
      },
    },
  );
}
