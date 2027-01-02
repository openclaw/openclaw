import {
  getReplyPayloadMetadata,
  isReplyPayloadTerminalContent,
  markReplyPayloadForSourceSuppressionDelivery,
  setReplyPayloadMetadata,
  type ReplyPayloadMetadata,
} from "../../../auto-reply/reply-payload.js";
import type { SessionTranscriptWriterFence } from "../../../config/sessions/transcript-write-context.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { captureModelCostPricing } from "../../../model-catalog/usage-pricing.js";
import { estimateAggregateUsageCostAsync } from "../../../utils/usage-format.js";
import { resolveAdmittedRunActiveAssertion } from "../../admitted-run-context.js";
import {
  buildAgentRunTerminalOutcome,
  classifyAgentRunTerminalOutcome,
} from "../../agent-run-terminal-outcome.js";
import { runAgentHarnessSettledTurnFinalization } from "../../harness/selection.js";
import { SilentSettledTurnFinalizationError } from "../../harness/settled-turn-finalization-outcome.js";
import type { AgentHarnessImplementation } from "../../harness/types.js";
import {
  CUT_OFF_SUMMARY_NOTICE_TEXT,
  observeReplyDelivery,
  resolveReplyExpectation,
} from "../../reply-completion.js";
import { prepareSessionPlacementSandbox } from "../../session-placement-admission.js";
import { withSessionManagerWriteAssertion } from "../../sessions/session-manager-write-admission.js";
import { resolveAgentTimeoutMs } from "../../timeout.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../../tools/gateway-caller-context.js";
import { log } from "../logger.js";
import {
  mergeAttemptRunStatsIntoAccumulator,
  mergeUsageIntoAccumulator,
} from "../usage-accumulator.js";
import { resolveUncheckedFileChanges } from "./attempt-completion-check.js";
import { copyAttemptDeliveryState } from "./attempt-delivery-state.js";
import type { EmbeddedRunAttemptWithReceiptEvidence } from "./attempt-result.js";
import { resolveRuntimeModelAttempt } from "./backend.js";
import { normalizeAssistantUsageForContext, resolveLatestCallUsage } from "./helpers.js";
import {
  isSettledTurnCutOffByLengthLimit,
  resolveEmptyFinalization,
  resolveSettledTurnFinalizationRequest,
  shouldTreatEmptyAssistantReplyAsSilent,
} from "./incomplete-turn-recovery.js";
import type { createEmbeddedRunLaneController } from "./lane-controller.js";
import { preparePlacementReplyMedia } from "./placement-reply-media.js";
import { createCutOffSummaryNotice } from "./terminal-notices.js";
import {
  isEmbeddedRunTerminalTimeout,
  resolveEmbeddedRunAttemptTerminalOutcome,
  type EmbeddedRunTerminalState,
} from "./terminal-outcome.js";
import { prepareEmbeddedRunTerminal } from "./terminal-preparation.js";
import type { NativeAwareEmbeddedRunAttemptParams } from "./types.js";

type TerminalPreparationInput = Parameters<typeof prepareEmbeddedRunTerminal>[0];
type CreateAttemptControls = ReturnType<
  typeof createEmbeddedRunLaneController
>["createAttemptControls"];
const MAX_EMPTY_SETTLED_FINALIZATION_ATTEMPTS = 2;
type TerminalPreparationBase = Omit<
  TerminalPreparationInput,
  | "attempt"
  | "currentAttemptCompletedAssistant"
  | "sessionIdUsed"
  | "sessionFileUsed"
  | "lastRunPromptUsage"
  | "terminalState"
>;

type SettledTurnFinalizationOptions = {
  harness: AgentHarnessImplementation;
  modelApi: string | undefined;
  executionContract: string | undefined;
  hasTerminalToolPresentation: boolean;
};

