import { isResponsesOutputLimitToolCallError } from "@openclaw/ai/diagnostics";
import {
  hasOnlyAssistantReasoningContent,
  isReasoningOnlyLengthAssistantTurn,
} from "@openclaw/ai/internal/shared";
import {
  MALFORMED_TOOL_CALL_ARGUMENTS_ERROR_CODE,
  OVERSIZED_TOOL_CALL_ARGUMENTS_ERROR_CODE,
} from "../../../llm/types.js";
import { isTerminalAssistantError } from "../../../llm/utils/retry.js";
import { hasAcceptedSessionSpawn, hasOwedSessionSpawn } from "../../accepted-session-spawn.js";
import { isPreDispatchToolCallRejectionMessage } from "../../failover/message-patterns.js";
import {
  resolveReplyCompletion,
  resolveReplyExpectation,
  type ReplyDeliveryState,
  type ReplyExpectation,
} from "../../reply-completion.js";
import { readToolEffectReceipt } from "../../tool-effect-receipt.js";
import { TOOL_FAILURE_INSTRUCTION } from "../../tool-outcome-instructions.js";
import { isResumingAlreadyPendingSessionsYieldResult } from "../../tools/sessions-yield-tool.js";
import { isZeroUsageEmptyStopAssistantTurn } from "../empty-assistant-turn.js";
import { assessLastAssistantMessage } from "../thinking.js";
import type { EmbeddedAgentRunResult } from "../types.js";
import {
  hasAsyncActivity,
  hasAttemptTerminalState,
  isCurrentAttemptReplaySafe,
  resolveCurrentAttemptAssistant,
} from "./attempt-terminal-evidence.js";
import {
  classifyAssistantTurn,
  countSettledTurnDeliveryPayloads,
  hasPositiveOutputTokenUsage,
  isOllamaIncompleteTurnProvider,
  joinAssistantTexts,
  shouldApplyNonVisibleTurnRetryGuard,
  type IncompleteTurnAttempt,
} from "./incomplete-turn-classification.js";
import type { RunEmbeddedAgentInternalParams as TerminalRunParams } from "./internal-params.js";
import {
  isEmbeddedRunTerminalAbort,
  isEmbeddedRunTerminalTimeout,
  type EmbeddedRunTerminalState,
} from "./terminal-outcome.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

// Allow one immediate continuation plus one follow-up continuation before
// surfacing the existing incomplete-turn error path.
export const DEFAULT_REASONING_ONLY_RETRY_LIMIT = 2;
export const DEFAULT_EMPTY_RESPONSE_RETRY_LIMIT = 1;
const REASONING_ONLY_RETRY_INSTRUCTION =
  "Your turn ended without a final reply. Continue from the current conversation and answer the user's request now. Do not repeat completed actions or restart the task. Do not restate your reasoning.";
const EMPTY_RESPONSE_RETRY_INSTRUCTION =
  "Your turn ended without a final reply. If the user still needs a reply, write it now. If your completed actions already answered the request, answer exactly NO_REPLY. Continue from the current state; do not restart from scratch.";
const REQUIRED_RESULT_RETRY_INSTRUCTION =
  "Your turn ended without a final result. Continue from the current state and produce the required result now. NO_REPLY is not allowed. Do not restart from scratch.";
const TEXT_TOOL_CALL_RETRY_INSTRUCTION =
  "You wrote a tool call as text, so nothing ran for that call. Continue from the current state and call the tool natively through the tool interface. Do not print tool-call JSON or markup as your answer.";
const TOOL_USE_WITHOUT_CALL_RETRY_INSTRUCTION =
  "The previous assistant turn stopped for tool use but contained no tool call, so nothing ran. Continue from the current state: call the tool you need through the tool interface instead of writing the call as text, or produce the visible answer now. Do not restart from scratch.";
