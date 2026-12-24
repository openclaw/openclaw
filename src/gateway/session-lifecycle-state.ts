import { normalizeOptionalString as normalizeLifecycleRunId } from "@openclaw/normalization-core/string-coerce";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { getRuntimeConfig } from "../config/io.js";
import {
  applySessionEntryOperation,
  applySessionEntryTargetOperation,
} from "../config/sessions/session-accessor.sqlite-entry.js";
import { isSameSessionOccurrence } from "../config/sessions/session-archive-undo.js";
import { sessionEntryViewPrecondition } from "../config/sessions/session-entry-view.js";
import { findPendingShellRun } from "../config/sessions/session-restart-resume-scope.js";
import {
  matchesProviderReviewWriter,
  projectLifecycleFailure,
  resolveLifecyclePhase,
  resolveSessionLifecycleTerminal,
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
import { readAgentRunProviderReview } from "../sessions/provider-review-terminal.js";
import { readReplyOperationAcceptedUserReply } from "../sessions/reply-operation-accepted-reply.js";
import {
  AgentDeletionPendingError,
  retainAgentDeletionTerminalWrite,
} from "../sessions/session-agent-work-admission.js";
import { findSessionControllerOperationByRunId } from "../sessions/session-controller.queries.js";
import { getRpcSource } from "../sessions/session-controller.rpc-sources.js";
import { parseCronRunScopeSuffix } from "../sessions/session-key-utils.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { recordGatewaySessionRunFailure } from "../sessions/session-run-error.js";
import { runOutsideAsyncWorkScope, trackAsyncWork } from "../shared/async-work-scope.js";
import { isIncognitoSessionKey } from "../shared/incognito-session-key.js";
import { isProviderErrorDetailsEnabled } from "../shared/provider-run-failure-presentation.js";
import { chatAbortMessageKey } from "./chat-abort-message.js";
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

export function captureSessionLifecycleContext(
  params: GatewaySessionLifecycleEventParams,
  config = getRuntimeConfig(),
) {
  const runId = params.event.runId;
  const clientRunId = params.clientRunId ?? params.event.clientRunId;
  const sourceId = clientRunId ?? runId;
  const adapter = sourceId ? getRpcSource(sourceId)?.adapter : undefined;
  const background = adapter?.background;
  const replyToId = adapter?.backgroundInput?.messageId;
  const resumeOnShutdown =
    getGatewayRestartDrainSignal().aborted &&
    !background &&
    !(
      runId &&
      isCronOwnedRestartRun(getAgentRunContext(runId)) &&
      !readReplyOperationAcceptedUserReply(findSessionControllerOperationByRunId(runId))
    )
      ? true
      : undefined;
  const operation = resumeOnShutdown
    ? ((runId ? findSessionControllerOperationByRunId(runId) : undefined) ??
      (clientRunId ? findSessionControllerOperationByRunId(clientRunId) : undefined))
    : undefined;
  const restartOperatorSource = captureSessionRestartOperatorSource(operation);
  return { config, resumeOnShutdown, restartOperatorSource, background, replyToId } as const;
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
  const { background, replyToId } = context;
  const guarded =
    background && runId ? { ...params, background: { ...background, runId }, replyToId } : params;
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
        guarded,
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
                { ...guarded, assertCommitAllowed },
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
  params: GatewaySessionLifecycleEventParams & {
    background?: GatewaySessionLifecycleEventParams["expectedWriter"];
    replyToId?: string;
  },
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
          expectedWriter: params.expectedWriter ?? params.background,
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
  const { background } = params;
  const entry = background ?? persisted;
  let failedRun = effects?.failedRun;
  if (!failedRun && background && isSameSessionOccurrence(background, previousEntry)) {
    const { terminal, status } = resolveSessionLifecycleTerminal(params.event);
    if (terminal?.reason === "cancelled" && terminal.stopReason !== "restart") {
      const { appendInjectedAssistantMessageToTranscript } =
        await import("./server-methods/chat-transcript-inject.js");
      const { runId, sessionId } = background;
      const result = await appendInjectedAssistantMessageToTranscript({
        config,
        agentId: sessionEntry.agentId,
        storePath: sessionEntry.storePath,
        sessionKey: sessionEntry.canonicalKey,
        sessionId,
        ...sessionEntryViewPrecondition(background),
        assertCurrent: params.assertCommitAllowed,
        idempotencyKey: chatAbortMessageKey(runId),
        message: "",
        displayMessage: "",
        stopReason: "aborted",
        abortMeta: {
          aborted: true,
          origin: terminal.stopReason === "stop" ? "stop-command" : "rpc",
          runId,
          replyToId: params.replyToId,
        },
      });
      if (!result.ok) {
        throw new Error(result.error);
      }
      return;
    }
    if (
      terminal?.reason === "cancelled" &&
      terminal.stopReason === "restart" &&
      findPendingShellRun(previousEntry.pendingShellCalls, background.runId)
    ) {
      const checked = await applySessionEntryOperation(
        {
          agentId: sessionEntry.agentId,
          storePath: sessionEntry.storePath,
          sessionKey: sessionEntry.canonicalKey,
        },
        {
          kind: "shell-call",
          runId: background.runId,
          expected: {
            sessionId: background.sessionId,
            lifecycleRevision: background.lifecycleRevision,
          },
        },
        {
          assertCommitAllowed: params.assertCommitAllowed,
          skipMaintenance: true,
          preserveActivity: true,
          requireWriteSuccess: true,
        },
      );
      if (findPendingShellRun(checked?.pendingShellCalls, background.runId)) {
        return;
      }
    }
    failedRun =
      terminal?.reason === "cancelled" && terminal.stopReason === "restart"
        ? {
            runId: background.runId,
            error: terminal.error,
            notice:
              "A restart interrupted the background request. Check for changes before trying again.",
            summaryAsTitle: true,
            suppressErrorNotice: params.event.data?.suppressErrorNotice === true,
          }
        : projectLifecycleFailure(params.event, background.runId, status, terminal);
  }
  if (entry && failedRun && params.recordFailureNotice !== false) {
    const receipt = {
      target: {
        agentId: sessionEntry.agentId,
        storePath: sessionEntry.storePath,
        sessionKey: sessionEntry.canonicalKey,
        sessionId: entry.sessionId,
        expectedLifecycleRevision: entry.lifecycleRevision,
        expectedWriterRunId: background ? undefined : persisted?.activeWriterRunId,
      },
      ...failedRun,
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
