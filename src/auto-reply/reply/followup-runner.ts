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
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { readSessionEntryInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { withoutSessionTranscriptReadFence } from "../../config/sessions/session-transcript-read-fence.js";
import { CronDeliveryAuthorityError } from "../../cron/delivery-attempt-fence.js";
import { OperatorRefusalError } from "../../gateway/operator-refusal.js";
import type { SessionActivitySummaryCompletion } from "../../gateway/session-activity-summary-completion.js";
import { clearAgentRunContext } from "../../infra/agent-run-registry.js";
import {
  collectErrorGraphCandidates,
  formatErrorMessage,
  readErrorCauses,
} from "../../infra/errors.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayContextResolver,
} from "../../plugins/runtime/gateway-request-scope.js";
import { defaultRuntime } from "../../runtime.js";
import { resolveSendPolicy } from "../../sessions/send-policy.js";
import { withSessionControllerOwner } from "../../sessions/session-controller.context.js";
import type { ReplyOperation } from "../../sessions/session-controller.js";
import { deferSessionControllerClaimBeforeExecution } from "../../sessions/session-controller.mailbox-claim.js";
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
import { resolveFollowupCurrentMessageId } from "./agent-runner-utils.js";
import { createCompactionNoticePayload } from "./compaction-notice.js";
import { deliverFollowupDecision, resolveFollowupDeliveryDecision } from "./followup-delivery.js";
import { settleQueuedFollowupPresentation } from "./followup-presentation.js";
import { executeFollowupTurn } from "./followup-turn-execution.js";
import { readCreatedGoalContinuationId } from "./goal-continuation-return.js";
import { enqueueTurnSuccessor, createGoalContinuationReturn } from "./goal-continuation.js";
import { completeFollowupRunLifecycle, type FollowupRun } from "./queue.js";
import { resolveQueueSettings } from "./queue/settings-runtime.js";
import {
  isFollowupRunAborted,
  type InternalFollowupRun,
  type QueuedFollowupReplyBatch,
} from "./queue/types.js";
import {
  prepareReplyAgentTurn,
  type AdmittedFollowupTurn,
  type FollowupRunnerParams,
} from "./reply-agent-turn-preparation.js";
import { runWithReplyOperationLifecycleAdmission } from "./reply-turn-admission-lifecycle.js";
import { isRoutableChannel, routeReply } from "./route-reply.js";
import {
  isReplyOperationStalledBeforeOutput,
  resolveStalledTurnNoticeText,
} from "./stalled-turn-recovery.js";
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

/** The dispatch that queued an input sealed its typing on return; the input owns fresh typing. */
export function createFollowupTyping(
  opts: FollowupRunnerParams["opts"],
  queued: FollowupRun,
): TypingController {
  return createTypingController({
    onReplyStart: opts?.onReplyStart,
    onCleanup: opts?.onTypingCleanup,
    onOpenSuccessor: opts?.onTypingRevive,
    typingIntervalSeconds: queued.run.config.agents?.defaults?.typingIntervalSeconds,
    keepalive: opts?.typingKeepalive ?? true,
    log: defaultRuntime.log,
  });
}