const REJECTED_TOOL_CALL_RETRY_INSTRUCTION =
  "The previous assistant turn's tool call was rejected before it ran because the provider returned incomplete or malformed tool-call arguments, so nothing ran for that call. Any visible text from that turn has already been shown; do not repeat it. Continue from the current state: re-issue the call you need through the tool interface with complete, valid JSON arguments, or produce the visible answer now. Do not repeat completed tool calls or restart from scratch.";
const OVERSIZED_TOOL_CALL_RETRY_INSTRUCTION =
  "The previous assistant turn's tool call was rejected before it ran because its arguments exceeded the 256,000-byte limit for one tool call, so nothing ran for that call. Any visible text from that turn has already been shown; do not repeat it. Continue from the current state: split the work into several smaller tool calls (for example, write a large file in parts), or produce the visible answer now. Do not repeat completed tool calls or restart from scratch.";
const SETTLED_TOOL_TERMINAL_CONTINUATION_INSTRUCTION =
  "Your turn ended without a final reply. Give results, not progress. Note unfinished work. If already answered, answer exactly NO_REPLY. Do not repeat completed tool calls or restart from scratch. Do not call tools in this step.";
const REQUIRED_RESULT_TOOL_TERMINAL_CONTINUATION_INSTRUCTION =
  "Your turn ended without a final result. Continue from the current transcript and produce the required result now. NO_REPLY is not allowed. Do not repeat completed tool calls or restart from scratch. Do not call tools in this step. Summarize the recorded results in plain text.";
const READ_ONLY_TOOL_CONTINUATION_INSTRUCTION =
  "Your turn ended before completing the task. Continue from the current transcript, using tools for any remaining work, then produce the final reply. Do not repeat completed tool calls or restart from scratch.";
const OUTPUT_LIMIT_FINALIZATION_INSTRUCTION =
  "Your previous turn was cut off at the output token limit before it finished, so the task may be incomplete. Report only what the tool results show was done, and say plainly what was not finished. Do not describe unfinished steps as done.";

type IncompleteTurnRecoveryParams = {
  provider?: string;
  modelId?: string;
  modelApi?: string;
  executionContract?: string;
  terminalReplyExpectation?: ReplyExpectation;
  aborted: boolean;
  timedOut: boolean;
  attempt: IncompleteTurnAttempt;
};

export function shouldRetrySilentErrorAssistantTurn(params: {
  attempt: Pick<
    EmbeddedRunAttemptResult,
    | "assistantTexts"
    | "clientToolCalls"
    | "yieldDetected"
    | "didSendDeterministicApprovalPrompt"
    | "lastToolError"
    | "toolMediaUrls"
    | "toolAudioAsVoice"
    | "toolTrustedLocalMedia"
    | "didDeliverSourceReplyViaMessageTool"
    | "messagingToolSourceReplyPayloads"
    | "replayMetadata"
    | "currentAttemptReplayMetadata"
  >;
  assistant: EmbeddedRunAttemptResult["lastAssistant"] | null | undefined;
}): boolean {
  // Current-attempt evidence avoids blocking on prior committed effects; older
  // harnesses retain the cumulative, fail-closed behavior.
  if (
    joinAssistantTexts(params.attempt.assistantTexts).length > 0 ||
    params.attempt.lastToolError ||
    hasAttemptTerminalState(params.attempt) ||
    !isCurrentAttemptReplaySafe(params.attempt)
  ) {
    return false;
  }

  const assistant = params.assistant;
  if (
    !assistant ||
    assistant.stopReason !== "error" ||
    assistant.errorCode === OVERSIZED_TOOL_CALL_ARGUMENTS_ERROR_CODE ||
    isTerminalAssistantError(assistant) ||
    // Output-limit continuation has already consulted the shared recovery budget.
    isResponsesOutputLimitToolCallError(assistant)
  ) {
    return false;
  }

  const { content } = assistant;
  if (!Array.isArray(content)) {
    return false;
  }
  if (content.every((block) => block.type === "text" && !block.text.trim())) {
    // Rejected arguments can consume tokens without output; the preceding guards own replay safety.
    return (
      !hasPositiveOutputTokenUsage(assistant) ||
      assistant.errorCode === MALFORMED_TOOL_CALL_ARGUMENTS_ERROR_CODE ||
      isPreDispatchToolCallRejectionMessage(assistant.errorMessage)
    );
  }

  return hasOnlyAssistantReasoningContent(assistant);
}

