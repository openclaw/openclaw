import { randomBytes } from "node:crypto";
import {
  isProviderRefusalAssistantError,
  REASONING_DISABLED_ERROR_CODE,
} from "@openclaw/llm-core/diagnostics";
import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import { redactIdentifier } from "@openclaw/normalization-core/node-crypto";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  retainSilentFinalPayloads,
} from "../../../auto-reply/reply-payload.js";
import { freezeDiagnosticTraceContext } from "../../../infra/diagnostic-trace-context.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { classifyGatewayStorageFailure } from "../../../infra/sqlite-error-diagnostics.js";
import type { AssistantHistoryMessage } from "../../../llm/types.js";
import { isTerminalAssistantError } from "../../../llm/utils/retry.js";
import type { ProviderRouteOverridePresence } from "../../../plugin-sdk/provider-model-types.js";
import { readSourceReplyProgress } from "../../../sessions/session-controller.contracts.js";
import {
  formatProviderRefusalText,
  withToolSideEffectsNotice,
} from "../../../shared/assistant-error-format.js";
import { isInternalMessageChannel } from "../../../utils/message-channel.js";
import {
  classifyAgentRunTerminalOutcome,
  projectAgentRunAttemptTerminal,
} from "../../agent-run-terminal-outcome.js";
import {
  endsWithSilentReplyLine,
  prepareAgentRunTerminalReply,
  sanitizeAgentRunTerminalReply,
} from "../../agent-run-terminal-reply.js";
import {
  readAgentTerminalPayloadSnapshot,
  withAgentTerminalPayloadSnapshot,
} from "../../agent-terminal-snapshot.js";
import type { AuthProfileFailureReason, AuthProfileStore } from "../../auth-profiles.js";
import { buildAssistantFailoverSignal } from "../../embedded-agent-helpers/assistant-message-failures.js";
import { renderAgentHarnessPreflightUserMessage } from "../../embedded-agent-helpers/user-facing-text.js";
import { extractEmbeddedAssistantText } from "../../embedded-agent-utils.js";
import { describeFailoverError, resolveFailoverReasonFromError } from "../../failover-error.js";
import {
  renderAssistantRequestFailureCopy,
  renderStorageFailureSummary,
} from "../../failover/assistant-request-failure-copy.js";
import type {
  AgentHarnessImplementation,
  AgentHarnessIsolatedCompletionParamsV2,
} from "../../harness/types.js";
import type { ResolvedProviderAuth } from "../../model-auth.js";
import {
  createMissingReplyNotice,
  isHostMissingReplyNoticeText,
  isOptionalTopLevelSettleWake,
  isTextToolCallFailureNotice,
  MISSING_REPLY_NOTICE_TEXT,
  resolveReplyExpectation,
  shouldDeliverMissingReplyNotice,
} from "../../reply-completion.js";
import { persistedUserTurnKey } from "../../tool-outcome-instructions.js";
import { hasPendingSessionToolHandoff } from "../../tools/session-tool-handoff.js";
import { normalizeUsage } from "../../usage.js";
import { log } from "../logger.js";
import type { EmbeddedRunReplayState } from "../replay-state.js";
import type { EmbeddedAgentMeta, EmbeddedAgentRunResult, TraceAttempt } from "../types.js";
import {
  mergeUsageIntoAccumulator,
  toNormalizedUsage,
  type UsageAccumulator,
} from "../usage-accumulator.js";
import { copyAttemptDeliveryState } from "./attempt-delivery-state.js";
import {
  hasAttemptTerminalState,
  resolveCurrentAttemptAssistant,
  shouldContinueInteractiveAcceptedSessionSpawns,
} from "./attempt-terminal-evidence.js";
import {
  markEmbeddedRunAuthProfileSuccess,
  reportEmbeddedRunSuccessfulAuthBinding,
} from "./auth-profile-success.js";
import type { EmbeddedRunContextRecoveryState } from "./context-recovery-state.js";
import type { EmbeddedRunFailoverRetryController } from "./failover-retry-controller.js";
import { attachEmbeddedFinalPresentation } from "./final-presentation.js";
import {
  classifyAssistantTurn,
  countSettledTurnDeliveryPayloads,
} from "./incomplete-turn-classification.js";
import {
  DEFAULT_EMPTY_RESPONSE_RETRY_LIMIT,
  DEFAULT_REASONING_ONLY_RETRY_LIMIT,
  hasRecordedCollectorResult,
  isRejectedBeforeDispatch,
  resolveNonVisibleTurnRetryInstructions,
  resolveSettledToolBatchEvidence,
  shouldTreatEmptyAssistantReplyAsSilent,
} from "./incomplete-turn-recovery.js";
import {
  resolveIncompleteTurnPayloadText,
  resolveRunLivenessState,
  shouldRetryMissingAssistantTurn,
} from "./incomplete-turn-resolution.js";
import type { SourceReplyRunParams } from "./internal-params.js";
import { resolveSuccessfulToolNames } from "./run-attempt-result.js";
import type { createEmbeddedRunSessionPromptState } from "./session-prompt-state.js";
import {
  createTruncatedReplyNotice,
  createUnverifiedTextToolCallNotice,
  isTruncatedPartialReply,
} from "./terminal-notices.js";
import {
  isEmbeddedRunTerminalAbort,
  isEmbeddedRunTerminalInterrupted,
  isEmbeddedRunTerminalTimeout,
  type EmbeddedRunTerminalState,
} from "./terminal-outcome.js";
import type { prepareEmbeddedRunTerminal } from "./terminal-preparation.js";
import {
  MAX_BEFORE_AGENT_FINALIZE_REVISIONS,
  type EmbeddedRunTerminalRetryState,
} from "./terminal-retry-state.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

const MAX_MISSING_ASSISTANT_RETRIES = 1;
const COMPACTION_CONTINUATION_RETRY_INSTRUCTION =
  "The previous attempt compacted the conversation context before producing a final user-visible answer. Continue from the compacted transcript and produce the final answer now. Do not restart from scratch, do not repeat completed work, and do not rerun tools unless the transcript clearly lacks required evidence.";
