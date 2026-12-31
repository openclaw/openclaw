import { formatErrorMessage as formatRawErrorMessage } from "@openclaw/normalization-core/error-coercion";
import {
  buildAgentRunTerminalOutcomeFromLifecycleEvent,
  classifyAgentRunTerminalOutcome,
} from "../../agents/agent-run-terminal-outcome.js";
import { hasCompletedSourceReplyDeliveryEvidence } from "../../agents/embedded-agent-runner/delivery-evidence.js";
import { withoutRequiredSessionPlacement } from "../../agents/session-placement-admission.js";
import { runWithAgentWorkspaceReadiness } from "../../agents/workspace-readiness.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import type { ProgressContinuationCapability } from "../../channels/progress-continuation.js";
import { selectLiveRuntimeConfig } from "../../config/runtime-snapshot.js";
import { captureSessionGoalBudget } from "../../config/sessions/goals-transitions.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { readSessionEntryInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { withoutSessionTranscriptReadFence } from "../../config/sessions/session-transcript-read-fence.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import { CronDeliveryAuthorityError } from "../../cron/delivery-attempt-fence.js";
import { OperatorRefusalError, operatorRefusalText } from "../../gateway/operator-refusal.js";
import type { SessionActivitySummaryCompletion } from "../../gateway/session-activity-summary-completion.js";
import { clearAgentRunContext } from "../../infra/agent-run-registry.js";
import {
  collectErrorGraphCandidates,
  formatErrorMessage,
  readErrorCauses,
} from "../../infra/errors.js";
import {
  setExecRequestOwnersUnansweredUserReply,
  type ExecRequestOwner,
} from "../../infra/exec-request-context.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayContextResolver,
} from "../../plugins/runtime/gateway-request-scope.js";
import { defaultRuntime } from "../../runtime.js";
import { resolveSendPolicy } from "../../sessions/send-policy.js";
import { withSessionControllerOwner } from "../../sessions/session-controller.context.js";
import type { ReplyOperation } from "../../sessions/session-controller.js";
import {
  commitQueuedReplyTakeover,
  deferSessionControllerClaimBeforeExecution,
} from "../../sessions/session-controller.mailbox-claim.js";
import { getReplyOperationSessionReader } from "../../sessions/session-controller.state.js";
import {
  sanitizeSessionRunError,
  truncateSessionRunError,
} from "../../sessions/session-run-error-format.js";
import { recordGatewaySessionRunFailure } from "../../sessions/session-run-error.js";
import { getReplyPayloadMetadata } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import { withAgentTurnCompletion } from "./agent-runner-completion.js";
import type { AgentTurnExecutionResult } from "./agent-runner-execution.types.js";
import { accountFollowupTurn } from "./agent-runner-result-accounting.js";
import { deliverFollowupDecision, resolveFollowupDeliveryDecision } from "./followup-delivery.js";
import { settleQueuedFollowupPresentation } from "./followup-presentation.js";
import { executeFollowupTurn, resolveFollowupTypingMode } from "./followup-turn-execution.js";
import { enqueueTurnSuccessor } from "./goal-continuation.js";
import { completeFollowupRunLifecycle, type FollowupRun } from "./queue.js";
import { resolveQueueSettings } from "./queue/settings-runtime.js";
import {
  isFollowupRunAborted,
  type InternalFollowupRun,
  type QueuedFollowupReplyBatch,
} from "./queue/types.js";
import { prepareReplyAgentTurn } from "./reply-agent-turn-preparation.js";
import { bindReplyOperationTyping } from "./reply-run-typing.js";
import { runWithReplyOperationLifecycleAdmission } from "./reply-turn-admission-lifecycle.js";
import type { AdmittedFollowupTurn, FollowupRunnerParams } from "./reply-turn-admission.types.js";
import { isRoutableChannel, routeReply } from "./route-reply.js";
import { recordStalledRetryCompletion } from "./stalled-retry-completion.js";
import {
  isReplyOperationStalledBeforeOutput,
  resolveStalledTurnNoticeText,
} from "./stalled-turn-recovery.js";
import { createTypingSignaler } from "./typing-mode.js";
import { createTypingController, type TypingController } from "./typing.js";

type FollowupDrainDisposition = { kind: "consumed" } | { kind: "retry"; error: unknown };