function shouldSkipNonVisibleTurnRetry(params: {
  aborted: boolean;
  timedOut: boolean;
  attempt: IncompleteTurnAttempt;
  /** Silent classification can tolerate completed effects, never unfinished work or replay. */
  tolerateSideEffects?: boolean;
  consumedToolFailure?: boolean;
}): boolean {
  return Boolean(
    params.aborted ||
    params.timedOut ||
    params.attempt.terminal.kind === "failed" ||
    params.attempt.clientToolCalls ||
    params.attempt.yieldDetected ||
    params.attempt.didSendDeterministicApprovalPrompt ||
    (params.attempt.lastToolError && !params.consumedToolFailure) ||
    hasAcceptedSessionSpawn(params.attempt.acceptedSessionSpawns) ||
    params.attempt.itemLifecycle.activeCount > 0 ||
    params.attempt.itemLifecycle.completedCount < params.attempt.itemLifecycle.startedCount ||
    hasAsyncActivity(params.attempt.toolMetas) ||
    (params.tolerateSideEffects !== true && params.attempt.replayMetadata.hadPotentialSideEffects),
  );
}

/** A final stop may author silence independently of prior external effects and delivery custody. */
export function shouldTreatEmptyAssistantReplyAsSilent(params: {
  allowEmptyAssistantReplyAsSilent?: boolean;
  terminalReplyExpectation?: ReplyExpectation;
  payloadCount: number;
  aborted: boolean;
  timedOut: boolean;
  attempt: IncompleteTurnAttempt;
}): boolean {
  if (params.attempt.inputAlreadyDelivered) {
    return !params.aborted && !params.timedOut && params.attempt.terminal.kind === "ok";
  }
  const assistant = classifyAssistantTurn(params);
  const completion = resolveReplyCompletion(
    resolveReplyExpectation(params),
    assistant.silent ? "silent" : params.payloadCount === 0 ? "empty" : "ready",
  );
  return (
    completion.outcome === "silent" &&
    !params.aborted &&
    !params.timedOut &&
    params.attempt.terminal.kind !== "failed" &&
    assistant.silent &&
    assistant.assistant?.stopReason === "stop"
  );
}

/**
 * Builds the retry instruction for reasoning-only turns that consumed provider
 * output budget but produced no visible assistant text.
 */
function resolveReasoningOnlyRetryInstruction(params: IncompleteTurnRecoveryParams): string | null {
  if (shouldSkipNonVisibleTurnRetry(params) || !shouldApplyNonVisibleTurnRetryGuard(params)) {
    return null;
  }

  const assistant = resolveCurrentAttemptAssistant(params.attempt);
  // Unsigned thinking blocks have no cryptographic signature; assessLastAssistantMessage
  // returns "incomplete-thinking" for them. Empty content also returns "incomplete-thinking",
  // so the content.length > 0 guard is required to distinguish the two cases.
  return joinAssistantTexts(params.attempt.assistantTexts).length === 0 &&
    assistant &&
    assistant.stopReason !== "error" &&
    // Replay omits token-limited reasoning, so no partial turn remains to continue.
    !isReasoningOnlyLengthAssistantTurn(assistant) &&
    !assistant.openclawDelivery?.tts?.text?.trim() &&
    Array.isArray(assistant.content) &&
    assistant.content.length > 0 &&
    assessLastAssistantMessage(assistant) !== "valid"
    ? REASONING_ONLY_RETRY_INSTRUCTION
    : null;
}