async function prepareSettledTurnFinalization(
  input: TerminalPreparationInput,
  options: SettledTurnFinalizationOptions,
) {
  const { attempt } = input;
  let pricing: ReturnType<typeof captureModelCostPricing> | undefined;
  const priceTerminalUsage = async (prepared: ReturnType<typeof prepareEmbeddedRunTerminal>) => {
    const meta = prepared.agentMeta;
    if (meta.costUsd !== undefined || meta.usage?.costStatus === "partial") {
      return;
    }
    const costUsd = await estimateAggregateUsageCostAsync({
      usage: meta.usage,
      prepareCost: async () => {
        pricing ??= captureModelCostPricing(input.runParams.config, input.runParams.agentDir);
        return (await pricing).resolve(meta.provider, meta.model);
      },
    });
    if (costUsd !== undefined) {
      meta.costUsd = costUsd;
      if (meta.usage) {
        meta.usage.cost = { ...meta.usage.cost, total: costUsd };
      }
    } else if (meta.usage) {
      delete meta.usage.cost;
    }
  };
  const minimumAssistantMessageIndex = (attempt.answerSegments?.at(-1)?.messageEnd ?? -1) + 1;
  const observeSourceDelivery = async () => {
    let sourceReplyDeliveryState: TerminalPreparationInput["sourceReplyDeliveryState"];
    const resolveFacts = input.runParams.resolveReplyDeliveryFacts;
    const replyDeliveryState = await observeReplyDelivery(
      resolveFacts
        ? async (minimum) => {
            const facts = await resolveFacts(minimum);
            sourceReplyDeliveryState = facts.source;
            return facts.terminal;
          }
        : input.runParams.resolveReplyDelivery,
      minimumAssistantMessageIndex,
      (error) =>
        log.warn(
          `reply delivery observation failed; retaining custody: ${formatErrorMessage(error)}`,
        ),
    );
    return {
      replyDeliveryState,
      sourceReplyDeliveryState: sourceReplyDeliveryState ?? replyDeliveryState,
    };
  };
  const delivery = await observeSourceDelivery();
  const prepared = prepareEmbeddedRunTerminal({
    ...input,
    ...delivery,
  });
  await priceTerminalUsage(prepared);
  const prompt = resolveSettledTurnFinalizationRequest({
    runParams: input.runParams,
    attempt,
    activeErrorContext: input.activeErrorContext,
    modelApi: options.modelApi,
    executionContract: options.executionContract,
    payloadsWithToolMedia: prepared.payloadsWithToolMedia,
    recoveredFinalAssistantPayloadsAfterPromptTimeout:
      prepared.recoveredFinalAssistantPayloadsAfterPromptTimeout,
    hasTerminalToolPresentation: options.hasTerminalToolPresentation,
    terminalState: input.terminalState,
    replyDeliveryState: prepared.replyDeliveryState,
    settledTurnFinalizationAvailable:
      !input.runParams.providerReviewAcknowledgment &&
      typeof options.harness.finalizeSettledTurn === "function",
  });
  return { prepared, prompt, observeSourceDelivery, priceTerminalUsage };
}

export async function requestSettledTurnFinalizationContext(
  input: TerminalPreparationInput,
  options: SettledTurnFinalizationOptions,
  captureContext: () => Promise<
    EmbeddedRunAttemptWithReceiptEvidence["settledTurnFinalizationContext"]
  >,
): Promise<void> {
  const { prompt } = await prepareSettledTurnFinalization(input, options);
  if (prompt) {
    input.attempt.settledTurnFinalizationContext = await captureContext();
  }
}

