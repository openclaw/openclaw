import { coerceErrorMessage } from "@openclaw/normalization-core/error-coercion";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { getReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import { recordGoalCommandSettlement } from "../../auto-reply/reply/goal-continuation.js";
import {
  readAgentRunTerminalError,
  readAgentRunTerminalOutcome,
  recordAgentRunTerminalOutcome,
} from "../../channels/turn/agent-run-terminal-outcome.js";
import type { CliDeps } from "../../cli/deps.types.js";
import type { SessionGoalBudgetAdmission } from "../../config/sessions/goals-transitions.js";
import {
  captureSessionActorStorageOwner,
  readCapturedSessionActorEntry,
} from "../../config/sessions/session-actor-storage-binding.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { normalizeStoreSessionKey } from "../../config/sessions/store-entry.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { assertAgentRunLifecycleGenerationCurrent } from "../../infra/agent-events.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createAgentReplyDeliveryId } from "../../infra/outbound/agent-reply-delivery.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isSubagentSessionKey } from "../../routing/session-key.js";
import type { RuntimeEnv } from "../../runtime.js";
import { chatRef } from "../../sessions/chat-ref.js";
import type { DeliveryContext } from "../../utils/delivery-context.shared.js";
import {
  buildAgentRunTerminalOutcomeFromLifecycleEvent,
  classifyAgentRunTerminalOutcome,
  mergeAgentRunTerminalOutcome,
} from "../agent-run-terminal-outcome.js";
import { OPENCLAW_AGENT_RUNTIME_ID } from "../agent-runtime-id.js";
import type { AcceptedCompactionSuccessor } from "../embedded-agent-runner/compaction-successor.js";
import { hasRunEntryGoalUsage } from "../embedded-agent-runner/run-entry-goal-usage.js";
import {
  advancePendingFinalDeliveryCompletion,
  persistPendingFinalDeliveryMarker,
  type PendingFinalDeliverySource,
} from "../pending-final-delivery-marker.js";
import { throwAgentRunRestartAbortReason } from "../run-termination.js";
import {
  prepareSessionMaintenanceRequest,
  type SessionMaintenanceRequest,
} from "../session-maintenance/run.js";
import { SessionFollowupCompletion } from "../subagents/completion/session-followup-completion.js";
import { persistAssistantTranscriptRepairRecord } from "./assistant-transcript-repair.js";
import { persistAgentSession } from "./attempt-execution.shared.js";
import {
  selectSourceDeliverablePayloads,
  type AgentCommandDeliveryResult,
} from "./delivery-result.js";
import { createCommandBudget } from "./maintenance-budget.js";
import { createCommandMaintenanceFollowup } from "./maintenance.js";
import type { PreparedAgentCommandExecution } from "./prepare.js";
import type { runEmbeddedAgentAttempt } from "./run-embedded-attempt.js";
import {
  loadCliCompactionRuntime,
  loadDeliveryRuntime,
  loadSessionStoreRuntime,
} from "./runtime-loaders.js";
import { clearPendingFinalDelivery } from "./session-helpers.js";
import type { EmbeddedSessionState } from "./session-preparation.js";
import type { AgentCommandOpts } from "./types.js";

type EmbeddedAgentAttempt = Awaited<ReturnType<typeof runEmbeddedAgentAttempt>>;

const log = createSubsystemLogger("agents/agent-command");