type SettledToolCall = { id: string | null; name: string | null };

function readSettledToolCalls(
  message: EmbeddedRunAttemptResult["currentAttemptAssistant"] | null | undefined,
): SettledToolCall[] {
  if (!Array.isArray(message?.content)) {
    return [];
  }
  return message.content.flatMap((item) => {
    const block = item as { type?: unknown; id?: unknown; name?: unknown } | null;
    return block?.type === "toolCall"
      ? [
          {
            id: typeof block.id === "string" ? block.id : null,
            name: typeof block.name === "string" ? block.name : null,
          },
        ]
      : [];
  });
}

/** Proves settlement and intentional termination for the exact current-turn tool-call batch. */
export function resolveSettledToolBatchEvidence(
  attempt: IncompleteTurnAttempt,
  // Set only when the attempt stopped before its next model call: a user message after
  // the current attempt's batch was steered into this run and does not start a new turn.
  options?: { midTurn?: boolean },
) {
  const snapshot = attempt.messagesSnapshot ?? [];
  let assistant = attempt.currentAttemptAssistant;
  let assistantIndex = assistant ? snapshot.indexOf(assistant) : -1;
  const latestUserIndex = snapshot.findLastIndex(
    (message, index) =>
      message.role === "user" &&
      !(options?.midTurn && assistantIndex >= 0 && index > assistantIndex),
  );
  if (assistantIndex <= latestUserIndex || readSettledToolCalls(assistant).length === 0) {
    assistantIndex = snapshot.findLastIndex(
      (message, index) =>
        index > latestUserIndex &&
        message.role === "assistant" &&
        readSettledToolCalls(message).length > 0,
    );
    const candidate = assistantIndex >= 0 ? snapshot[assistantIndex] : undefined;
    assistant = candidate?.role === "assistant" ? candidate : undefined;
  }
  const requestedToolCalls = readSettledToolCalls(assistant);
  // Results must follow their owning assistant; session-wide reused ids cannot settle a new turn.
  const settledToolResults = new Map(
    (assistantIndex >= 0 ? snapshot.slice(assistantIndex + 1) : []).flatMap((message) => {
      return message.role === "toolResult" &&
        typeof message.toolCallId === "string" &&
        typeof message.toolName === "string"
        ? [[message.toolCallId, message] as const]
        : [];
    }),
  );
  // Transcript proof: every call in the batch has its result persisted. Nested
  // code-mode work (exec status "waiting") keeps lifecycle items active while
  // the outer result is already recorded, so this is the weaker of the two.
  const allToolCallsRecorded =
    requestedToolCalls.length > 0 &&
    requestedToolCalls.every(
      ({ id, name }) =>
        id !== null && name !== null && settledToolResults.get(id)?.toolName === name,
    );
  const allToolsProvenSettled =
    allToolCallsRecorded &&
    attempt.itemLifecycle.startedCount > 0 &&
    attempt.itemLifecycle.completedCount === attempt.itemLifecycle.startedCount &&
    attempt.itemLifecycle.activeCount === 0;
  // Producer-recorded fact from the tool completion handler: one of this batch's
  // exec results parked a Code Mode run, which is the only legitimate reason a
  // fully recorded batch still shows active lifecycle items.
  const parkedCodeModeRun =
    allToolCallsRecorded &&
    requestedToolCalls.some(({ id }) =>
      attempt.toolMetas.some(
        (entry) => entry.toolCallId === id && entry.codeModeSuspended === true,
      ),
    );
  const failedToolNames = new Set(
    requestedToolCalls.flatMap(({ id, name }) =>
      id !== null && name !== null && settledToolResults.get(id)?.isError === true ? [name] : [],
    ),
  );
  const hasStaleToolError = Boolean(
    attempt.lastToolError &&
    assistant?.stopReason === "toolUse" &&
    allToolsProvenSettled &&
    failedToolNames.size === 0,
  );
  // ToolErrorSummary has no call id: its owner must match a failed result in the
  // proven terminal batch, or a stale/unrelated error could authorize continuation.
  // A fully settled successful batch proves that a retained error belongs to an
  // earlier tool and cannot block text-only finalization of the current batch.
  const hasUnsettledToolError = Boolean(
    attempt.lastToolError &&
    !hasStaleToolError &&
    (assistant?.stopReason !== "toolUse" ||
      !allToolsProvenSettled ||
      !failedToolNames.has(attempt.lastToolError.toolName)),
  );
  const intentionalTermination =
    allToolsProvenSettled &&
    assistant?.stopReason === "toolUse" &&
    failedToolNames.size === 0 &&
    !hasUnsettledToolError &&
    !hasAsyncActivity(attempt.toolMetas) &&
    requestedToolCalls.every(({ id, name }) => {
      const metadata = attempt.toolMetas.findLast(
        (entry) => entry.toolCallId === id && entry.toolName === name,
      );
      return metadata?.terminate === true && metadata.isError !== true;
    });
  return {
    assistant,
    allToolCallsRecorded,
    allToolsProvenSettled,
    parkedCodeModeRun,
    failedToolNames,
    hasStaleToolError,
    hasUnsettledToolError,
    intentionalTermination,
    terminatedAtPendingYield:
      intentionalTermination &&
      requestedToolCalls.some(
        ({ id, name }) =>
          id !== null &&
          name === "sessions_yield" &&
          attempt.toolMetas.findLast((entry) => entry.toolCallId === id && entry.toolName === name)
            ?.terminate === true &&
          settledToolResults.get(id)?.isError !== true &&
          isResumingAlreadyPendingSessionsYieldResult(name, settledToolResults.get(id)),
      ),
  };
}