type FollowupCompletion = Exclude<QueuedFollowupReplyBatch["completion"], { kind: "progress" }>;

function resolveFollowupCompletion(
  outcome: AgentTurnExecutionResult["outcome"],
): FollowupCompletion {
  const meta = outcome.kind === "settled" ? outcome.result.meta : undefined;
  const failed =
    outcome.kind === "rejected" || (outcome.kind === "settled" && outcome.status === "failed");
  const terminal = buildAgentRunTerminalOutcomeFromLifecycleEvent({
    phase: failed ? "error" : "end",
    data: {
      aborted: outcome.kind === "aborted" || meta?.aborted,
      stopReason:
        outcome.kind === "aborted"
          ? outcome.reason === "user"
            ? "aborted"
            : outcome.reason
          : meta?.stopReason,
      timeoutPhase: meta?.timeoutPhase,
      providerStarted: meta?.providerStarted,
      livenessState: meta?.livenessState,
      error:
        outcome.kind === "rejected"
          ? outcome.payload.text
          : outcome.kind === "settled" && outcome.status === "failed"
            ? (outcome.terminalFailurePayload?.text ?? meta?.error?.message)
            : meta?.error?.message,
    },
  });
  const classification = classifyAgentRunTerminalOutcome(terminal);
  const stopReason = terminal.stopReason ? { stopReason: terminal.stopReason } : {};
  if (classification === "cancellation") {
    return { kind: "aborted", ...stopReason };
  }
  if (classification === "failure" || classification === "timeout") {
    return {
      kind: "failed",
      error: terminal.error ?? "Follow-up failed.",
      ...(outcome.kind === "rejected" && outcome.payload.text
        ? { notice: outcome.payload.text }
        : {}),
      ...stopReason,
      ...(classification === "timeout" ? { errorKind: "timeout" } : {}),
    };
  }
  return { kind: "completed", ...stopReason };
}

export function createFollowupTyping(
  opts: FollowupRunnerParams["opts"],
  queued: FollowupRun,
): TypingController {
  return createTypingController({
    onReplyStart: opts?.onReplyStart,
    onCleanup: opts?.onTypingCleanup,
    typingIntervalSeconds: queued.run.config.agents?.defaults?.typingIntervalSeconds,
    keepalive: opts?.typingKeepalive ?? true,
    log: defaultRuntime.log,
  });
}

function createFollowupAdmissionTyping(
  defaults: FollowupRunnerParams,
): (turn?: AdmittedFollowupTurn) => Promise<void> {
  return async (turn) => {
    if (!turn) {
      return;
    }
    bindReplyOperationTyping(turn.operation, defaults.typing);
    await createTypingSignaler({
      typing: defaults.typing,
      mode: resolveFollowupTypingMode(turn, defaults),
    }).signalRunStart();
  };
}