export async function prepareTerminalWithSettledTurnFinalization(input: {
  initial: {
    attempt: EmbeddedRunAttemptWithReceiptEvidence;
    attemptAssistant: EmbeddedRunAttemptWithReceiptEvidence["lastAssistant"];
    currentAttemptCompletedAssistant: EmbeddedRunAttemptWithReceiptEvidence["currentAttemptCompletedAssistant"];
    sessionIdUsed: string;
    sessionFileUsed?: string;
    terminalState: EmbeddedRunTerminalState;
    attemptCompactionCount: number;
  };
  terminalBase: TerminalPreparationBase;
  lastRunPromptUsage: TerminalPreparationInput["lastRunPromptUsage"];
  finalization: {
    preparedAttempt: NativeAwareEmbeddedRunAttemptParams;
    sessionTarget?: NativeAwareEmbeddedRunAttemptParams["sessionTarget"];
    sessionWriterFence?: SessionTranscriptWriterFence;
    harness: AgentHarnessImplementation;
    modelApi: string | undefined;
    executionContract: string | undefined;
    hasTerminalToolPresentation: boolean;
    createAttemptControls: CreateAttemptControls;
    abortSignal: AbortSignal;
    waitForModel: (retry: { reason: "timeout"; closing: true }) => Promise<boolean>;
    onEmptyAnswer: () => void;
  };
}) {
  const initial = input.initial;
  const { preparedAttempt, sessionTarget, sessionWriterFence } = input.finalization;
  const committedSessionTarget =
    preparedAttempt.sessionTarget || sessionTarget || sessionWriterFence
      ? { ...preparedAttempt.sessionTarget, ...sessionTarget, ...sessionWriterFence }
      : undefined;
  const finalizationParams = {
    ...preparedAttempt,
    sessionTarget: committedSessionTarget,
    sessionId: committedSessionTarget?.sessionId ?? initial.sessionIdUsed,
    sessionFile: initial.sessionFileUsed ?? preparedAttempt.sessionFile,
  };
  const sessionWriterDeliveryAuthority = resolveSessionWriterDeliveryAuthority(finalizationParams);
  let attempt = initial.attempt;
  let lastRunPromptUsage = input.lastRunPromptUsage;
  const preparation = await prepareSettledTurnFinalization(
    { ...input.terminalBase, ...initial, attempt, lastRunPromptUsage },
    input.finalization,
  );
  let { prepared } = preparation;
  const { observeSourceDelivery } = preparation;
  const preserveInitial = (finalizationOutcome: "not-attempted" | "failed") => ({
    ...initial,
    prepared,
    lastRunPromptUsage,
    finalizationOutcome,
  });
  if (!preparation.prompt) {
    return preserveInitial("not-attempted");
  }
  const notice = resolveUncheckedFileChanges(preparedAttempt)?.takeNotice(false);
  const prompt = notice ? `${preparation.prompt}\n\n${notice}` : preparation.prompt;
  const assertFinalizationActive = resolveAdmittedRunActiveAssertion(
    input.finalization.preparedAttempt.admittedRunContext,
    input.finalization.abortSignal,
  );
  if (!assertFinalizationActive) {
    throw new Error("This agent run is no longer active. Start a new turn to retry.");
  }
  const runParams = input.terminalBase.runParams;
  const errorContext = input.terminalBase.activeErrorContext;
  const describeRun = () =>
    `runId=${runParams.runId} sessionId=${runParams.sessionId} provider=${errorContext.provider}/${errorContext.model}`;
  const preserveOriginalTerminal =
    Boolean(initial.attempt.lastToolError) ||
    isEmbeddedRunTerminalTimeout(initial.terminalState.outcome) ||
    classifyAgentRunTerminalOutcome(initial.terminalState.outcome) === "failure";
  log.warn(
    `settled post-tool turn lacked a final answer: ${describeRun()} — running isolated finalization`,
  );
  let finalizationOutcome: "answered" | "empty" | "failed" = "failed";
  let finalizerAnswered = false;
  try {
    let finalizationAttempt = 0;
    for (;;) {
      finalizationAttempt += 1;
      assertFinalizationActive();
      const runFinalization = (): ReturnType<typeof runPreparedSettledTurnFinalization> =>
        runPreparedSettledTurnFinalization({
          attempt: finalizationParams,
          settledAttempt: initial.attempt,
          harness: input.finalization.harness,
          prompt,
          finalizationAttempt,
          createAttemptControls: input.finalization.createAttemptControls,
          abortSignal: input.finalization.abortSignal,
        }).catch(async (error: unknown) => {
          const silent = error instanceof SilentSettledTurnFinalizationError;
          const retry = { reason: "timeout", idleTimedOut: true, closing: true } as const;
          if (!silent || !(await input.finalization.waitForModel(retry))) {
            throw error;
          }
          assertFinalizationActive();
          return runFinalization();
        });
      const finalization = finalizationParams.sessionManager
        ? await withSessionManagerWriteAssertion(
            finalizationParams.sessionManager,
            assertFinalizationActive,
            runFinalization,
          )
        : await runFinalization();
      assertFinalizationActive();
      finalizerAnswered = finalization.outcome === "answered";
      attempt = finalization.attempt;
      mergeUsageIntoAccumulator(input.terminalBase.usageAccumulator, attempt.attemptUsage);
      mergeAttemptRunStatsIntoAccumulator(input.terminalBase.usageAccumulator, attempt);
      lastRunPromptUsage = resolveLatestCallUsage({
        currentAttemptCandidates: [
          attempt.attemptUsage?.contextUsage ? attempt.attemptUsage : undefined,
          normalizeAssistantUsageForContext(attempt.currentAttemptCompletedAssistant),
        ],
        carriedUsage: lastRunPromptUsage,
        transcriptFallback: undefined,
      }).latest;
      if (finalizerAnswered) {
        finalizationOutcome = "answered";
        break;
      }
      const decision = resolveEmptyFinalization({
        acceptableSilence: shouldTreatEmptyAssistantReplyAsSilent({
          terminalReplyExpectation: resolveReplyExpectation(runParams),
          payloadCount: 0,
          aborted: input.finalization.abortSignal.aborted,
          timedOut: isEmbeddedRunTerminalTimeout(initial.terminalState.outcome),
          attempt,
        }),
        preserveOriginalTerminal,
        canRetry: finalizationAttempt < MAX_EMPTY_SETTLED_FINALIZATION_ATTEMPTS,
      });
      if (decision !== "retry") {
        finalizationOutcome = decision === "silent" ? "answered" : "empty";
        break;
      }
      input.finalization.onEmptyAnswer();
      log.warn(
        `settled-turn finalization completed without a visible answer: ${describeRun()} — retrying ${finalizationAttempt}/${MAX_EMPTY_SETTLED_FINALIZATION_ATTEMPTS - 1} with tools disabled`,
      );
    }
    if (finalizationOutcome === "empty") {
      log.warn(
        `settled-turn finalization completed without a visible answer: ${describeRun()} attempts=${finalizationAttempt}/${MAX_EMPTY_SETTLED_FINALIZATION_ATTEMPTS} — preserving failed recovery`,
      );
    }
  } catch (error) {
    if (input.finalization.abortSignal.aborted) {
      log.warn(
        `settled-turn finalization was cancelled: ${describeRun()} error=${formatErrorMessage(error)} — preserving cancellation`,
      );
      return preserveInitial("failed");
    }
    assertFinalizationActive();
    log.warn(
      `settled-turn finalization failed: ${describeRun()} error=${formatErrorMessage(error)} — preserving failed recovery`,
    );
  }
  if (finalizationOutcome !== "answered" && input.finalization.abortSignal.aborted) {
    log.warn(
      `settled-turn finalization was cancelled before terminal delivery: ${describeRun()} — preserving cancellation`,
    );
    return preserveInitial("failed");
  }

  const recoveredLengthStop =
    finalizerAnswered &&
    finalizationOutcome === "answered" &&
    initial.terminalState.outcome.stopReason === "length";
  const completion =
    finalizationOutcome !== "answered" && preserveOriginalTerminal
      ? initial
      : {
          attempt,
          attemptAssistant: attempt.currentAttemptAssistant,
          currentAttemptCompletedAssistant: attempt.currentAttemptCompletedAssistant,
          terminalState:
            finalizationOutcome !== "answered"
              ? initial.terminalState
              : {
                  outcome: recoveredLengthStop
                    ? buildAgentRunTerminalOutcome({
                        ...initial.terminalState.outcome,
                        status: "error",
                        error: CUT_OFF_SUMMARY_NOTICE_TEXT,
                      })
                    : resolveEmbeddedRunAttemptTerminalOutcome({
                        attempt,
                        assistant: attempt.currentAttemptAssistant,
                      }),
                  signalOwnedInterruption: false,
                },
          attemptCompactionCount: 0,
          sessionIdUsed: attempt.sessionIdUsed,
          sessionFileUsed: attempt.sessionFileUsed,
        };
  const finalizedPrepared = prepareEmbeddedRunTerminal({
    ...input.terminalBase,
    ...completion,
    ...(await observeSourceDelivery()),
    lastRunPromptUsage,
  });
  await preparation.priceTerminalUsage(finalizedPrepared);
  if (
    finalizationOutcome === "answered" &&
    finalizedPrepared.payloadsWithToolMedia?.length &&
    isSettledTurnCutOffByLengthLimit(initial.attempt)
  ) {
    finalizedPrepared.payloadsWithToolMedia.push(createCutOffSummaryNotice());
  }
  finalizedPrepared.payloadsWithToolMedia?.forEach((payload) => {
    if (
      finalizationOutcome === "answered" &&
      getReplyPayloadMetadata(payload)?.precedingInputAnswer !== true
    ) {
      markReplyPayloadForSourceSuppressionDelivery(payload);
    }
    if (sessionWriterDeliveryAuthority) {
      setReplyPayloadMetadata(payload, { sessionWriterDeliveryAuthority });
    }
  });
  prepared = {
    ...finalizedPrepared,
    payloadsWithToolMedia:
      finalizedPrepared.sourceReplyDeliveryState === "missing"
        ? finalizedPrepared.payloadsWithToolMedia
        : finalizedPrepared.payloadsWithToolMedia?.filter(
            (payload) =>
              getReplyPayloadMetadata(payload)?.precedingInputAnswer === true ||
              !isReplyPayloadTerminalContent(payload),
          ),
    ...(finalizationOutcome !== "answered" &&
    runParams.sourceReplyDeliveryMode === "message_tool_only"
      ? {
          finalAssistantVisibleText: "",
          finalAssistantRawText: "",
          finalAssistantMessageRawText: "",
        }
      : {}),
    attemptToolSummary: prepared.attemptToolSummary,
    runToolSummary: prepared.runToolSummary,
    failureSignal: prepared.failureSignal,
    terminalToolFailure: prepared.terminalToolFailure,
  };
  if (finalizerAnswered && finalizationOutcome === "answered") {
    assertFinalizationActive();
    if (!recoveredLengthStop) {
      runParams.onAttemptTerminalReplaced?.();
    }
  }
  return {
    ...completion,
    prepared,
    lastRunPromptUsage,
    finalizationOutcome:
      finalizationOutcome === "answered" ? ("answered" as const) : ("failed" as const),
  };
}