const BEFORE_AGENT_FINALIZE_RETRY_PROMPT_PREFIX =
  "Before accepting the previous final answer, apply this revision request and produce the revised final answer. Do not repeat completed work or rerun tools unless the request explicitly requires it.";
const TEXT_TOOL_CALL_INTENT_SYSTEM_PROMPT =
  "Classify the user's intent for the assistant reply that printed a tool call as text instead of running it. Reply with exactly one word: EXECUTE, LITERAL, or UNCERTAIN. Reply EXECUTE only if the conversation gives clear affirmative evidence that the user wanted the tool to be executed. Reply LITERAL if the user asked for a tool-call example, format, or literal text without executing it. Otherwise reply UNCERTAIN.";

const MAX_INTENT_CONTEXT_MESSAGES = 6;
const MAX_INTENT_CONTEXT_CHARS_PER_MESSAGE = 600;

function extractIntentContextMessageText(
  message: EmbeddedRunAttemptResult["messagesSnapshot"][number],
): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") {
    return content.trim();
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .filter(
      (block): block is { type: "text"; text: string } =>
        Boolean(block) &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
    )
    .map((block) => block.text.trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

function formatRecentTextToolCallConversationContext(params: {
  messages?: readonly EmbeddedRunAttemptResult["messagesSnapshot"][number][];
  userPrompt: string;
  assistantText: string;
}): string {
  if (!params.messages?.length) {
    return "";
  }
  const turns: Array<{ role: "User" | "Assistant"; text: string }> = [];
  for (const message of params.messages) {
    const record = message as {
      role?: unknown;
      display?: unknown;
      provenance?: { kind?: unknown };
    };
    if (record.role !== "user" && record.role !== "assistant") {
      continue;
    }
    if (record.display === false || record.provenance?.kind === "internal_system") {
      continue;
    }
    const text = extractIntentContextMessageText(message);
    if (!text) {
      continue;
    }
    turns.push({ role: record.role === "user" ? "User" : "Assistant", text });
  }
  const trimmedAssistant = params.assistantText.trim();
  if (turns.at(-1)?.role === "Assistant" && turns.at(-1)?.text === trimmedAssistant) {
    turns.pop();
  }
  const trimmedPrompt = params.userPrompt.trim();
  if (turns.at(-1)?.role === "User" && turns.at(-1)?.text === trimmedPrompt) {
    turns.pop();
  }
  if (turns.length === 0) {
    return "";
  }
  return turns
    .slice(-MAX_INTENT_CONTEXT_MESSAGES)
    .map((turn) => {
      const clipped =
        turn.text.length > MAX_INTENT_CONTEXT_CHARS_PER_MESSAGE
          ? `${turn.text.slice(0, MAX_INTENT_CONTEXT_CHARS_PER_MESSAGE)}...`
          : turn.text;
      return `${turn.role}: ${clipped}`;
    })
    .join("\n");
}

export type DeliveredTextToolCallIntent = "execute" | "literal" | "indeterminate";

export async function runDeliveredTextToolCallIntentCheck(params: {
  harness: Pick<AgentHarnessImplementation, "runIsolatedCompletionV2">;
  pluginHarnessOwnsTransport: boolean;
  auth: ResolvedProviderAuth | null;
  model: Extract<
    AgentHarnessIsolatedCompletionParamsV2["authorization"],
    { owner: "host" }
  >["model"];
  provider: string;
  modelId: string;
  config: AgentHarnessIsolatedCompletionParamsV2["config"];
  agentId: string;
  agentDir: string | undefined;
  workspaceDir: string;
  conversationMessages?: readonly EmbeddedRunAttemptResult["messagesSnapshot"][number][];
  userPrompt: string;
  toolName: string;
  assistantText: string;
  timeoutMs: number;
  abortSignal?: AbortSignal;
  assertCurrent?: () => void;
  usageAccumulator: UsageAccumulator;
  agentMeta: EmbeddedAgentMeta;
}): Promise<DeliveredTextToolCallIntent> {
  if (
    !params.auth ||
    !params.agentDir ||
    params.pluginHarnessOwnsTransport ||
    !params.harness.runIsolatedCompletionV2 ||
    !params.userPrompt.trim() ||
    !params.assistantText.trim()
  ) {
    return "indeterminate";
  }
  const recentContext = formatRecentTextToolCallConversationContext({
    messages: params.conversationMessages,
    userPrompt: params.userPrompt,
    assistantText: params.assistantText,
  });
  const intentPrompt = [
    ...(recentContext ? [`Recent conversation:\n${recentContext}`] : []),
    `Latest user request:\n${params.userPrompt.trim()}`,
    `Assistant reply (tool "${params.toolName}" was not executed):\n${params.assistantText}`,
  ].join("\n\n");
  try {
    const isolated = await params.harness.runIsolatedCompletionV2({
      authorization: { owner: "host", model: params.model, auth: params.auth },
      provider: params.provider,
      modelId: params.modelId,
      config: params.config,
      agentId: params.agentId,
      agentDir: params.agentDir,
      workspaceDir: params.workspaceDir,
      purpose: "isolated-completion",
      systemPrompt: TEXT_TOOL_CALL_INTENT_SYSTEM_PROMPT,
      prompt: intentPrompt,
      timeoutMs: params.timeoutMs,
      streamParams: { maxTokens: 16, temperature: 0 },
      streamParamsMode: "preferred",
      thinkLevel: "off",
      outputTextPolicy: "strict-visible",
      abortSignal: params.abortSignal,
      assertCurrent: params.assertCurrent,
    });
    const isolatedUsage = normalizeUsage(isolated.assistant.usage);
    if (isolatedUsage) {
      mergeUsageIntoAccumulator(params.usageAccumulator, isolatedUsage);
      const updatedUsage = toNormalizedUsage(params.usageAccumulator);
      params.agentMeta.usage = updatedUsage;
      if (updatedUsage?.cost && updatedUsage.costStatus !== "partial") {
        params.agentMeta.costUsd = updatedUsage.cost.total;
      } else {
        delete params.agentMeta.costUsd;
      }
    }
    if (isolated.assistant.stopReason === "error" || isolated.assistant.stopReason === "aborted") {
      return "indeterminate";
    }
    const verdict = prepareAgentRunTerminalReply({
      rawText: extractEmbeddedAssistantText(isolated.assistant),
    })
      .text.trim()
      .toUpperCase();
    if (verdict === "EXECUTE") {
      return "execute";
    }
    if (verdict === "LITERAL") {
      return "literal";
    }
    return "indeterminate";
  } catch (error) {
    if (params.abortSignal?.aborted) {
      throw error;
    }
    log.debug(
      `delivered text-tool-call intent check indeterminate; skipping tool retry: ${formatErrorMessage(error)}`,
    );
    return "indeterminate";
  }
}

type TerminalResolution =
  | { action: "retry" }
  | { action: "complete"; result: EmbeddedAgentRunResult };

export async function resolveEmbeddedRunTerminal(input: {
  runParams: SourceReplyRunParams;
  prepared: ReturnType<typeof prepareEmbeddedRunTerminal>;
  retryState: EmbeddedRunTerminalRetryState;
  attempt: EmbeddedRunAttemptResult;
  attemptAssistant?: AssistantHistoryMessage;
  activeErrorContext: { provider: string; model: string };
  modelApi: string | undefined;
  executionContract: string | undefined;
  terminalState: EmbeddedRunTerminalState;
  attemptCompactionCount: number;
  replayState: EmbeddedRunReplayState;
  sessionPromptState: Pick<
    Awaited<ReturnType<typeof createEmbeddedRunSessionPromptState>>,
    | "activePrompt"
    | "suppressNextUserMessagePersistence"
    | "activateInternalPrompt"
    | "markOwnedTranscriptRetry"
    | "activateCompactionContinuation"
    | "clearCompactionContinuation"
  >;
  readTerminalToolPresentation: () => string | undefined;
  resolveReplayInvalid: (incompleteTurnText?: string | null) => boolean;
  setTerminalLifecycleMeta: NonNullable<EmbeddedRunAttemptResult["setTerminalLifecycleMeta"]>;
  maybeMarkAuthProfileFailure: EmbeddedRunFailoverRetryController["maybeMarkAuthProfileFailure"];
  assistantProfileFailureReason?: AuthProfileFailureReason | null;
  startedAtMs: number;
  provider: string;
  modelId: string;
  modelTransportId: string;
  modelTransportApi: string;
  modelTransportBaseUrl?: string;
  requestTransportOverrides?: ProviderRouteOverridePresence;
  authProfileId?: string;
  profileFailureStore: AuthProfileStore;
  attemptAuthProfileStore: AuthProfileStore;
  apiKeyInfo: ResolvedProviderAuth | null;
  agentHarnessId: string;
  settledTurnFinalizationOutcome: "not-attempted" | "answered" | "failed";
  pluginHarnessOwnsTransport: boolean;
  pluginHarnessOwnsAuthBootstrap: boolean;
  traceAttempts: TraceAttempt[];
  thinkLevel?: string;
  contextRecoveryState: EmbeddedRunContextRecoveryState;
  resolveDeliveredTextToolCallIntent?: (params: {
    toolName: string;
    assistantText: string;
  }) => Promise<DeliveredTextToolCallIntent>;
}): Promise<TerminalResolution> {
  const { runParams, attempt, retryState, sessionPromptState } = input;
  const pendingToolName = retryState.pendingTextToolCallName;
  if (
    pendingToolName &&
    (resolveSuccessfulToolNames(attempt).includes(pendingToolName) ||
      attempt.clientToolCalls?.some((call) => call.name === pendingToolName))
  ) {
    retryState.pendingTextToolCallName = undefined;
  }
  const textToolCallAttempt =
    attempt.textToolCallAttempt || Boolean(retryState.pendingTextToolCallName);
  const completionAttempt =
    textToolCallAttempt && !attempt.textToolCallAttempt
      ? { ...attempt, textToolCallAttempt: true }
      : attempt;
  const replyExpectation = resolveReplyExpectation(runParams);
  const runLogContext = `runId=${runParams.runId} sessionId=${runParams.sessionId}`;
  const modelLogContext = `${runLogContext} provider=${input.activeErrorContext.provider}/${input.activeErrorContext.model}`;
  const { externalAbort, promptError } = projectAgentRunAttemptTerminal(attempt.terminal);
  const terminalAborted = isEmbeddedRunTerminalAbort(input.terminalState.outcome);
  const terminalTimedOut = isEmbeddedRunTerminalTimeout(input.terminalState.outcome);
  const terminalInterrupted = isEmbeddedRunTerminalInterrupted(input.terminalState.outcome);
  const { signalOwnedInterruption } = input.terminalState;
  const payloadsForTerminalPath =
    input.prepared.recoveredFinalAssistantPayloadsAfterPromptTimeout ??
    input.prepared.payloadsWithToolMedia;
  const terminalFacts = {
    payloadCount: input.prepared.payloadsForVisibleCompletion?.length ?? 0,
    rawPayloadCount: payloadsForTerminalPath?.length ?? 0,
    aborted: terminalAborted,
    timedOut: terminalTimedOut,
    attempt: completionAttempt,
  };
  const settledBatch =
    !terminalAborted && !terminalTimedOut ? resolveSettledToolBatchEvidence(attempt) : undefined;
  const intentionalTerminalCompletion = settledBatch?.intentionalTermination === true;
  const terminalPendingYield =
    !attempt.yieldDetected && settledBatch?.terminatedAtPendingYield === true;
  const settledTurnFinalizationAttempted = input.settledTurnFinalizationOutcome !== "not-attempted";
  const quietSettleWake =
    isOptionalTopLevelSettleWake(runParams) &&
    (endsWithSilentReplyLine(input.prepared.finalAssistantRawText) || terminalPendingYield);
  const emptyAssistantReplyIsSilent =
    quietSettleWake ||
    shouldTreatEmptyAssistantReplyAsSilent({
      terminalReplyExpectation: replyExpectation,
      ...terminalFacts,
    });
  const collectorResultRecorded = hasRecordedCollectorResult(attempt.toolMetas);
  const authoredSilenceRequiresResult =
    replyExpectation === "result-required" &&
    !collectorResultRecorded &&
    classifyAssistantTurn(terminalFacts).silent;
  const continuationPending =
    hasPendingSessionToolHandoff(runParams.replyOperation) ||
    shouldContinueInteractiveAcceptedSessionSpawns({ attempt, run: runParams });
  const toolUseWithoutCall =
    input.attemptAssistant?.stopReason === "toolUse" &&
    !input.attemptAssistant.content.some((block) => block.type === "toolCall");
  const deliveredTextToolCallCandidate =
    textToolCallAttempt &&
    input.prepared.replyDeliveryState === "delivered" &&
    isInternalMessageChannel(runParams.messageChannel ?? runParams.messageProvider);
  let deliveredTextToolCall = false;
  let indeterminateTextToolCall = false;
  if (deliveredTextToolCallCandidate) {
    if (runParams.trigger === "cron" || Boolean(retryState.pendingTextToolCallName)) {
      deliveredTextToolCall = true;
    } else if (
      !continuationPending &&
      !collectorResultRecorded &&
      !settledTurnFinalizationAttempted &&
      retryState.textToolCallAttempts === 0 &&
      !terminalAborted &&
      !terminalTimedOut &&
      !promptError &&
      !attempt.lastToolError &&
      !attempt.replayMetadata.hadPotentialSideEffects &&
      Boolean(attempt.textToolCallName)
    ) {
      const intent: DeliveredTextToolCallIntent = input.resolveDeliveredTextToolCallIntent
        ? await input.resolveDeliveredTextToolCallIntent({
            toolName: attempt.textToolCallName!,
            assistantText:
              input.prepared.finalAssistantRawText?.trim() ||
              attempt.assistantTexts.join("\n").trim(),
          })
        : "indeterminate";
      deliveredTextToolCall = intent === "execute";
      indeterminateTextToolCall = intent === "indeterminate";
    }
  }
  const replyRecoverySuppressed =
    continuationPending ||
    (input.prepared.replyDeliveryState !== "missing" && !deliveredTextToolCall) ||
    collectorResultRecorded ||
    (!authoredSilenceRequiresResult &&
      ((replyExpectation === "optional" &&
        !textToolCallAttempt &&
        !isRejectedBeforeDispatch(attempt) &&
        !toolUseWithoutCall &&
        retryState.emptyResponseAttempts === 0) ||
        emptyAssistantReplyIsSilent));
  const replyRecoveryAllowed = !replyRecoverySuppressed && !settledTurnFinalizationAttempted;
  const [nextReasoningOnlyRetryInstruction, nextEmptyResponseRetryInstruction] =
    replyRecoveryAllowed
      ? resolveNonVisibleTurnRetryInstructions({
          provider: input.activeErrorContext.provider,
          modelId: input.activeErrorContext.model,
          modelApi: input.modelApi,
          executionContract: input.executionContract,
          terminalReplyExpectation: replyExpectation,
          replyDeliveryState: input.prepared.replyDeliveryState,
          ...terminalFacts,
          settledToolPayloadCount: countSettledTurnDeliveryPayloads({
            payloads: input.prepared.payloadsForVisibleCompletion,
            attempt,
          }),
          hasTerminalToolPresentation: Boolean(input.readTerminalToolPresentation()),
          currentUserIdempotencyKey: persistedUserTurnKey(runParams.userTurnTranscriptRecorder),
        })
      : [null, null];
  const emptyResponseRetryCounter = textToolCallAttempt
    ? "textToolCallAttempts"
    : "emptyResponseAttempts";
  if (
    nextReasoningOnlyRetryInstruction &&
    retryState.reasoningOnlyAttempts < DEFAULT_REASONING_ONLY_RETRY_LIMIT
  ) {
    retryState.reasoningOnlyAttempts += 1;
    sessionPromptState.activateInternalPrompt(nextReasoningOnlyRetryInstruction);
    log.warn(
      `reasoning-only assistant turn detected: ${modelLogContext} — retrying ${retryState.reasoningOnlyAttempts}/${DEFAULT_REASONING_ONLY_RETRY_LIMIT} ` +
        `with visible-answer continuation`,
    );
    return { action: "retry" };
  }
  const reasoningOnlyRetriesExhausted =
    nextReasoningOnlyRetryInstruction &&
    retryState.reasoningOnlyAttempts >= DEFAULT_REASONING_ONLY_RETRY_LIMIT;
  if (
    replyRecoveryAllowed &&
    shouldRetryMissingAssistantTurn({
      ...terminalFacts,
      promptError,
    }) &&
    retryState.missingAssistantAttempts < MAX_MISSING_ASSISTANT_RETRIES
  ) {
    retryState.missingAssistantAttempts += 1;
    sessionPromptState.suppressNextUserMessagePersistence =
      sessionPromptState.activePrompt.persisted;
    log.warn(
      `missing assistant terminal message detected: ${modelLogContext} — retrying ${retryState.missingAssistantAttempts}/${MAX_MISSING_ASSISTANT_RETRIES} with same prompt`,
    );
    return { action: "retry" };
  }
  const availableTerminalToolPresentation = input.readTerminalToolPresentation();
  if (
    !nextReasoningOnlyRetryInstruction &&
    nextEmptyResponseRetryInstruction &&
    retryState[emptyResponseRetryCounter] < DEFAULT_EMPTY_RESPONSE_RETRY_LIMIT
  ) {
    retryState[emptyResponseRetryCounter] += 1;
    if (attempt.textToolCallName) {
      retryState.pendingTextToolCallName = attempt.textToolCallName;
    }
    sessionPromptState.activateInternalPrompt(nextEmptyResponseRetryInstruction);
    log.warn(
      `empty response detected: ${modelLogContext} ` +
        `stopReason=${input.attemptAssistant?.stopReason ?? "missing"} — retrying ${retryState[emptyResponseRetryCounter]}/${DEFAULT_EMPTY_RESPONSE_RETRY_LIMIT} ` +
        `with visible-answer continuation`,
    );
    return { action: "retry" };
  }
  const terminalAssistantError = isTerminalAssistantError(input.attemptAssistant);
  const incompleteTurnText = replyRecoverySuppressed
    ? null
    : (resolveIncompleteTurnPayloadText({
        ...terminalFacts,
        externalAbort: externalAbort || signalOwnedInterruption,
        hadPotentialSideEffects: input.replayState.hadPotentialSideEffects,
        hasIntentionalTerminalCompletion: intentionalTerminalCompletion,
        terminalFailure: input,
      }) ??
      ((authoredSilenceRequiresResult || settledTurnFinalizationAttempted) &&
      terminalFacts.payloadCount === 0 &&
      !terminalInterrupted &&
      !attempt.lastToolError
        ? MISSING_REPLY_NOTICE_TEXT
        : null));
  const attemptReplaySafe =
    !terminalInterrupted &&
    !promptError &&
    !attempt.lastToolError &&
    !hasAttemptTerminalState(attempt) &&
    !terminalAssistantError &&
    !input.replayState.hadPotentialSideEffects;
  const incompleteTurnReplaySafe = Boolean(incompleteTurnText && attemptReplaySafe);
  const incompleteTurnFallbackSafe =
    incompleteTurnReplaySafe &&
    (input.attemptAssistant?.stopReason !== "stop" ||
      attempt.agentHarnessResultClassification !== undefined);
  const terminalToolPresentation = incompleteTurnReplaySafe
    ? availableTerminalToolPresentation
    : undefined;
  if (
    replyRecoveryAllowed &&
    input.attemptCompactionCount > 0 &&
    terminalFacts.payloadCount === 0 &&
    !terminalInterrupted &&
    !promptError &&
    !attempt.clientToolCalls &&
    !attempt.yieldDetected &&
    !attempt.didSendDeterministicApprovalPrompt &&
    !attempt.lastToolError &&
    !terminalAssistantError &&
    !input.replayState.hadPotentialSideEffects &&
    retryState.compactionContinuationAttempts < 1
  ) {
    retryState.compactionContinuationAttempts += 1;
    sessionPromptState.activateCompactionContinuation(COMPACTION_CONTINUATION_RETRY_INSTRUCTION);
    log.warn(
      `compaction interrupted visible final answer: ${runLogContext} ` +
        `compactions=${input.attemptCompactionCount} — retrying ${retryState.compactionContinuationAttempts}/1 with compacted-transcript continuation`,
    );
    return { action: "retry" };
  }
  sessionPromptState.clearCompactionContinuation();

  if (reasoningOnlyRetriesExhausted && !input.prepared.finalAssistantVisibleText) {
    log.warn(
      `reasoning-only retries exhausted: ${modelLogContext} attempts=${retryState.reasoningOnlyAttempts}/${DEFAULT_REASONING_ONLY_RETRY_LIMIT} — surfacing incomplete-turn error`,
    );
    return completeEmbeddedRun({
      ...input,
      continuationPending,
      attemptReplaySafe,
      incompleteTurnText: MISSING_REPLY_NOTICE_TEXT,
      payloadCount: 0,
      incompleteTurnFallbackSafe,
      terminalToolPresentation,
    });
  }
  if (
    !nextReasoningOnlyRetryInstruction &&
    nextEmptyResponseRetryInstruction &&
    retryState[emptyResponseRetryCounter] >= DEFAULT_EMPTY_RESPONSE_RETRY_LIMIT
  ) {
    log.warn(
      `empty response retries exhausted: ${modelLogContext} attempts=${retryState[emptyResponseRetryCounter]}/${DEFAULT_EMPTY_RESPONSE_RETRY_LIMIT} — surfacing incomplete-turn error`,
    );
  }
  if (incompleteTurnText) {
    const incompleteStopReason = input.attemptAssistant?.stopReason;
    log.warn(
      `incomplete turn detected: ${modelLogContext} ` +
        `stopReason=${incompleteStopReason ?? "missing"} hasLastAssistant=${attempt.lastAssistant ? "yes" : "no"} ` +
        `hasCurrentAttemptAssistant=${attempt.currentAttemptAssistant ? "yes" : "no"} payloads=${terminalFacts.payloadCount} ` +
        `tools=${attempt.toolMetas?.length ?? 0} replaySafe=${attempt.replayMetadata.replaySafe ? "yes" : "no"} ` +
        `compactions=${input.attemptCompactionCount} reasoningRetries=${retryState.reasoningOnlyAttempts}/${DEFAULT_REASONING_ONLY_RETRY_LIMIT} ` +
        `emptyRetries=${retryState[emptyResponseRetryCounter]}/${DEFAULT_EMPTY_RESPONSE_RETRY_LIMIT} ` +
        `missingAssistantRetries=${retryState.missingAssistantAttempts}/${MAX_MISSING_ASSISTANT_RETRIES} — ` +
        (terminalToolPresentation
          ? "surfacing tool-authored terminal presentation"
          : "surfacing error to user"),
    );
    return completeEmbeddedRun({
      ...input,
      continuationPending,
      attemptReplaySafe,
      incompleteTurnText,
      payloadCount: terminalFacts.payloadCount,
      incompleteTurnFallbackSafe,
      terminalToolPresentation,
    });
  }

  const beforeFinalizeRevisionReason = attempt.beforeAgentFinalizeRevisionReason;
  if (
    beforeFinalizeRevisionReason &&
    !settledTurnFinalizationAttempted &&
    !terminalInterrupted &&
    !promptError &&
    !attempt.clientToolCalls &&
    !attempt.yieldDetected &&
    !emptyAssistantReplyIsSilent
  ) {
    retryState.beforeFinalizeRevisionAttempts += 1;
    sessionPromptState.activateInternalPrompt(
      `${BEFORE_AGENT_FINALIZE_RETRY_PROMPT_PREFIX}\n\n${beforeFinalizeRevisionReason}`,
    );
    sessionPromptState.markOwnedTranscriptRetry();
    log.warn(
      `before_agent_finalize requested one more pass: ${runLogContext} ` +
        `attempt=${retryState.beforeFinalizeRevisionAttempts}/${MAX_BEFORE_AGENT_FINALIZE_REVISIONS}`,
    );
    return { action: "retry" };
  }

  return completeEmbeddedRun({
    ...input,
    continuationPending,
    attemptReplaySafe,
    payloadCount: terminalFacts.payloadCount,
    payloadsForTerminalPath,
    emptyAssistantReplyIsSilent,
    indeterminateTextToolCall,
    intentionalTerminalCompletion: intentionalTerminalCompletion
      ? terminalPendingYield && !quietSettleWake
        ? "pending-yield"
        : "tool-batch"
      : undefined,
  });
}

async function completeEmbeddedRun(
  input: Parameters<typeof resolveEmbeddedRunTerminal>[0] & {
    continuationPending: boolean;
    attemptReplaySafe: boolean;
    payloadCount: number;
    payloadsForTerminalPath?: EmbeddedAgentRunResult["payloads"];
    emptyAssistantReplyIsSilent?: boolean;
    indeterminateTextToolCall?: boolean;
    intentionalTerminalCompletion?: EmbeddedAgentRunResult["meta"]["intentionalTerminalCompletion"];
    incompleteTurnText?: string;
    incompleteTurnFallbackSafe?: boolean;
    terminalToolPresentation?: string;
  },
): Promise<TerminalResolution> {
  const { outcome: terminalOutcome } = input.terminalState;
  const terminalAborted = isEmbeddedRunTerminalAbort(terminalOutcome);
  const terminalTimedOut = isEmbeddedRunTerminalTimeout(terminalOutcome);
  const terminalFailed = classifyAgentRunTerminalOutcome(terminalOutcome) === "failure";
  const { promptError } = projectAgentRunAttemptTerminal(input.attempt.terminal);
  const terminalFailure =
    promptError ?? terminalOutcome.error ?? input.incompleteTurnText ?? MISSING_REPLY_NOTICE_TEXT;
  const terminalAssistant = resolveCurrentAttemptAssistant(input.attempt);
  const storageFailureText = renderStorageFailureSummary(
    classifyGatewayStorageFailure(terminalFailure) ??
      classifyGatewayStorageFailure(terminalAssistant),
  );
  const preflightNotice = renderAgentHarnessPreflightUserMessage(promptError);
  const providerRefusalText =
    !terminalAborted &&
    !terminalTimedOut &&
    !preflightNotice &&
    terminalAssistant &&
    isProviderRefusalAssistantError(terminalAssistant)
      ? formatProviderRefusalText(terminalAssistant)
      : undefined;
  const notice =
    preflightNotice ??
    storageFailureText ??
    (!providerRefusalText && isTextToolCallFailureNotice(input.incompleteTurnText)
      ? input.incompleteTurnText
      : undefined);
  const providerRefusalMessage =
    providerRefusalText &&
    (input.replayState.hadPotentialSideEffects ||
      input.attempt.replayMetadata.hadPotentialSideEffects)
      ? withToolSideEffectsNotice(providerRefusalText)
      : providerRefusalText;
  const errorCode = extractErrorCode(terminalFailure) ?? terminalAssistant?.errorCode;
  const providerFailure = (input.payloadsForTerminalPath ?? input.prepared.payloadsWithToolMedia)
    ?.map((p) => (p.isError ? getReplyPayloadMetadata(p)?.providerFailure : undefined))
    .find(Boolean);
  const errorReason =
    storageFailureText ||
    providerRefusalText ||
    terminalAborted ||
    terminalTimedOut ||
    input.prepared.failureSignal ||
    input.prepared.terminalToolFailure
      ? undefined
      : (resolveFailoverReasonFromError(promptError, input.activeErrorContext.provider) ??
        providerFailure?.reason);
  const errorRateLimitResetAt =
    errorReason === "rate_limit"
      ? (describeFailoverError(promptError).rateLimitResetAt ?? providerFailure?.rateLimitResetAt)
      : undefined;
  const error =
    input.incompleteTurnText !== undefined || terminalFailed
      ? {
          kind: "incomplete_turn" as const,
          message:
            storageFailureText ??
            providerRefusalMessage ??
            renderAssistantRequestFailureCopy({ code: errorCode }) ??
            formatErrorMessage(terminalFailure),
          code: errorCode,
          ...(errorReason ? { reason: errorReason } : {}),
          ...(errorRateLimitResetAt !== undefined && Number.isFinite(errorRateLimitResetAt)
            ? { rateLimitResetAt: errorRateLimitResetAt }
            : {}),
          fallbackSafe:
            input.incompleteTurnFallbackSafe === true ||
            (terminalFailed &&
              input.attemptReplaySafe &&
              !storageFailureText &&
              terminalOutcome.stopReason !== "length" &&
              input.settledTurnFinalizationOutcome === "not-attempted" &&
              !input.prepared.terminalToolFailure),
          terminalPresentation: input.terminalToolPresentation !== undefined,
          ...(notice ? { notice } : {}),
        }
      : undefined;
  const incompleteTurnText = input.incompleteTurnText ?? error?.message ?? null;
  const replayInvalid = input.resolveReplayInvalid(incompleteTurnText);
  const livenessState =
    !error && input.attempt.yieldDetected
      ? "paused"
      : resolveRunLivenessState({
          payloadCount: input.payloadCount,
          aborted: terminalAborted,
          timedOut: terminalTimedOut,
          attempt: input.attempt,
          incompleteTurnText,
        });
  const stopReason =
    terminalAborted ||
    terminalTimedOut ||
    (terminalFailed && terminalOutcome.stopReason === "length")
      ? terminalOutcome.stopReason
      : error
        ? "error"
        : input.attempt.clientToolCalls
          ? "tool_calls"
          : input.attempt.yieldDetected
            ? "end_turn"
            : (input.attemptAssistant?.stopReason as string | undefined);
  input.setTerminalLifecycleMeta({
    replayInvalid,
    livenessState,
    stopReason,
    ...(!error ? { yielded: input.attempt.yieldDetected === true } : {}),
  });
  if (error) {
    if (input.authProfileId) {
      const assistant = input.attemptAssistant;
      try {
        await input.maybeMarkAuthProfileFailure({
          profileId: input.authProfileId,
          reason: input.assistantProfileFailureReason,
          modelId: input.modelId,
          message: assistant?.errorMessage,
          retryAfterMs: assistant && buildAssistantFailoverSignal(assistant).retryAfterMs,
        });
      } catch (bookkeepingError) {
        log.warn(
          `terminal auth bookkeeping failed; preserving result: ${String(bookkeepingError)}`,
        );
      }
    }
  } else {
    markEmbeddedRunAuthProfileSuccess({
      authProfileStateMode: input.runParams.authProfileStateMode,
      profileId: input.authProfileId,
      profileStore: input.profileFailureStore,
      provider: input.provider,
      modelId: input.modelId,
      agentDir: input.runParams.agentDir,
      runId: input.runParams.runId,
      sessionId: input.runParams.sessionId,
    });
    reportEmbeddedRunSuccessfulAuthBinding({
      profileId: input.authProfileId,
      profileStore: input.attemptAuthProfileStore,
      apiKeyInfo: input.apiKeyInfo,
      attempt: input.attempt,
      provider: input.provider,
      agentDir: input.runParams.agentDir,
      modelId: input.modelTransportId,
      modelApi: input.modelTransportApi,
      ...(input.modelTransportBaseUrl ? { modelBaseUrl: input.modelTransportBaseUrl } : {}),
      requestTransportOverrides: input.requestTransportOverrides ?? "none",
      config: input.runParams.config,
      agentHarnessId: input.agentHarnessId,
      pluginHarnessOwnsTransport: input.pluginHarnessOwnsTransport,
      pluginHarnessOwnsAuthBootstrap: input.pluginHarnessOwnsAuthBootstrap,
      onSuccessfulAuthBinding: input.runParams.onSuccessfulAuthBinding,
    });
    input.runParams.onSuccessfulAuthProfile?.(input.authProfileId);
  }
  const continuationPending = !error && input.continuationPending;
  const truncatedPartialReply = isTruncatedPartialReply({
    stopReason,
    attempt: input.attempt,
    attemptAssistant: input.attemptAssistant,
  });
  const isMissingReplyNotice = isHostMissingReplyNoticeText(input.incompleteTurnText);
  const isReasoningFailureNotice =
    errorCode === REASONING_DISABLED_ERROR_CODE ||
    (terminalAssistant?.stopReason === "stop" &&
      !terminalAssistant.content.some(
        (block) => block.type === "toolCall" || (block.type === "text" && block.text.trim()),
      ) &&
      terminalAssistant.diagnostics?.some((entry) => entry.type === "reasoning_suppressed"));
  const suppressErrorNotice =
    isMissingReplyNotice && !shouldDeliverMissingReplyNotice(input.runParams);
  const suppressMissingReplyNotice =
    isMissingReplyNotice && (input.incompleteTurnFallbackSafe === true || suppressErrorNotice);
  const incompleteText =
    input.terminalToolPresentation && input.incompleteTurnText !== undefined
      ? input.terminalToolPresentation.concat("\n\n", input.incompleteTurnText)
      : storageFailureText && isTextToolCallFailureNotice(input.incompleteTurnText)
        ? storageFailureText
        : (input.incompleteTurnText ?? (error ? storageFailureText : undefined));
  const agentTerminal =
    error &&
    !terminalAborted &&
    !terminalTimedOut &&
    !input.terminalToolPresentation &&
    !input.prepared.terminalToolFailure &&
    !input.prepared.failureSignal &&
    input.settledTurnFinalizationOutcome === "not-attempted"
      ? input.attempt.agentTerminal
      : undefined;
  let terminalPayloads = suppressMissingReplyNotice
    ? retainSilentFinalPayloads(input.payloadsForTerminalPath ?? [])
    : incompleteText !== undefined
      ? [
          withAgentTerminalPayloadSnapshot(
            isMissingReplyNotice || isReasoningFailureNotice
              ? createMissingReplyNotice(incompleteText)
              : { text: incompleteText, isError: true },
            agentTerminal,
          ),
        ]
      : error
        ? input.payloadsForTerminalPath
        : input.emptyAssistantReplyIsSilent
          ? retainSilentFinalPayloads(input.payloadsForTerminalPath ?? [])
          : (truncatedPartialReply || input.indeterminateTextToolCall) &&
              input.payloadsForTerminalPath?.length
            ? [
                ...input.payloadsForTerminalPath,
                ...(truncatedPartialReply ? [createTruncatedReplyNotice(input.runParams)] : []),
                ...(input.indeterminateTextToolCall
                  ? [createUnverifiedTextToolCallNotice(input.runParams)]
                  : []),
              ]
            : input.payloadsForTerminalPath;
  if (
    providerRefusalMessage &&
    providerRefusalMessage !== providerRefusalText &&
    error?.message === providerRefusalMessage
  ) {
    terminalPayloads = terminalPayloads?.map((payload) => {
      if (
        !payload.isError ||
        payload.text !== providerRefusalText ||
        getReplyPayloadMetadata(payload)?.terminalProviderError !== true
      ) {
        return payload;
      }
      return withAgentTerminalPayloadSnapshot(
        copyReplyPayloadMetadata(payload, { ...payload, text: providerRefusalMessage }),
        readAgentTerminalPayloadSnapshot(payload),
      );
    });
  }
  const sourceFinal = input.attempt.messagingToolSourceReplyPayloads?.findLast(
    (payload) => payload.sourceReplyFinal === true && payload.text?.trim(),
  );
  const terminalReply = sourceFinal
    ? sanitizeAgentRunTerminalReply(sourceFinal.text ?? "")
    : isMissingReplyNotice
      ? { disposition: "empty" as const }
      : (error && input.settledTurnFinalizationOutcome !== "answered") ||
          incompleteText !== undefined
        ? sanitizeAgentRunTerminalReply(incompleteText ?? error?.message ?? "")
        : input.emptyAssistantReplyIsSilent
          ? { disposition: "silent" as const }
          : input.prepared.preparedTerminalReply.terminalReply;
  let sourceReplyDeliveryState = input.prepared.sourceReplyDeliveryState;
  const visibleFinal = input.prepared.finalAssistantVisibleText?.trim();
  if (
    input.runParams.confirmSourceProgress &&
    !input.pluginHarnessOwnsTransport &&
    sourceReplyDeliveryState === "missing" &&
    input.prepared.replyDeliveryState === "missing" &&
    input.runParams.sourceReplyDeliveryMode === "automatic" &&
    !error &&
    !continuationPending &&
    !input.intentionalTerminalCompletion &&
    !input.attempt.yieldDetected &&
    stopReason === "stop" &&
    terminalReply.disposition === "visible" &&
    visibleFinal &&
    input.prepared.preparedTerminalReply.text.trim() === visibleFinal &&
    readSourceReplyProgress(input.runParams.replyOperation)?.some(
      (post) => post.text.trim() === visibleFinal,
    )
  ) {
    sourceReplyDeliveryState = "delivered";
    if (input.prepared.agentMeta.terminalReceipt) {
      input.prepared.agentMeta.terminalReceipt.sourceReplyDelivered = true;
    }
  }
  return {
    action: "complete",
    result: attachEmbeddedFinalPresentation(input, {
      payloads: terminalPayloads?.length ? terminalPayloads : undefined,
      ...(!error && input.attempt.diagnosticTrace
        ? { diagnosticTrace: freezeDiagnosticTraceContext(input.attempt.diagnosticTrace) }
        : {}),
      meta: {
        agentTerminal,
        durationMs: Date.now() - input.startedAtMs,
        agentMeta:
          input.runParams.modelRun && !error && input.authProfileId
            ? {
                ...input.prepared.agentMeta,
                authProfileIdHash: redactIdentifier(input.authProfileId),
              }
            : input.prepared.agentMeta,
        aborted: terminalAborted,
        systemPromptReport: input.attempt.systemPromptReport,
        finalPromptText: input.attempt.finalPromptText,
        finalAssistantVisibleText:
          sourceFinal?.text ??
          (isMissingReplyNotice ? undefined : input.prepared.finalAssistantVisibleText),
        finalAssistantRawText: isMissingReplyNotice
          ? undefined
          : input.prepared.finalAssistantRawText,
        replayInvalid,
        ...(input.replayState.hadPotentialSideEffects ? { hadPotentialSideEffects: true } : {}),
        livenessState,
        stopReason,
        completion: {
          ...(stopReason ? { stopReason, finishReason: stopReason } : {}),
          ...(stopReason?.toLowerCase().includes("refusal") ? { refusal: true } : {}),
        },
        agentHarnessResultClassification: input.attempt.agentHarnessResultClassification,
        terminalReply,
        terminalReplyExpectation: resolveReplyExpectation(input.runParams),
        ...(suppressErrorNotice ? { suppressErrorNotice } : {}),
        ...(error
          ? { error }
          : {
              ...(input.attempt.yieldDetected ? { yielded: true } : {}),
              ...(input.attempt.yieldAcknowledgment
                ? { yieldAcknowledgment: input.attempt.yieldAcknowledgment }
                : {}),
              ...(continuationPending ? { continuationPending: true as const } : {}),
              ...(input.intentionalTerminalCompletion
                ? { intentionalTerminalCompletion: input.intentionalTerminalCompletion }
                : {}),
              pendingToolCalls: input.attempt.clientToolCalls?.map((call) => ({
                id: randomBytes(5).toString("hex").slice(0, 9),
                name: call.name,
                arguments: JSON.stringify(call.params),
              })),
              executionTrace: {
                winnerProvider: input.prepared.reportedModelRef.provider,
                winnerModel: input.prepared.reportedModelRef.model,
                attempts:
                  input.traceAttempts.length > 0 ||
                  input.attemptAssistant?.provider ||
                  input.attemptAssistant?.model
                    ? [
                        ...input.traceAttempts,
                        {
                          provider: input.prepared.reportedModelRef.provider,
                          model: input.prepared.reportedModelRef.model,
                          result: "success",
                          stage: "assistant",
                        },
                      ]
                    : undefined,
                fallbackUsed: input.traceAttempts.some(
                  (attempt) =>
                    attempt.result === "rotate_profile" || attempt.result === "fallback_model",
                ),
                runner: "embedded",
              },
              requestShaping: {
                ...(input.authProfileId ? { authMode: "auth-profile" } : {}),
                ...(input.thinkLevel ? { thinking: input.thinkLevel } : {}),
                ...(input.runParams.reasoningLevel
                  ? { reasoning: input.runParams.reasoningLevel }
                  : {}),
                ...(input.runParams.verboseLevel ? { verbose: input.runParams.verboseLevel } : {}),
                ...(input.runParams.blockReplyBreak
                  ? { blockStreaming: input.runParams.blockReplyBreak }
                  : {}),
              },
              contextManagement:
                input.contextRecoveryState.autoCompactionCount > 0
                  ? { lastTurnCompactions: input.contextRecoveryState.autoCompactionCount }
                  : undefined,
            }),
        toolSummary: input.prepared.runToolSummary,
        ...(input.prepared.failureSignal ? { failureSignal: input.prepared.failureSignal } : {}),
        ...(input.prepared.terminalToolFailure
          ? { terminalToolFailure: input.prepared.terminalToolFailure }
          : {}),
      },
      ...copyAttemptDeliveryState(input.attempt),
      sourceReplyDeliveryState,
    }),
  };
}