/** True when the settled turn ended at the output token limit rather than by choice. */
export function isSettledTurnCutOffByOutputLimit(
  attempt: Pick<
    EmbeddedRunAttemptResult,
    "currentAttemptAssistant" | "currentAttemptCompletedAssistant"
  >,
): boolean {
  return resolveCurrentAttemptAssistant(attempt)?.stopReason === "length";
}

/** Selects the instruction and tool policy for one continuation after settled tools. */
export function resolveSettledToolTerminalContinuation(
  params: IncompleteTurnRecoveryParams & {
    allowEmptyStopContinuation?: boolean;
    replyDeliveryState: ReplyDeliveryState;
    payloadCount: number;
    hasTerminalToolPresentation?: boolean;
  },
): { instruction: string; disableTools: boolean } | null {
  const { attempt } = params;
  const {
    assistant: toolBatchAssistant,
    allToolsProvenSettled,
    parkedCodeModeRun,
    failedToolNames,
    hasStaleToolError,
    hasUnsettledToolError,
    intentionalTermination,
  } = resolveSettledToolBatchEvidence(attempt);
  const terminal = attempt.terminal;
  const idlePromptTimeout =
    terminal.kind === "timeout" &&
    terminal.phase === "prompt" &&
    terminal.source === "idle" &&
    attempt.currentAttemptReplayMetadata?.hadPotentialSideEffects === true;
  const assistantState = classifyAssistantTurn(params);
  // Signed reasoning may have no visible answer without being an empty response.
  const nonVisibleStopAfterSettledTools = Boolean(
    params.allowEmptyStopContinuation &&
    (assistantState.assistant?.stopReason === "stop" ||
      assistantState.assistant?.stopReason === "length") &&
    attempt.toolMetas.length > 0 &&
    attempt.toolMetas.every((tool) => tool.isError !== true && tool.asyncStarted !== true) &&
    attempt.itemLifecycle.startedCount > 0 &&
    attempt.itemLifecycle.completedCount === attempt.itemLifecycle.startedCount &&
    attempt.itemLifecycle.activeCount === 0 &&
    assistantState.visibleText.length === 0,
  );
  if (
    params.payloadCount !== 0 ||
    (assistantState.assistant?.stopReason === "stop" && assistantState.visibleText.length > 0) ||
    // Optional authored silence skips generation without clearing tool failure evidence.
    (!params.allowEmptyStopContinuation &&
      assistantState.silent &&
      assistantState.nonVisibleEligibleForSilentReply) ||
    params.hasTerminalToolPresentation ||
    params.aborted ||
    ((params.timedOut || terminal.kind === "timeout") && !idlePromptTimeout) ||
    (terminal.kind === "failed" && !attempt.settledTurnFinalizationContext) ||
    (toolBatchAssistant?.stopReason === "toolUse"
      ? !allToolsProvenSettled
      : !nonVisibleStopAfterSettledTools) ||
    intentionalTermination ||
    parkedCodeModeRun ||
    hasUnsettledToolError ||
    // A denied action must not reopen tools after an empty stop. Settled execution
    // failures retain their existing continuation and text-only summary contracts.
    (attempt.lastToolError?.executionStarted === false &&
      assistantState.assistant?.stopReason !== "toolUse") ||
    hasAsyncActivity(attempt.toolMetas) ||
    hasOwedSessionSpawn(attempt.acceptedSessionSpawns) ||
    attempt.clientToolCalls ||
    attempt.yieldDetected ||
    attempt.didSendDeterministicApprovalPrompt ||
    attempt.hasToolMediaBlockReply ||
    params.replyDeliveryState !== "missing" ||
    !shouldApplyNonVisibleTurnRetryGuard(params)
  ) {
    return null;
  }
  // Only explicit current-attempt evidence permits extending the work. The
  // isolated finalizer remains text-only after possible effects or missing evidence.
  const keepTools =
    (assistantState.assistant?.stopReason === "stop" ||
      assistantState.assistant?.stopReason === "length") &&
    assistantState.visibleText.length === 0 &&
    attempt.currentAttemptReplayMetadata?.hadPotentialSideEffects === false;
  const resultRequired = params.terminalReplyExpectation === "result-required";
  const instruction = keepTools
    ? `${READ_ONLY_TOOL_CONTINUATION_INSTRUCTION}${resultRequired ? " NO_REPLY is not allowed." : ""}`
    : `${resultRequired ? REQUIRED_RESULT_TOOL_TERMINAL_CONTINUATION_INSTRUCTION : SETTLED_TOOL_TERMINAL_CONTINUATION_INSTRUCTION}${
        // A tool-free summary of a cut-off turn cannot finish the work, so it must not certify it.
        isSettledTurnCutOffByOutputLimit(attempt) ? ` ${OUTPUT_LIMIT_FINALIZATION_INSTRUCTION}` : ""
      }`;
  return {
    // An earlier failure the turn never recovered from may not block the summary,
    // but the summary must still account for it.
    instruction:
      allToolsProvenSettled && (failedToolNames.size > 0 || hasStaleToolError)
        ? `${instruction} ${TOOL_FAILURE_INSTRUCTION}`
        : instruction,
    disableTools: !keepTools,
  };
}