export function createFollowupRunner(
  initialDefaults: Omit<FollowupRunnerParams, "typing">,
): (queued: FollowupRun) => Promise<void> {
  const resolveGatewayContext = Object.hasOwn(initialDefaults, "resolveGatewayContext")
    ? initialDefaults.resolveGatewayContext
    : getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext;
  const runnerDefaults = { ...initialDefaults, resolveGatewayContext };
  // Follow-ups retain the host owner, never the invoking turn's transcript or request scope.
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
    const admissionNotices: ReplyPayload[] = [];
    let completion: FollowupCompletion = { kind: "completed" };
    let executionEntered = false;
    // A revoked input settles visibly through its source, also before turn admission.
    let withheld = false;
    let withheldError: unknown;
    // An admission refusal before the turn starts carries the person's sentence from the cause table.
    let refusal: OperatorRefusalError | undefined;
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
    let deliveryPending = false;
    let sourceRetryPending = false;
    const onObservedReplyDelivery = async () => {
      if (visibleReplySent) {
        return;
      }
      visibleReplySent = true;
      await defaults.opts?.onObservedReplyDelivery?.();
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
    // Admitted turns must not reuse a controller sealed by the predecessor dispatch.
    let activeTyping = defaults.typing;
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
      const deliverCompactionNotice = async (
        payload: ReplyPayload,
        phase: import("./compaction-notice.js").CompactionNoticePhase,
        turn: AdmittedFollowupTurn,
      ) => {
        const source = turn.queued.queuedFollowupReplyDisposition;
        if (
          phase !== "memory_flush_degraded" &&
          source?.kind === "deliver" &&
          source.deliver.ownsCompletion?.(turn.queued.originatingChannel)
        ) {
          admissionNotices.push(payload);
          return;
        }
        await deliverProgress(turn, [payload], "block");
      };
      const admission = await prepareReplyAgentTurn({
        queued,
        defaults,
        onOperationOwned: (owned) => {
          operation = owned;
        },
        onCompactionNotice: async (phase, text, turn) => {
          await deliverCompactionNotice(
            createCompactionNoticePayload({
              phase,
              text,
              currentMessageId: resolveFollowupCurrentMessageId(turn.queued),
            }),
            phase,
            turn,
          );
        },
      });
      if (admission.kind === "skipped") {
        operation = admission.operation;
        disposition =
          admission.reason === "aborted" && hasSurvivingSources()
            ? { kind: "retry", error: queued.abortSignal?.reason }
            : { kind: "consumed" };
        return;
      }
      const turn: AdmittedFollowupTurn = admission.turn;
      operation = turn.operation;
      admittedTurn = turn;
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
      const initialSessionEntry = turn.session.current();
      const initialGoal = initialSessionEntry?.goal;
      // Queued user input can explicitly start the next goal after completion.
      const initialGoalId = initialGoal?.status === "complete" ? undefined : initialGoal?.id;
      const runWithGoalReturn = createGoalContinuationReturn(
        turn.session.kind === "session" && turn.session.storePath && initialSessionEntry
          ? {
              base: turn.queued,
              initialGoalId:
                initialSessionEntry.goal?.status === "active" ? initialGoalId : undefined,
              expectedSession: initialSessionEntry,
              sessionKey: turn.session.key,
              storePath: turn.session.storePath,
              queueKey: turn.queued.run.sessionKey ?? turn.session.key,
              settings: resolveQueueSettings({
                cfg: turn.config,
                sessionEntry: initialSessionEntry,
                channel: turn.queued.originatingChannel,
              }),
              operation: turn.operation,
              runFollowup,
            }
          : undefined,
      );
      executionEntered = true;
      // Admitted turns must not reuse a controller sealed by the predecessor dispatch.
      const turnTyping = defaults.typing.createSuccessor?.() ?? defaults.typing;
      activeTyping = turnTyping;
      const turnDefaults =
        turnTyping === defaults.typing ? defaults : { ...defaults, typing: turnTyping };
      // Nested backend preparation borrows this successor, never the waking predecessor.
      const execution = await runWithReplyOperationLifecycleAdmission(turn.operation, () =>
        runWithGoalReturn(() =>
          executeFollowupTurn({
            turn,
            defaults: turnDefaults,
            onToolResult: (payload) => deliverProgress(turn, [payload], "tool"),
            onCompactionNoticePayload: (payload) => deliverProgress(turn, [payload], "block"),
          }),
        ),
      );
      // A closed execution result is terminal queue work. Commit consumption
      // before accounting/delivery so their failures cannot replay model or tool effects.
      disposition = { kind: "consumed" };
      completion =
        turn.queued.stalledTurnRecovery === true &&
        isReplyOperationStalledBeforeOutput(turn.operation)
          ? // A watchdog stall is a failure, not a user cancel: source owners
            // surface its last-resort notice through their terminal error.
            { kind: "failed", error: resolveStalledTurnNoticeText(turn.operation) }
          : resolveFollowupCompletion(execution.execution.outcome);
      try {
        await execution.progress.drain();
      } catch (error) {
        if (completion.kind === "completed") {
          completion = { kind: "failed", error: formatErrorMessage(error) };
        }
        // Execution already settled; replaying the queued prompt could duplicate side effects.
        defaultRuntime.error?.(
          `followup queue: progress presentation failed after execution: ${formatErrorMessage(error)}`,
        );
        operation.fail("run_failed", error);
      }
      // Admission can fail after compaction. Publish its notices only once this
      // execution is consumed and its terminal delivery owner can close the run.
      if (
        admissionNotices.length > 0 &&
        turn.sendPolicy === "allow" &&
        turn.queued.currentInboundEventKind !== "room_event"
      ) {
        await deliverProgress(turn, admissionNotices, "block");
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
      const { decision, accounting: completedAccounting } = await runWithGoalReturn(() =>
        withAgentTurnCompletion(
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
        ),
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
      // Source recovery has its own queued callback; this execution still closes once.
      terminalPayloads = delivery.kind === "source-retry" ? [] : delivery.payloads;
      deliveryPending ||= delivery.kind === "pending";
      sourceRetryPending = delivery.kind === "source-retry";
      // Gateway final batches are returned above, not delivered: their one-shot
      // source owner settles in finally. Allocate its successor before that boundary.
      if (
        completion.kind === "completed" &&
        completedAccounting &&
        turn.session.kind === "session" &&
        turn.session.storePath
      ) {
        const { key: sessionKey, storePath } = turn.session;
        await withSessionControllerOwner(turn.operation, () =>
          enqueueTurnSuccessor({
            goalActive: completedAccounting.activeSessionEntry?.goal?.status === "active",
            base: turn.queued,
            result: completedAccounting.runResult,
            initialGoalId:
              runWithGoalReturn(() => readCreatedGoalContinuationId(turn.runId, turn.operation)) ??
              turn.queued.goalContinuation?.goalId ??
              initialGoalId,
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
      // A retired cron delivery is terminal like Stop: withhold, record, never replay. So is an
      // admission refusal before the turn starts; the person sees its sentence, not a log line.
      const causes = collectErrorGraphCandidates(error, readErrorCauses);
      refusal = admittedTurn
        ? undefined
        : causes.find((cause) => cause instanceof OperatorRefusalError);
      const authorityLost =
        queued.operatorAuthority?.signal?.aborted === true ||
        refusal !== undefined ||
        causes.some((cause) => cause instanceof CronDeliveryAuthorityError);
      if (
        !authorityLost &&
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
      } else if (authorityLost || disposition.kind === "consumed") {
        // Revoked input is terminal and visible; retrying it would hold the queue indefinitely.
        disposition = { kind: "consumed" };
        withheld = authorityLost;
        withheldError = error;
        completion = {
          kind: "failed",
          error: formatErrorMessage(error),
          ...(authorityLost
            ? {
                notice:
                  refusal?.message ??
                  `withheld: ${truncateSessionRunError(sanitizeSessionRunError(error), 512)}`,
              }
            : {}),
        };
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
            refusal &&
            !sourceDisposition &&
            queued.run.sessionEventOrigin?.deliver !== false &&
            isRoutableChannel(origin) &&
            queued.originatingTo &&
            queued.currentInboundEventKind !== "room_event"
          ) {
            // A channel input refused before its turn hears why where it was sent, like a reply,
            // under the send policy current now (admission read the same live config).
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
                    payload: { text: refusal.message, isError: true },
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
            completion.kind,
          );
        }
      } finally {
        progressContinuation?.close();
      }
      for (const end of endDeliveryCorrelations.toReversed()) {
        try {
          end(
            // Source-owned batches settle through their own owner, whose void callback is not a receipt.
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
        activeTyping.markRunComplete();
        activeTyping.markDispatchIdle();
      }
    }

    if (disposition.kind === "retry") {
      throw disposition.error;
    }
  };
  return runFollowup;
}