function resolveSessionWriterDeliveryAuthority(
  attempt: NativeAwareEmbeddedRunAttemptParams,
): ReplyPayloadMetadata["sessionWriterDeliveryAuthority"] {
  const target = attempt.sessionTarget;
  const sessionKey = target?.sessionKey ?? attempt.sessionKey;
  const expectedLifecycleRevision = target?.expectedLifecycleRevision;
  const expectedWriterRunId = target?.expectedWriterRunId;
  if (
    !sessionKey ||
    (expectedLifecycleRevision === undefined && expectedWriterRunId === undefined)
  ) {
    return undefined;
  }
  return {
    ...(target?.agentId || attempt.agentId ? { agentId: target?.agentId ?? attempt.agentId } : {}),
    expectedSessionId: attempt.sessionId,
    ...(expectedLifecycleRevision !== undefined ? { expectedLifecycleRevision } : {}),
    ...(expectedWriterRunId !== undefined ? { expectedWriterRunId } : {}),
    sessionKey,
    ...(target?.storePath ? { storePath: target.storePath } : {}),
  };
}

async function runPreparedSettledTurnFinalization(input: {
  attempt: NativeAwareEmbeddedRunAttemptParams;
  settledAttempt: EmbeddedRunAttemptWithReceiptEvidence;
  harness: AgentHarnessImplementation;
  prompt: string;
  finalizationAttempt: number;
  createAttemptControls: CreateAttemptControls;
  abortSignal: AbortSignal;
}): Promise<{ outcome: "answered" | "empty"; attempt: EmbeddedRunAttemptWithReceiptEvidence }> {
  const controls = input.createAttemptControls({
    admittedRunContext: input.attempt.admittedRunContext,
    abortSignal: input.abortSignal,
    initialTimeoutMs: resolveAgentTimeoutMs({
      cfg: input.attempt.config,
      overrideMs: input.attempt.timeoutMs,
    }),
  });
  try {
    const callerIdentity = createAdmittedGatewayToolCallerIdentity({
      admittedRunContext: input.attempt.admittedRunContext,
      agentId: input.attempt.agentId,
      sessionKey: input.attempt.sessionKey,
      runtimePolicySessionKey: input.attempt.sandboxSessionKey,
    });
    const finalization = await withGatewayToolCallerIdentity(callerIdentity, () =>
      runAgentHarnessSettledTurnFinalization(
        {
          ...input.attempt,
          abortSignal: controls.abortSignal,
          bindWatchdogAttempt: controls.bindWatchdogAttempt,
          onAttemptDeadlineChanged: controls.onAttemptDeadlineChanged,
          onAttemptTimeout: controls.onAttemptTimeout,
          onAttemptAbort: controls.onAttemptAbort,
          onAttemptTimeoutArmed: undefined,
          operation: "settled-tool-finalization",
          prompt: input.prompt,
          disableTools: true,
          skipPreparedUserTurnMessage: true,
          suppressNextUserMessagePersistence: true,
          initialReplayState: { replayInvalid: false, hadPotentialSideEffects: false },
        },
        input.settledAttempt,
        input.harness,
        { finalizationAttempt: input.finalizationAttempt },
      ),
    );
    const { outcome, result } = finalization;
    const { settledAttempt, prompt } = input;
    const { agentHarnessId, runtimePlan } = input.attempt;
    const { preparedTerminalReply } = result;
    const precedingSegments = settledAttempt.answerSegments;
    const precedingTextEnd = precedingSegments?.at(-1)?.textEnd ?? 0;
    const precedingAssistantTexts =
      precedingTextEnd > 0 ? settledAttempt.assistantTexts.slice(0, precedingTextEnd) : [];
    const attempt: EmbeddedRunAttemptWithReceiptEvidence = {
      terminal: { kind: "ok" },
      preparedTerminalReply,
      sessionIdUsed: settledAttempt.sessionIdUsed,
      sessionFileUsed: settledAttempt.sessionFileUsed,
      ...(agentHarnessId ? { agentHarnessId } : {}),
      modelAttempt: resolveRuntimeModelAttempt(runtimePlan),
      ...(settledAttempt.runtimeModelSelection
        ? { runtimeModelSelection: settledAttempt.runtimeModelSelection }
        : {}),
      contextTokens: settledAttempt.contextTokens,
      contextTokensSource: settledAttempt.contextTokensSource,
      authBindingFingerprint: settledAttempt.authBindingFingerprint,
      runtimeArtifact: settledAttempt.runtimeArtifact,
      systemPromptReport: settledAttempt.systemPromptReport,
      finalPromptText: prompt,
      ...copyAttemptDeliveryState(settledAttempt),
      ...(precedingSegments?.length ? { answerSegments: precedingSegments } : {}),
      messagesSnapshot: [...settledAttempt.messagesSnapshot, result.assistant],
      assistantTexts: [
        ...precedingAssistantTexts,
        ...(preparedTerminalReply.text ? [preparedTerminalReply.text] : []),
      ],
      assistantTranscriptOwned: result.assistantTranscriptOwned,
      assistantTranscriptIdempotencyKey: result.assistantTranscriptIdempotencyKey,
      lastAssistantTextMessageIndex: result.assistantMessageIndex,
      lastAssistant: result.assistant,
      currentAttemptAssistant: result.assistant,
      currentAttemptCompletedAssistant: result.assistant,
      toolMetas: settledAttempt.toolMetas,
      lastToolError: settledAttempt.lastToolError,
      successfulNestedToolNames: settledAttempt.successfulNestedToolNames,
      hasToolMediaBlockReply: false,
      cloudCodeAssistFormatError: false,
      attemptUsage: result.usage,
      codeModeEngaged: settledAttempt.codeModeEngaged,
      assistantTurns: 1,
      replayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
      currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
      itemLifecycle: { startedCount: 0, completedCount: 0, activeCount: 0 },
      diagnosticTrace: result.diagnosticTrace,
    };
    const placed = input.attempt.nativePlacementSandbox;
    if (placed && input.attempt.agentId) {
      using placement = await prepareSessionPlacementSandbox({
        agentId: input.attempt.agentId,
        config: input.attempt.config,
        sessionId: input.attempt.sessionId,
        sessionKey: input.attempt.sessionKey,
        workspaceDir: placed.workspaceDir,
        nativeTools: true,
      });
      await preparePlacementReplyMedia({
        attempt: input.attempt,
        config: input.attempt.config,
        result: attempt,
        sandbox: placement.sandbox,
        assertCurrent: () => {
          placement.assertCurrent();
          controls.abortSignal.throwIfAborted();
        },
        signal: controls.abortSignal,
      });
    }
    return { outcome, attempt };
  } finally {
    controls.close();
  }
}