/**
 * A pre-dispatch rejection ran nothing. Error turns are never silent replies,
 * so inspect model output directly rather than the host's failure notice.
 * Visible progress text from the rejected turn does not make the replay
 * unsafe: the call never ran. Callers still veto a delivered final answer.
 */
export function isRejectedBeforeDispatch(attempt: IncompleteTurnAttempt): boolean {
  const assistant = resolveCurrentAttemptAssistant(attempt);
  return (
    (attempt.itemLifecycle.completedCount > 0 ||
      (!isTerminalAssistantError(assistant) &&
        !shouldRetrySilentErrorAssistantTurn({ attempt, assistant }))) &&
    !attempt.hasToolMediaBlockReply &&
    assistant?.stopReason === "error" &&
    (assistant.errorCode === MALFORMED_TOOL_CALL_ARGUMENTS_ERROR_CODE ||
      assistant.errorCode === OVERSIZED_TOOL_CALL_ARGUMENTS_ERROR_CODE ||
      isPreDispatchToolCallRejectionMessage(assistant.errorMessage)) &&
    readSettledToolCalls(assistant).length === 0
  );
}

/**
 * Builds the retry instruction for empty assistant turns when the provider/model
 * is eligible for non-visible turn recovery.
 */
function resolveEmptyResponseRetryInstruction(
  params: IncompleteTurnRecoveryParams & {
    payloadCount: number;
    replyDeliveryState: ReplyDeliveryState;
  },
): string | null {
  const assistantState = classifyAssistantTurn(params);
  const assistant = assistantState.assistant ?? null;
  const rejectedBeforeDispatch =
    params.replyDeliveryState === "missing" && isRejectedBeforeDispatch(params.attempt);
  let consumedToolFailure = false;
  if (
    rejectedBeforeDispatch &&
    assistant &&
    params.attempt.lastToolError?.executionStarted === false
  ) {
    const messages = params.attempt.messagesSnapshot;
    const failureIndex = messages.findLastIndex(
      (message) => message.role === "toolResult" && message.isError,
    );
    const failure = messages[failureIndex];
    const latestUserIndex = messages.findLastIndex((message) => message.role === "user");
    // A later refusal cannot erase an earlier failure that may have caused effects.
    consumedToolFailure =
      failureIndex > latestUserIndex &&
      failureIndex < messages.indexOf(assistant) &&
      failure?.role === "toolResult" &&
      failure.toolName === params.attempt.lastToolError.toolName &&
      messages
        .slice(latestUserIndex + 1, failureIndex + 1)
        .every(
          (message) =>
            message.role !== "toolResult" ||
            !message.isError ||
            readToolEffectReceipt(message)?.state === "not_started",
        );
  }
  if (
    shouldSkipNonVisibleTurnRetry({
      ...params,
      tolerateSideEffects: rejectedBeforeDispatch,
      consumedToolFailure,
    })
  ) {
    return null;
  }

  if (params.attempt.textToolCallAttempt) {
    return params.attempt.textToolCallName ? TEXT_TOOL_CALL_RETRY_INSTRUCTION : null;
  }

  // A tool-use stop with no structured call executed nothing; its text is not an answer.
  const toolUseWithoutCall =
    assistant?.stopReason === "toolUse" &&
    readSettledToolCalls(assistant).length === 0 &&
    params.attempt.toolMetas.length === 0 &&
    params.attempt.itemLifecycle.startedCount === 0;
  if (!assistantState.emptyResponse && !toolUseWithoutCall && !rejectedBeforeDispatch) {
    return null;
  }

  if (
    assistant?.stopReason === "stop" &&
    isOllamaIncompleteTurnProvider(params) &&
    !hasPositiveOutputTokenUsage(assistant)
  ) {
    return null;
  }

  if (
    shouldApplyNonVisibleTurnRetryGuard(params) ||
    // Keep the generic zero-usage stop retry for providers that expose a
    // provider-neutral "nothing was generated" signal, even outside the
    // provider allowlist above.
    isZeroUsageEmptyStopAssistantTurn(assistant)
  ) {
    if (rejectedBeforeDispatch) {
      return assistant?.errorCode === OVERSIZED_TOOL_CALL_ARGUMENTS_ERROR_CODE
        ? OVERSIZED_TOOL_CALL_RETRY_INSTRUCTION
        : REJECTED_TOOL_CALL_RETRY_INSTRUCTION;
    }
    return toolUseWithoutCall
      ? TOOL_USE_WITHOUT_CALL_RETRY_INSTRUCTION
      : params.terminalReplyExpectation === "result-required"
        ? REQUIRED_RESULT_RETRY_INSTRUCTION
        : EMPTY_RESPONSE_RETRY_INSTRUCTION;
  }

  return null;
}