export async function finalizeEmbeddedAgentCommand(params: {
  admittedGoalBudget?: SessionGoalBudgetAdmission;
  admittedDeliverySource?: PendingFinalDeliverySource;
  prepared: PreparedAgentCommandExecution;
  opts: AgentCommandOpts;
  deps: CliDeps;
  runtime: RuntimeEnv;
  sessionEntry?: SessionEntry;
  attempt: EmbeddedAgentAttempt;
  embeddedSessionState: EmbeddedSessionState;
  suppressVisibleSessionEffects: boolean;
  preserveUserFacingSessionModelState: boolean;
  currentRunDeliveryContext?: DeliveryContext;
  sessionOwnership: {
    runOwnedSessionId: string;
    sessionReboundDuringRun: boolean;
  };
  onSessionOwnershipChanged: (
    ownership: { runOwnedSessionId: string; sessionReboundDuringRun: boolean },
    committedCompactionSessionId?: string,
  ) => void;
}) {
  const operatorAuthority = params.opts.operatorAuthority;
  const assertSourceCurrent = params.opts.assertSourceCurrent;
  const {
    cfg,
    body,
    transcriptBody,
    sessionId,
    sessionKey,
    sessionStore,
    storePath,
    sessionAgentId,
    workspaceDir,
    cwd,
    agentDir,
    timeoutMs,
    outboundSession,
    runId,
  } = params.prepared;
  const sessionSource = sessionKey
    ? captureSessionActorStorageOwner(
        { agentId: sessionAgentId, storePath, sessionKey },
        {
          assertCurrent: () => assertSourceCurrent?.(),
          authorize() {},
        },
      )
    : undefined;
  const {
    fallbackProvider,
    fallbackModel,
    fallbackExhausted,
    provider,
    model,
    effectiveTurnThinkLevel,
    effectiveTurnThinkingCatalog,
    internalSessionTarget,
    attemptExecutionRuntime,
    messageChannel,
    suppressUserTurnPersistence,
    userTurnTranscriptRecorder,
    fallbackTrajectoryRecorder,
    deferredLifecycle,
    lifecycle,
    terminal,
    lifecycleGeneration,
  } = params.attempt;
  const { skillsSnapshot, runContext } = params.embeddedSessionState;
  const effectiveCwd = cwd ?? workspaceDir;
  let sessionEntry = params.sessionEntry;
  const { terminalReply, terminalReceipt } = terminal.metadata;
  const result = {
    ...params.attempt.result,
    meta: {
      ...params.attempt.result.meta,
      ...(terminalReply ? { terminalReply } : {}),
      ...(terminalReceipt && params.attempt.result.meta.agentMeta
        ? { agentMeta: { ...params.attempt.result.meta.agentMeta, terminalReceipt } }
        : {}),
    },
  };
  let deliveryResult: AgentCommandDeliveryResult;
  let hasResultError: boolean;
  let terminalError: string | undefined;
  let maintenanceRequest: SessionMaintenanceRequest | undefined;
  let { runOwnedSessionId, sessionReboundDuringRun } = params.sessionOwnership;
  const publishSessionOwnership = (committedCompactionSessionId?: string) =>
    params.onSessionOwnershipChanged(
      { runOwnedSessionId, sessionReboundDuringRun },
      committedCompactionSessionId,
    );

  try {
    await fallbackTrajectoryRecorder?.flush();
    const finalVisiblePayload = result.payloads
      ?.toReversed()
      .find((payload) => !payload.isError && !payload.isReasoning && payload.text?.trim());
    const assistantTranscriptOwned =
      finalVisiblePayload !== undefined &&
      getReplyPayloadMetadata(finalVisiblePayload)?.assistantTranscriptOwned === true;
    const resultErrorPayload = result.payloads?.find((payload) => payload.isError === true);
    if (resultErrorPayload) {
      const message =
        typeof resultErrorPayload.text === "string" && resultErrorPayload.text.trim()
          ? resultErrorPayload.text
          : undefined;
      params.opts.onResultErrorPayload?.(message);
    }

    const compactionFact = params.attempt.compactionAccounting;
    const effectiveSessionId =
      compactionFact?.target.sessionId ?? internalSessionTarget?.sessionId ?? sessionId;
    if (sessionStore && sessionKey && !params.suppressVisibleSessionEffects) {
      const admittedGoalBudget = params.admittedGoalBudget;
      const goalUsage =
        admittedGoalBudget && hasRunEntryGoalUsage(params.attempt)
          ? {
              admitted: admittedGoalBudget,
              tokens: params.attempt.goalUsageUnavailable ? undefined : params.attempt.goalTokens,
            }
          : undefined;
      const servedByFallback = fallbackProvider !== provider || fallbackModel !== model;
      const providerStarted = result.meta.providerStarted !== false;
      const { updateSessionStoreAfterAgentRun } = await loadSessionStoreRuntime();
      await updateSessionStoreAfterAgentRun({
        agentId: sessionAgentId,
        cfg,
        agentDir,
        sessionId: effectiveSessionId,
        sessionKey,
        storePath,
        sessionStore,
        defaultProvider: provider,
        defaultModel: model,
        fallbackProvider,
        fallbackModel,
        result,
        goalUsage,
        compactionAccounting: compactionFact,
        touchInteraction:
          params.opts.bootstrapContextRunKind !== "cron" && !params.opts.internalEvents?.length,
        preserveRuntimeModel:
          !providerStarted ||
          fallbackExhausted ||
          servedByFallback ||
          params.preserveUserFacingSessionModelState,
        recordFallbackRuntime:
          servedByFallback &&
          providerStarted &&
          !fallbackExhausted &&
          terminal.outcome.status === "ok",
        preserveUserFacingSessionModelState: params.preserveUserFacingSessionModelState,
      });
      sessionEntry = sessionStore[sessionKey] ?? sessionEntry;
    }
    runOwnedSessionId = effectiveSessionId;
    publishSessionOwnership();

    const transcriptPersistenceRunner = result.meta.executionTrace?.runner;
    let persistedCliTurnTranscript = false;
    if (!sessionReboundDuringRun && transcriptPersistenceRunner === "cli") {
      try {
        const transcriptResult = await attemptExecutionRuntime.persistCliTurnTranscript({
          body,
          transcriptBody,
          inputProvenance: params.opts.inputProvenance,
          privateCompletion: params.opts.privateCompletion,
          result,
          sessionId: effectiveSessionId,
          sessionKey: internalSessionTarget?.sessionKey ?? sessionKey ?? effectiveSessionId,
          sessionEntry: internalSessionTarget?.sessionEntry ?? sessionEntry,
          sessionStore: params.suppressVisibleSessionEffects ? undefined : sessionStore,
          storePath: internalSessionTarget?.storePath ?? storePath,
          sessionAgentId: internalSessionTarget?.agentId ?? sessionAgentId,
          threadId: params.opts.threadId,
          sessionCwd: effectiveCwd,
          config: cfg,
          runId,
          skipAssistantTurn: assistantTranscriptOwned,
          skipUserTurn:
            suppressUserTurnPersistence ||
            params.opts.userTurnTranscriptRecorder !== undefined ||
            userTurnTranscriptRecorder.hasPersisted() ||
            userTurnTranscriptRecorder.isBlocked(),
        });
        sessionReboundDuringRun = transcriptResult.kind === "session-rebound";
        publishSessionOwnership();
        if (!internalSessionTarget) {
          sessionEntry = transcriptResult.sessionEntry;
        }
        persistedCliTurnTranscript = transcriptResult.kind === "persisted";
      } catch (error) {
        log.warn(
          `Turn transcript persistence failed for ${sessionKey ?? sessionId}: ${coerceErrorMessage(error)}`,
        );
        if (
          sessionStore &&
          sessionKey &&
          !params.suppressVisibleSessionEffects &&
          !sessionReboundDuringRun &&
          !assistantTranscriptOwned
        ) {
          await persistAssistantTranscriptRepairRecord({
            context: {
              sessionKey: internalSessionTarget?.sessionKey ?? sessionKey ?? effectiveSessionId,
              sessionEntry: internalSessionTarget?.sessionEntry ?? sessionEntry,
              sessionStore,
              storePath: internalSessionTarget?.storePath ?? storePath,
              sessionAgentId: internalSessionTarget?.agentId ?? sessionAgentId,
              config: cfg,
            },
            replyText: attemptExecutionRuntime.resolveCliTranscriptReplyText(result),
            provider: result.meta.agentMeta?.provider,
            model: result.meta.agentMeta?.model,
            runOwnedSessionId,
          });
        }
      }
    }

    const payloads = result.payloads ?? [];
    let deliverySource = compactionFact?.target ?? params.admittedDeliverySource;
    const deliverable = selectSourceDeliverablePayloads(payloads, params.opts);
    const pendingFinalDeliveryMarker = await persistPendingFinalDeliveryMarker({
      admittedSource: deliverySource,
      sourceRunId: runId,
      deliveryId:
        sessionKey &&
        (params.opts.runContext?.currentInboundEventKind === "user_request" ||
          params.opts.inputProvenance?.sourceTool === "restart")
          ? createAgentReplyDeliveryId(
              { agentId: sessionAgentId, sessionId: runOwnedSessionId, sessionKey, runId },
              deliverable,
              result,
            )
          : undefined,
      assertCurrent: () => {
        assertSourceCurrent?.();
        assertAgentRunLifecycleGenerationCurrent(lifecycleGeneration);
      },
      commandOwnerReference: params.opts.assertSourceCurrent?.recoveryReference,
      agentId: sessionAgentId,
      deliver: params.opts.deliver === true,
      sessionStore,
      sessionKey,
      sessionEntry,
      storePath,
      suppressVisibleSessionEffects: params.suppressVisibleSessionEffects,
      sessionReboundDuringRun,
      payloads: deliverable,
      deliveryContext: params.currentRunDeliveryContext,
      runOwnedSessionId,
    });
    sessionEntry = pendingFinalDeliveryMarker.sessionEntry;
    let deliveryLifecycleRevision = sessionEntry?.lifecycleRevision;

    const resolveFreshSessionEntryForDelivery =
      sessionStore && sessionKey && !params.suppressVisibleSessionEffects
        ? async (): Promise<SessionEntry | undefined> => {
            const assertCurrent = () => {
              assertSourceCurrent?.();
              assertAgentRunLifecycleGenerationCurrent(lifecycleGeneration);
            };
            assertCurrent();
            const freshEntry = sessionSource
              ? readCapturedSessionActorEntry(sessionSource, normalizeStoreSessionKey(sessionKey))
              : await readSessionEntryReadOnlyInWorker(
                  {
                    agentId: sessionAgentId,
                    storePath,
                    sessionKey,
                    readConsistency: "latest",
                    clone: false,
                  },
                  assertCurrent,
                );
            if (
              !freshEntry ||
              freshEntry.sessionId !== runOwnedSessionId ||
              freshEntry.lifecycleRevision !== deliveryLifecycleRevision
            ) {
              return undefined;
            }
            sessionStore[sessionKey] = freshEntry;
            return freshEntry;
          }
        : undefined;
    const agentMeta = result.meta.agentMeta;
    const maintenanceProfiles = params.attempt.maintenanceProfiles;
    const embeddedMaintenance =
      transcriptPersistenceRunner === "embedded" &&
      agentMeta?.agentHarnessId === OPENCLAW_AGENT_RUNTIME_ID &&
      maintenanceProfiles !== undefined &&
      !fallbackExhausted &&
      terminal.outcome.status === "ok" &&
      !resultErrorPayload &&
      !result.meta.aborted &&
      (compactionFact?.count ?? 0) === 0 &&
      !params.preserveUserFacingSessionModelState &&
      params.opts.modelRun !== true &&
      params.opts.promptMode !== "none";
    maintenanceRequest =
      sessionEntry &&
      sessionKey &&
      sessionStore &&
      !params.suppressVisibleSessionEffects &&
      !sessionReboundDuringRun &&
      cfg.agents?.defaults?.compaction?.enabled !== false &&
      embeddedMaintenance
        ? await prepareSessionMaintenanceRequest({
            prepared: { cfg, sessionKey, storePath, timeoutMs },
            followupRun: createCommandMaintenanceFollowup({
              prepared: params.prepared,
              sessionEntry,
              embeddedSessionState: params.embeddedSessionState,
              provider: agentMeta?.provider ?? fallbackProvider,
              model: agentMeta?.model ?? fallbackModel,
              thinkLevel: effectiveTurnThinkLevel,
              thinkingCatalog: effectiveTurnThinkingCatalog,
              fastMode: params.opts.fastMode,
              profiles: maintenanceProfiles,
              senderIsOwner: params.opts.senderIsOwner,
            }),
            sessionId: runOwnedSessionId,
            lifecycleRevision: sessionEntry.lifecycleRevision,
            lifecycleGeneration,
            startedAt: params.attempt.startedAt,
            earlySummaryOnly: result.meta.yielded,
            oneShotCliRun: params.opts.oneShotCliRun,
          })
        : undefined;

    if (
      persistedCliTurnTranscript &&
      !params.suppressVisibleSessionEffects &&
      (params.opts.deliver !== true ||
        !pendingFinalDeliveryMarker.hasSendableFinalPayload ||
        pendingFinalDeliveryMarker.pendingFinalDeliveryMarkerPersisted)
    ) {
      const maintenance = createCommandBudget(
        params.attempt.startedAt,
        timeoutMs,
        params.opts.abortSignal,
      );
      let maintenanceLifecycleRevision = sessionEntry?.lifecycleRevision;
      const authorize = () => {
        throwAgentRunRestartAbortReason(params.opts.abortSignal?.reason);
        assertSourceCurrent?.();
        assertAgentRunLifecycleGenerationCurrent(lifecycleGeneration);
        return (
          maintenance.remainingMs() > 0 && !maintenance.signal.aborted && !sessionReboundDuringRun
        );
      };
      const onCommitted = (accepted: AcceptedCompactionSuccessor) => {
        advancePendingFinalDeliveryCompletion({
          payloads,
          intentId: pendingFinalDeliveryMarker.pendingFinalDeliveryIntentId,
          transition: accepted.admissionTransition,
          entry: accepted.entry,
        });
        sessionEntry = accepted.entry;
        maintenanceLifecycleRevision = accepted.entry.lifecycleRevision;
        deliverySource = accepted.entry;
        deliveryLifecycleRevision = accepted.entry.lifecycleRevision;
        runOwnedSessionId = accepted.sessionId;
        publishSessionOwnership(
          accepted.previousSessionId === undefined ? undefined : accepted.sessionId,
        );
      };
      const assertActive = composeSessionSourceAssertion([assertSourceCurrent], (assertSources) => {
        assertSources();
        if (!authorize()) {
          throw new Error("Command compaction is no longer active");
        }
      });
      try {
        if (maintenance.remainingMs() > 0) {
          const { runCliTurnCompactionLifecycle } = await loadCliCompactionRuntime();
          sessionEntry = await runCliTurnCompactionLifecycle(
            {
              cfg,
              sessionId: sessionEntry?.sessionId ?? effectiveSessionId,
              sessionKey: sessionKey ?? effectiveSessionId,
              sessionEntry,
              sessionStore,
              storePath,
              sessionAgentId,
              workspaceDir,
              cwd: effectiveCwd,
              agentDir,
              provider: agentMeta?.provider ?? provider,
              model: agentMeta?.model ?? model,
              cliBackendId: result.meta.executionTrace?.cliBackendId,
              skillsSnapshot,
              messageChannel,
              agentAccountId: runContext.accountId,
              senderIsOwner: params.opts.senderIsOwner,
              thinkLevel: effectiveTurnThinkLevel,
              extraSystemPrompt: params.opts.extraSystemPrompt,
              pluginGeneration: params.prepared.commandRuntimeContext?.pluginGeneration,
              abortSignal: maintenance.signal,
            },
            {
              assertActive,
              sourceAuthority: { assertActive, operatorAuthority },
              onCommitted,
            },
          );
          throwAgentRunRestartAbortReason(params.opts.abortSignal?.reason);
          assertAgentRunLifecycleGenerationCurrent(lifecycleGeneration);
          runOwnedSessionId = sessionEntry?.sessionId ?? runOwnedSessionId;
          publishSessionOwnership();
        }
      } catch (error) {
        throwAgentRunRestartAbortReason(params.opts.abortSignal?.reason);
        throwAgentRunRestartAbortReason(error);
        assertAgentRunLifecycleGenerationCurrent(lifecycleGeneration);
        if (!maintenance.signal.aborted && !pendingFinalDeliveryMarker.hasSendableFinalPayload) {
          throw error;
        }
        if (maintenance.signal.aborted || params.opts.deliver !== true) {
          params.opts.abortSignal?.throwIfAborted();
          const currentEntry = await resolveFreshSessionEntryForDelivery?.();
          params.opts.abortSignal?.throwIfAborted();
          assertAgentRunLifecycleGenerationCurrent(lifecycleGeneration);
          if (!currentEntry || currentEntry.lifecycleRevision !== maintenanceLifecycleRevision) {
            throw error;
          }
          sessionEntry = currentEntry;
        }
        log.warn(
          `Post-turn transcript compaction failed for ${sessionKey ?? sessionId}; continuing final delivery: ${formatErrorMessage(error)}`,
        );
      } finally {
        maintenance.dispose();
      }
    }

    await params.opts.beforeTerminalDelivery?.(
      sessionReboundDuringRun
        ? undefined
        : {
            payloads,
            sessionId: runOwnedSessionId,
            lifecycleRevision: sessionEntry?.lifecycleRevision,
            storePath,
          },
    );
    const { deliverAgentCommandResult } = await loadDeliveryRuntime();
    const deliveryParams = {
      cfg,
      deps: params.deps,
      runtime: params.runtime,
      opts: params.opts,
      outboundSession,
      sessionEntry,
      result,
      payloads,
      assertDeliveryCurrent: composeSessionSourceAssertion([assertSourceCurrent], (check) => {
        check();
        params.opts.abortSignal?.throwIfAborted();
        assertAgentRunLifecycleGenerationCurrent(lifecycleGeneration);
      }),
      onDeliveryResult: (
        delivered: AgentCommandDeliveryResult,
        preparedPayloads: ReplyPayload[],
      ) => {
        const producer = deliverySource;
        if (sessionKey && !sessionReboundDuringRun && producer) {
          SessionFollowupCompletion.recordPreparedReply(runId, sessionKey, () => ({
            chat: chatRef({ agentId: sessionAgentId, storePath, sessionKey }),
            sessionId: runOwnedSessionId,
            lifecycleRevision: producer.lifecycleRevision,
            payloads: selectSourceDeliverablePayloads(preparedPayloads, params.opts),
          }));
        }
        const deliveryStatus = delivered.deliveryStatus;
        if (deliveryStatus) {
          terminal.metadata.terminalDelivery = {
            status: deliveryStatus.status,
            resultCount: deliveryStatus.resultCount ?? 0,
          };
        }
      },
    };
    deliveryResult = await deliverAgentCommandResult(
      resolveFreshSessionEntryForDelivery
        ? {
            ...deliveryParams,
            expectedSessionIdForFreshDelivery: runOwnedSessionId,
            resolveFreshSessionEntryForDelivery,
          }
        : deliveryParams,
    );

    if (
      sessionStore &&
      sessionKey &&
      !isSubagentSessionKey(sessionKey) &&
      !params.suppressVisibleSessionEffects &&
      !sessionReboundDuringRun &&
      !deferredLifecycle.signal.aborted
    ) {
      const entry =
        (await resolveFreshSessionEntryForDelivery?.()) ?? sessionStore[sessionKey] ?? sessionEntry;
      if (!entry) {
        throw new Error("Cannot clear pending delivery without a session entry");
      }
      const clearStaleTransportOnly =
        params.opts.deliver === true &&
        !pendingFinalDeliveryMarker.hasSendableFinalPayload &&
        entry.pendingFinalDelivery?.kind === "transport-only" &&
        !entry.pendingFinalDelivery.deliveries?.length;
      const clearOwnedPendingFinal =
        deliveryResult?.deliverySucceeded === true &&
        pendingFinalDeliveryMarker.pendingFinalDeliveryIntentId !== undefined;
      if (clearOwnedPendingFinal || clearStaleTransportOnly) {
        const now = Date.now();
        sessionEntry = await persistAgentSession({
          agentId: sessionAgentId,
          sessionStore,
          sessionKey,
          storePath,
          initialEntry: entry,
          entry: clearPendingFinalDelivery(entry, now),
          assertCommitAllowed: () => {
            assertAgentRunLifecycleGenerationCurrent(lifecycleGeneration);
            deferredLifecycle.signal.throwIfAborted();
          },
          shouldPersist: (current) =>
            !deferredLifecycle.signal.aborted &&
            current?.sessionId === runOwnedSessionId &&
            current.lifecycleRevision === entry.lifecycleRevision &&
            (!clearOwnedPendingFinal ||
              current?.pendingFinalDelivery?.intentId ===
                pendingFinalDeliveryMarker.pendingFinalDeliveryIntentId) &&
            (!clearStaleTransportOnly ||
              (current?.pendingFinalDelivery?.kind === "transport-only" &&
                current.pendingFinalDelivery.intentId === entry.pendingFinalDelivery?.intentId &&
                !current.pendingFinalDelivery.deliveries?.length)),
        });
      }
    }

    hasResultError = Boolean(fallbackExhausted || lifecycle.resolveResultError(result, false));
    terminalError = hasResultError
      ? lifecycle.resolveTerminalError(result, fallbackExhausted, terminal)
      : terminal.outcome.error;
    if (hasResultError) {
      lifecycle.emitResultError(result, fallbackExhausted, terminal);
    } else {
      lifecycle.emitEnd(terminal);
    }
  } catch (error) {
    lifecycle.emitPostTurnError(error, terminal);
    throw error;
  } finally {
    await deferredLifecycle.complete();
  }

  const outcome = deferredLifecycle.signal.aborted
    ? mergeAgentRunTerminalOutcome(
        terminal.outcome,
        buildAgentRunTerminalOutcomeFromLifecycleEvent({
          phase: "end",
          abortSignal: deferredLifecycle.signal,
        }),
      )
    : terminal.outcome;
  const succeeded =
    !hasResultError &&
    classifyAgentRunTerminalOutcome(outcome) === "success" &&
    (params.opts.deliver !== true || deliveryResult?.deliverySucceeded === true);
  recordGoalCommandSettlement({
    runId,
    sessionKey,
    storePath,
    agentId: sessionAgentId,
    result,
    succeeded,
  });
  return {
    maintenance: succeeded ? maintenanceRequest : undefined,
    deliveryResult: recordAgentRunTerminalOutcome(
      deliveryResult,
      hasResultError ||
        classifyAgentRunTerminalOutcome(outcome) !== "success" ||
        readAgentRunTerminalOutcome(deliveryResult) === "failed"
        ? "failed"
        : "completed",
      terminalError ? formatErrorMessage(terminalError) : readAgentRunTerminalError(deliveryResult),
    ),
    sessionEntry,
    runOwnedSessionId,
    sessionReboundDuringRun,
  };
}