export function createFollowupRunner(
  initialDefaults: Omit<FollowupRunnerParams, "typing">,
): (queued: FollowupRun) => Promise<void> {
  const resolveGatewayContext = Object.hasOwn(initialDefaults, "resolveGatewayContext")
    ? initialDefaults.resolveGatewayContext
    : getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext;
  const runnerDefaults = { ...initialDefaults, resolveGatewayContext };
  const runFollowup = (queued: FollowupRun): Promise<void> =>
    withoutRequiredSessionPlacement(() =>
      withoutSessionTranscriptReadFence(() =>
        runWithAgentWorkspaceReadiness(undefined, () =>
          withPluginRuntimeGatewayContextResolver(
            resolveGatewayContext,
            () =>
              executeFollowup(queued, {
                ...runnerDefaults,
                typing: createFollowupTyping(runnerDefaults.opts, queued),
              }),
            {
              inheritRequestScope: false,
            },
          ),
        ),
      ),
    );
  const executeFollowup = async (
    queued: InternalFollowupRun,
    defaults: FollowupRunnerParams,
  ): Promise<void> => {
    let disposition: FollowupDrainDisposition = { kind: "retry", error: undefined };
    let operation: ReplyOperation | undefined;
    let admittedTurn: AdmittedFollowupTurn | undefined;
    let activitySummaryCompletion: SessionActivitySummaryCompletion | undefined;
    let terminalPayloads: ReplyPayload[] = [];
    let progressContinuation: ProgressContinuationCapability | undefined;
    let completion: FollowupCompletion = { kind: "completed" };
    let executionEntered = false;
    let withheld = false;
    let withheldError: unknown;
    let refusal: OperatorRefusalError | undefined;
    let refusalNotice: string | undefined;
    const hasSurvivingSources = () => {
      const claim = queued.controllerClaim ?? queued.controllerInput?.claim;
      return Boolean(
        claim &&
        claim.sources.length > 1 &&
        claim.sources.some(
          (source) => !isFollowupRunAborted(source) && !source.controllerInput?.retirementRequested,
        ),
      );
    };
    let visibleReplySent = false;
    let terminalReplySent = false;
    let deliveryPending = false;
    let sourceRetryPending = false;
    const followupExecRequestOwners = new Set<ExecRequestOwner>(
      queued.run.internalEventExecution?.execRequestOwners ?? [],
    );
    const onExecRequestOwnersCaptured = (owners: readonly ExecRequestOwner[]) => {
      for (const owner of owners) {
        if (terminalReplySent) {
          owner.unansweredUserReply = false;
        } else {
          followupExecRequestOwners.add(owner);
        }
      }
    };
    const onObservedReplyDelivery = async (terminal = true) => {
      const firstTerminal = terminal && !terminalReplySent;
      terminalReplySent ||= terminal;
      if (terminal) {
        setExecRequestOwnersUnansweredUserReply([...followupExecRequestOwners], false);
      }
      visibleReplySent = true;
      if (firstTerminal) {
        await defaults.opts?.onObservedReplyDelivery?.();
      }
    };
    const deliverProgress = async (
      turn: AdmittedFollowupTurn,
      payloads: ReplyPayload[],
      kind: "tool" | "block",
    ) => {
      const delivery = await deliverFollowupDecision({
        decision: { kind: "deliver", payloads },
        turn,
        defaults,
        runId: turn.runId,
        runFollowup,
        kind,
        onObservedReplyDelivery,
      });
      deliveryPending ||= delivery.kind === "pending";
    };
    const endDeliveryCorrelations = (queued.deliveryCorrelations ?? [])
      .map((correlation) => correlation.begin())
      .filter((end) => typeof end === "function");
    try {
      queued.operatorAuthority?.signal?.throwIfAborted();
      if (isFollowupRunAborted(queued)) {
        disposition = hasSurvivingSources()
          ? { kind: "retry", error: queued.abortSignal?.reason }
          : { kind: "consumed" };
        return;
      }
      const admission = await prepareReplyAgentTurn({
        queued,
        defaults,
        onOperationOwned: (owned) => {
          operation = owned;
        },
        signalRunStart: createFollowupAdmissionTyping(defaults),
      });
      if (admission.kind === "skipped") {
        operation = admission.operation;
        const recorder = queued.userTurnTranscriptRecorder;
        if (
          admission.reason === "lifecycle-invalidated" &&
          recorder?.getPendingInputMessage?.() &&
          !recorder.hasPersisted()
        ) {
          const notice =
            "OpenClaw did not run your queued message. This chat changed before it could start. Send it again.";
          try {
            recorder.markBlocked();
            recorder.finishPendingInput?.("cancelled", "failed");
            await recorder.waitForPendingInputSettlement?.();
          } catch (settlementError) {
            defaultRuntime.error?.(
              `followup queue: pending input settlement failed: ${formatErrorMessage(settlementError)}`,
            );
          }
          if (queued.run.sessionKey) {
            const storePath =
              queued.controllerInput?.target?.storeScope ??
              defaults.storePath ??
              resolveSessionStorePathCore(queued.run.config.session?.store, {
                agentId: queued.run.agentId,
              });
            try {
              const current = storePath
                ? await readSessionEntryInWorker({
                    storePath,
                    sessionKey: queued.run.sessionKey,
                  })
                : undefined;
              await recordGatewaySessionRunFailure({
                target: {
                  agentId: queued.run.agentId,
                  sessionKey: queued.run.sessionKey,
                  sessionId: current?.sessionId ?? queued.run.sessionId,
                  storePath,
                },
                runId:
                  queued.sourceTurnId ??
                  queued.messageId ??
                  `${queued.run.sessionId}:${queued.enqueuedAt}`,
                error: notice,
                notice,
              });
            } catch (recordingError) {
              defaultRuntime.error?.(
                `followup queue: withheld outcome recording failed: ${formatErrorMessage(recordingError)}`,
              );
            }
          }
        }
        disposition =
          admission.reason === "aborted" && hasSurvivingSources()
            ? { kind: "retry", error: queued.abortSignal?.reason }
            : { kind: "consumed" };
        return;
      }
      const turn: AdmittedFollowupTurn = admission.turn;
      operation = turn.operation;
      admittedTurn = turn;
      if (admission.kind === "observed") {
        disposition = { kind: "consumed" };
        return;
      }
      if (turn.session.kind === "session" && turn.session.storePath) {
        activitySummaryCompletion =
          resolveGatewayContext?.()?.sessionActivitySummaries?.beginCompletion(
            {
              agentId: turn.queued.run.agentId,
              key: turn.session.key,
              storePath: turn.session.storePath,
            },
            turn.session.current(),
          );
      }
      const admittedGoalBudget = captureSessionGoalBudget(turn.session.current()?.goal);
      const admittedEntry: InternalSessionEntry | undefined = turn.session.current();
      const previousWriterRunId = admittedEntry?.activeWriterRunId;
      executionEntered = true;
      commitQueuedReplyTakeover(queued.controllerClaim ?? queued.controllerInput?.claim);
      const execution = await runWithReplyOperationLifecycleAdmission(turn.operation, () =>
        executeFollowupTurn({
          turn,
          defaults,
          onToolResult: (payload) => deliverProgress(turn, [payload], "tool"),
          onCompactionNoticePayload: (payload) => deliverProgress(turn, [payload], "block"),
          onExecRequestOwnersCaptured,
        }),
      );
      disposition = { kind: "consumed" };
      const { outcome } = execution.execution;
      completion =
        turn.queued.stalledTurnRecovery === true &&
        isReplyOperationStalledBeforeOutput(turn.operation)
          ? recordStalledRetryCompletion(
              { kind: "failed", error: resolveStalledTurnNoticeText(turn.operation) },
              {
                sessionId: turn.operation.sessionId,
                previousWriterRunId,
                target: turn.queued.controllerInput?.target,
                partialRejected: outcome.kind === "aborted" && outcome.partialRejected === true,
              },
            )
          : resolveFollowupCompletion(outcome);
      try {
        await execution.progress.drain();
      } catch (error) {
        if (completion.kind === "completed") {
          completion = { kind: "failed", error: formatErrorMessage(error) };
        }
        defaultRuntime.error?.(
          `followup queue: progress presentation failed after execution: ${formatErrorMessage(error)}`,
        );
        operation.fail("run_failed", error);
      }
      if (
        execution.execution.outcome.kind === "settled" &&
        hasCompletedSourceReplyDeliveryEvidence(execution.execution.outcome.result)
      ) {
        await onObservedReplyDelivery();
      }
      const deliveryOpts = {
        ...defaults.opts,
        sourceReplyDeliveryMode: turn.queued.run.sourceReplyDeliveryMode,
        resolveReplyDelivery: turn.queued.runObservers?.resolveReplyDelivery,
        resolveReplyDeliveryFacts: turn.queued.runObservers?.resolveReplyDeliveryFacts,
        commentaryPayloadsEnabled: execution.commentaryPayloadsEnabled,
        onObservedReplyDelivery,
      };
      const { decision, accounting: completedAccounting } = await withAgentTurnCompletion(
        {
          agentId: turn.queued.run.agentId,
          storePath: turn.session.kind === "session" ? turn.session.storePath : undefined,
          sessionKey: turn.session.kind === "session" ? turn.session.key : undefined,
          entry: turn.session.current(),
          writer: execution.execution.outcome.sessionWriter,
          operation: turn.operation,
          activitySummaryCompletion,
          publish: (entry) => turn.session.publish(entry),
        },
        async (turnCompletion) => {
          const accounting = await accountFollowupTurn({
            turn,
            defaults,
            execution,
            admittedGoalBudget,
            completion: turnCompletion,
          });
          const resolved = await resolveFollowupDeliveryDecision({
            turn,
            execution: execution.execution,
            accounting,
            opts: deliveryOpts,
          });
          await turnCompletion?.complete();
          return { decision: resolved, accounting };
        },
      );
      if (decision.kind === "deliver") {
        for (const payload of decision.payloads) {
          progressContinuation = getReplyPayloadMetadata(payload)?.progressContinuation;
          if (progressContinuation) {
            break;
          }
        }
      }
      if (
        completion.kind === "completed" &&
        decision.kind === "suppress" &&
        (decision.reason === "silent" || decision.reason === "message-tool-only")
      ) {
        completion = { ...completion, allowCanvasOnly: true };
      }
      const delivery = await deliverFollowupDecision({
        decision,
        turn,
        defaults,
        runId: execution.execution.runId,
        runFollowup,
        onObservedReplyDelivery,
      });
      terminalPayloads = delivery.kind === "source-retry" ? [] : delivery.payloads;
      deliveryPending ||= delivery.kind === "pending";
      sourceRetryPending = delivery.kind === "source-retry";
      if (
        completion.kind === "completed" &&
        completedAccounting &&
        turn.session.kind === "session" &&
        turn.session.storePath
      ) {
        const { key: sessionKey, storePath } = turn.session;
        await withSessionControllerOwner(turn.operation, () =>
          enqueueTurnSuccessor({
            admittedGoalId: admittedGoalBudget?.id,
            goalActive: completedAccounting.activeSessionEntry?.goal?.status === "active",
            base: turn.queued,
            result: completedAccounting.runResult,
            expectedSession: completedAccounting.expectedSession,
            sessionKey,
            storePath,
            reader: getReplyOperationSessionReader(turn.operation),
            queueKey: turn.queued.run.sessionKey ?? sessionKey,
            settings: resolveQueueSettings({
              cfg: turn.config,
              sessionEntry: turn.session.current(),
              channel: turn.queued.originatingChannel,
            }),
            sourceRunId: turn.runId,
            operation: turn.operation,
            runFollowup,
          }),
        );
      }
    } catch (error) {
      const causes = collectErrorGraphCandidates(error, readErrorCauses);
      refusal = admittedTurn
        ? undefined
        : causes.find((cause) => cause instanceof OperatorRefusalError);
      // An automatic successor carries no user input; name the stopped continuation instead.
      refusalNotice =
        refusal && (queued.planFollowup || queued.goalContinuation)
          ? operatorRefusalText(refusal.refusal, "continue this work automatically")
          : refusal?.message;
      const authorityLost =
        queued.operatorAuthority?.signal?.aborted === true ||
        refusal !== undefined ||
        causes.some((cause) => cause instanceof CronDeliveryAuthorityError);
      const recorder = queued.userTurnTranscriptRecorder;
      const unrecoverableQueuedInputCause = !authorityLost
        ? causes.find((cause) => {
            if (!(cause instanceof Error)) {
              return false;
            }
            return (
              cause.message === "Session reader validation is no longer current" ||
              cause.message === "session changed before durable user-turn admission" ||
              cause.message ===
                "User turn transcript identity changed before its admitted storage write"
            );
          })
        : undefined;
      const unrecoverableQueuedInput =
        Boolean(recorder?.getPendingInputMessage?.()) &&
        !recorder?.hasPersisted() &&
        unrecoverableQueuedInputCause instanceof Error;
      if (unrecoverableQueuedInput) {
        refusalNotice =
          unrecoverableQueuedInputCause.message ===
          "session changed before durable user-turn admission"
            ? "OpenClaw did not run your queued message. This chat changed before it could start. Send it again."
            : "OpenClaw did not run your queued message. OpenClaw couldn't save it. Send it again.";
      }
      if (
        !authorityLost &&
        !unrecoverableQueuedInput &&
        ((queued.run.internalEventExecution &&
          (executionEntered ||
            (queued.controllerClaim ?? queued.controllerInput?.claim)?.retryBeforeExecution !==
              true)) ||
          (operation?.result?.kind === "aborted" && operation.result.code === "aborted_by_user"))
      ) {
        disposition =
          !queued.run.internalEventExecution && hasSurvivingSources()
            ? { kind: "retry", error }
            : { kind: "consumed" };
        queued.run.internalEventExecution?.onFailed?.(error);
        completion = queued.run.internalEventExecution
          ? { kind: "failed", error: formatErrorMessage(error) }
          : resolveFollowupCompletion({ kind: "aborted", reason: "user" });
      } else if (authorityLost || unrecoverableQueuedInput || disposition.kind === "consumed") {
        disposition = { kind: "consumed" };
        withheld = authorityLost || unrecoverableQueuedInput;
        withheldError = error;
        completion = {
          kind: "failed",
          error: formatErrorMessage(error),
          ...(authorityLost || unrecoverableQueuedInput
            ? {
                notice:
                  refusalNotice ??
                  `withheld: ${truncateSessionRunError(sanitizeSessionRunError(error), 512)}`,
              }
            : {}),
        };
        if (unrecoverableQueuedInput) {
          try {
            recorder?.markBlocked();
            recorder?.finishPendingInput?.("cancelled", "failed");
            await recorder?.waitForPendingInputSettlement?.();
          } catch (settlementError) {
            defaultRuntime.error?.(
              `followup queue: pending input settlement failed: ${formatErrorMessage(settlementError)}`,
            );
          }
        }
        if (!withheld) {
          defaultRuntime.error?.(
            `followup queue: input withheld; refusing replay: ${formatRawErrorMessage(error)}`,
          );
        }
        operation?.fail("run_failed", error);
      } else {
        disposition = { kind: "retry", error };
      }
    } finally {
      defaults.typing.markRunComplete();
      defaults.typing.markDispatchIdle();
      const claim = queued.controllerClaim ?? queued.controllerInput?.claim;
      if (
        disposition.kind === "retry" &&
        claim &&
        (executionEntered || !deferSessionControllerClaimBeforeExecution(claim))
      ) {
        completion = { kind: "failed", error: formatErrorMessage(disposition.error) };
        operation?.fail("run_failed", disposition.error);
        disposition = { kind: "consumed" };
      }
      activitySummaryCompletion?.release();
      const sourceDisposition = (admittedTurn?.queued ?? queued).queuedFollowupReplyDisposition;
      if (withheld && completion.kind === "failed") {
        const revoked = collectErrorGraphCandidates(withheldError, readErrorCauses).find(
          (cause): cause is CronDeliveryAuthorityError =>
            cause instanceof CronDeliveryAuthorityError,
        );
        const fence = revoked?.fence ?? queued.run.scheduledAutomation?.deliveryAttemptFence;
        const runId =
          admittedTurn?.runId ??
          queued.sourceTurnId ??
          queued.messageId ??
          `${queued.run.sessionId}:${queued.enqueuedAt}`;
        const sessionKey = queued.run.sessionKey ?? defaults.sessionKey;
        const identifiers = {
          sessionKey,
          jobId: revoked?.jobId ?? queued.run.scheduledAutomation?.job.id,
          runId,
        };
        const recordings: Array<{ path: string; record: () => Promise<void> }> = [];
        const nonOutcomes: string[] = [];
        const { error, notice } = completion;
        const recordWithheld = fence?.recordWithheld;
        if (recordWithheld) {
          recordings.push({
            path: "history",
            record: () => recordWithheld({ runId, sessionKey, error }),
          });
        } else {
          nonOutcomes.push(
            fence ? "history: fence has no recordWithheld" : "history: no cron receipt handle",
          );
        }
        if (sessionKey && queued.run.sessionId) {
          recordings.push({
            path: "session-notice",
            record: () =>
              recordGatewaySessionRunFailure({
                target: {
                  agentId: queued.run.agentId,
                  sessionKey,
                  sessionId: queued.run.sessionId,
                  storePath:
                    queued.controllerInput?.target?.storeScope ??
                    defaults.storePath ??
                    resolveSessionStorePathCore(queued.run.config.session?.store, {
                      agentId: queued.run.agentId,
                    }),
                },
                runId,
                error,
                notice,
                ...(refusalNotice ? { summaryAsTitle: true as const } : {}),
              }),
          });
        } else {
          nonOutcomes.push("session-notice: no session target");
        }
        const outcomes = await Promise.all(
          recordings.map(async ({ path, record }) => {
            try {
              await record();
              return path;
            } catch (recordingError) {
              defaultRuntime.error?.(
                `followup queue: withheld outcome recording failed: ${JSON.stringify({ ...identifiers, path, error: formatRawErrorMessage(recordingError) })}`,
              );
              return undefined;
            }
          }),
        );
        const recorded = outcomes.filter((path) => path !== undefined);
        defaultRuntime.error?.(
          `followup queue: input withheld; refusing replay: ${JSON.stringify({ ...identifiers, reason: formatRawErrorMessage(withheldError), recorded: recorded.length ? recorded : "none", nonOutcomes })}`,
        );
      }
      if (disposition.kind === "consumed") {
        const origin = queued.originatingChannel;
        try {
          if ((admittedTurn || withheld) && sourceDisposition?.kind === "deliver") {
            await sourceDisposition.deliver({
              kind: "queued-followup",
              runId: admittedTurn?.runId ?? queued.sourceTurnId ?? queued.messageId ?? "",
              originatingChannel: (admittedTurn?.queued ?? queued).originatingChannel,
              payloads: terminalPayloads,
              completion,
            });
          } else if (
            refusalNotice &&
            !sourceDisposition &&
            queued.run.sessionEventOrigin?.deliver !== false &&
            isRoutableChannel(origin) &&
            queued.originatingTo &&
            queued.currentInboundEventKind !== "room_event"
          ) {
            const cfg =
              queued.readAdmissionConfig?.() ?? selectLiveRuntimeConfig(queued.run.config);
            const sessionKey = queued.run.sessionKey;
            const entry =
              sessionKey && defaults.storePath
                ? await readSessionEntryInWorker({ storePath: defaults.storePath, sessionKey })
                : defaults.sessionStore?.[sessionKey ?? ""];
            const sendPolicy = resolveSendPolicy({
              cfg,
              entry,
              sessionKey: queued.run.runtimePolicySessionKey ?? sessionKey,
              channel: origin,
              chatType: normalizeChatType(queued.originatingChatType ?? queued.run.chatType),
            });
            const result =
              sendPolicy === "allow"
                ? await routeReply({
                    payload: { text: refusalNotice, isError: true },
                    channel: origin,
                    to: queued.originatingDeliveryTo ?? queued.originatingTo,
                    agentId: queued.run.agentId,
                    sessionKey,
                    accountId: queued.originatingAccountId,
                    threadId: queued.originatingThreadId,
                    cfg,
                    mirror: false,
                    replyKind: "final",
                  })
                : undefined;
            if (result && !result.ok) {
              defaultRuntime.error?.(
                `followup queue: refusal notice delivery failed: ${result.error ?? "no visible delivery"}`,
              );
            }
          }
        } catch (error) {
          completion = { kind: "failed", error: formatErrorMessage(error) };
          defaultRuntime.error?.(
            `followup queue: completion delivery failed; refusing replay: ${formatErrorMessage(error)}`,
          );
          operation?.fail("run_failed", error);
        }
      }
      try {
        if (admittedTurn) {
          await settleQueuedFollowupPresentation(
            defaults.opts?.onQueuedFollowupSettled,
            completion.kind === "completed" && operation?.result?.kind === "failed"
              ? "failed"
              : completion.kind,
            terminalReplySent,
          );
        }
      } finally {
        progressContinuation?.close();
      }
      for (const end of endDeliveryCorrelations.toReversed()) {
        try {
          end(
            disposition.kind === "consumed" &&
              (!sourceRetryPending || visibleReplySent || completion.kind === "failed") &&
              sourceDisposition?.kind !== "deliver"
              ? {
                  visibleReplySent,
                  failed: !admittedTurn || completion.kind === "failed",
                  completed: Boolean(admittedTurn) && completion.kind === "completed",
                  ...(deliveryPending ? { transportPending: true } : {}),
                }
              : undefined,
          );
        } catch (error) {
          defaultRuntime.error?.(
            `followup queue: delivery correlation cleanup failed: ${formatErrorMessage(error)}`,
          );
        }
      }
      if (disposition.kind === "consumed") {
        if (claim) {
          claim.retryBeforeExecution = false;
          if (!claim.operation && completion.kind === "failed") {
            claim.failedBeforeExecution = true;
          }
        }
        completeFollowupRunLifecycle(queued);
      }
      if (admittedTurn?.runId) {
        clearAgentRunContext(admittedTurn.runId);
      }
      try {
        await admittedTurn?.releaseSourceAdmission?.();
      } finally {
        operation?.complete();
      }
    }

    if (disposition.kind === "retry") {
      throw disposition.error;
    }
  };
  return runFollowup;
}