export function resolveNonVisibleTurnRetryInstructions(
  params: IncompleteTurnRecoveryParams & {
    payloadCount: number;
    replyDeliveryState: ReplyDeliveryState;
    settledToolPayloadCount: number;
    hasTerminalToolPresentation?: boolean;
  },
): [reasoningOnly: string | null, emptyResponse: string | null] {
  const settled = resolveSettledToolTerminalContinuation({
    ...params,
    payloadCount: params.settledToolPayloadCount,
    allowEmptyStopContinuation: true,
  });
  return settled?.disableTools === false
    ? [null, settled.instruction]
    : [resolveReasoningOnlyRetryInstruction(params), resolveEmptyResponseRetryInstruction(params)];
}

export function resolveSettledTurnFinalizationRequest(input: {
  runParams: TerminalRunParams;
  attempt: EmbeddedRunAttemptResult;
  activeErrorContext: { provider: string; model: string };
  modelApi: string | undefined;
  executionContract: string | undefined;
  payloadsWithToolMedia: EmbeddedAgentRunResult["payloads"];
  recoveredFinalAssistantPayloadsAfterPromptTimeout?: EmbeddedAgentRunResult["payloads"];
  hasTerminalToolPresentation: boolean;
  terminalState: EmbeddedRunTerminalState;
  settledTurnFinalizationAvailable: boolean;
  replyDeliveryState?: ReplyDeliveryState;
}): string | null {
  if (
    !input.settledTurnFinalizationAvailable ||
    resolveReplyExpectation(input.runParams) === "optional" ||
    isTerminalAssistantError(resolveCurrentAttemptAssistant(input.attempt)) ||
    (input.replyDeliveryState ?? "missing") !== "missing"
  ) {
    return null;
  }
  const terminalAborted = isEmbeddedRunTerminalAbort(input.terminalState.outcome);
  const terminalTimedOut = isEmbeddedRunTerminalTimeout(input.terminalState.outcome);
  // Generated errors and pre-tool commentary are fallback surfaces, not authored answers.
  const preparedPayloadCount = countSettledTurnDeliveryPayloads({
    payloads: input.payloadsWithToolMedia,
    attempt: input.attempt,
  });
  const payloadCount =
    input.recoveredFinalAssistantPayloadsAfterPromptTimeout?.length ?? preparedPayloadCount;
  const emptyAssistantReplyIsSilent = shouldTreatEmptyAssistantReplyAsSilent({
    terminalReplyExpectation: resolveReplyExpectation(input.runParams),
    payloadCount,
    aborted: terminalAborted,
    timedOut: terminalTimedOut,
    attempt: input.attempt,
  });
  if (emptyAssistantReplyIsSilent) {
    return null;
  }
  const continuation = resolveSettledToolTerminalContinuation({
    provider: input.activeErrorContext.provider,
    modelId: input.activeErrorContext.model,
    modelApi: input.modelApi,
    executionContract: input.executionContract,
    terminalReplyExpectation: resolveReplyExpectation(input.runParams),
    replyDeliveryState: input.replyDeliveryState ?? "missing",
    allowEmptyStopContinuation: true,
    payloadCount,
    hasTerminalToolPresentation: input.hasTerminalToolPresentation,
    aborted: terminalAborted,
    timedOut: terminalTimedOut,
    attempt: input.attempt,
  });
  return continuation?.disableTools ? continuation.instruction : null;
}

export function resolveIntentionalToolCompletion(attempt: IncompleteTurnAttempt) {
  const batch = resolveSettledToolBatchEvidence(attempt);
  if (!batch.intentionalTermination) {
    return undefined;
  }
  return !attempt.yieldDetected && batch.terminatedAtPendingYield ? "pending-yield" : "tool-batch";
}
