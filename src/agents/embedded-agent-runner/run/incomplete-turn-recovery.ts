import { isResponsesOutputLimitToolCallError } from "@openclaw/ai/diagnostics";
import { isContextOverflow } from "@openclaw/ai/internal/runtime";
import {
  hasOnlyAssistantReasoningContent,
  isReasoningOnlyLengthAssistantTurn,
} from "@openclaw/ai/internal/shared";
import { REPETITIVE_OUTPUT_STOPPED_TEXT } from "../../../../packages/agent-core/src/errors.js";
import {
  createToolCallOccurrenceQueue,
  isSyntheticMissingToolResult,
} from "../../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import { findReplyEnvelopeStart } from "../../../auto-reply/reply/tagged-reply-control.js";
import type { PrepareAssistantTranscriptMessage } from "../../../config/sessions/transcript-assistant-delivery.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import {
  MALFORMED_TOOL_CALL_ARGUMENTS_ERROR_CODE,
  OVERSIZED_TOOL_CALL_ARGUMENTS_ERROR_CODE,
  REPETITIVE_OUTPUT_ERROR_CODE,
  type ToolResultMessage,
} from "../../../llm/types.js";
import { isTerminalAssistantError } from "../../../llm/utils/retry.js";
import {
  hasUnansweredSteeredUserInput,
  isSteeredInputForRun,
} from "../../../sessions/reply-operation-steered-input.js";
import { extractAssistantPhaseText } from "../../../shared/chat-message-content.js";
import { isSkillReadRecoveryMessage } from "../../../skills/skill-read-error.js";
import { hasAcceptedSessionSpawn, hasOwedSessionSpawn } from "../../accepted-session-spawn.js";
import type { CompletedAssistantAnswer } from "../../embedded-agent-subscribe.handlers.types.js";
import { isPreDispatchToolCallRejectionMessage } from "../../failover/message-patterns.js";
import {
  observeReplyDelivery,
  resolveReplyCompletion,
  resolveReplyExpectation,
  type ReplyDeliveryObserver,
  type ReplyDeliveryState,
  type ReplyExpectation,
} from "../../reply-completion.js";
import { readToolEffectReceipt } from "../../tool-effect-receipt.js";
import {
  persistedUserTurnKey,
  TOOL_FAILURE_INSTRUCTION,
  turnHoldsToolFailureInstruction,
} from "../../tool-outcome-instructions.js";
import { isResumingAlreadyPendingSessionsYieldResult } from "../../tools/sessions-yield-tool.js";
import { isFailoverProviderRefusal } from "../embedded-cyber-failover.js";
import { isZeroUsageEmptyStopAssistantTurn } from "../empty-assistant-turn.js";
import { log } from "../logger.js";
import { assessLastAssistantMessage } from "../thinking.js";
import type { EmbeddedAgentRunResult } from "../types.js";
import {
  hasAsyncActivity,
  hasAttemptTerminalState,
  isCurrentAttemptReplaySafe,
  resolveAttemptReplyCustody,
  resolveCurrentAttemptAssistant,
} from "./attempt-terminal-evidence.js";
import {
  classifyAssistantTurn,
  countSettledTurnDeliveryPayloads,
  hasComposedVisibleAnswerAfterSettledTools,
  hasPositiveOutputTokenUsage,
  isOllamaIncompleteTurnProvider,
  joinAssistantTexts,
  shouldApplyNonVisibleTurnRetryGuard,
  type IncompleteTurnAttempt,
} from "./incomplete-turn-classification.js";
import type { RunEmbeddedAgentInternalParams as TerminalRunParams } from "./internal-params.js";
import { resolveProviderRefusal } from "./provider-refusal.js";
import {
  isEmbeddedRunTerminalAbort,
  isEmbeddedRunTerminalTimeout,
  type EmbeddedRunTerminalState,
} from "./terminal-outcome.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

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
export const DELIVERED_TEXT_TOOL_CALL_LITERAL_EXAMPLE_TAG = "[[literal_example]]";
export const DELIVERED_TEXT_TOOL_CALL_NO_TOOL_NEEDED_TAG = "[[no_tool_needed]]";
const EXACT_LITERAL_EXAMPLE_TAG_RE = /^\s*\[\[\s*literal_example\s*\]\]\s*$/i;
const EXACT_NO_TOOL_NEEDED_TAG_RE = /^\s*\[\[\s*no_tool_needed\s*\]\]\s*$/i;

function unwrapDeliveredTextToolCallControlEnvelope(text: string): string {
  const end = /<\/final>\s*$/i.exec(text)?.index;
  if (end === undefined) {
    return text;
  }
  const start = findReplyEnvelopeStart(text);
  return start === undefined || start > end ? text : text.slice(start, end);
}

export function isDeliveredTextToolCallLiteralExampleTag(text?: string): boolean {
  return Boolean(
    text && EXACT_LITERAL_EXAMPLE_TAG_RE.test(unwrapDeliveredTextToolCallControlEnvelope(text)),
  );
}

export function isDeliveredTextToolCallControlTag(text?: string): boolean {
  if (!text) {
    return false;
  }
  const unwrapped = unwrapDeliveredTextToolCallControlEnvelope(text);
  return (
    EXACT_LITERAL_EXAMPLE_TAG_RE.test(unwrapped) || EXACT_NO_TOOL_NEEDED_TAG_RE.test(unwrapped)
  );
}

export function wrapDeliveredTextToolCallTranscriptPreparer(
  base?: PrepareAssistantTranscriptMessage,
): PrepareAssistantTranscriptMessage {
  return (message, sourceText) => {
    const prepared = base ? base(message, sourceText) : message;
    const hasToolCall =
      Array.isArray(prepared.content) &&
      prepared.content.some(
        (block) =>
          typeof block === "object" &&
          block !== null &&
          (block as { type?: unknown }).type === "toolCall",
      );
    if (
      !hasToolCall &&
      isDeliveredTextToolCallControlTag(sourceText ?? extractAssistantPhaseText(prepared))
    ) {
      return { ...prepared, display: false };
    }
    return prepared;
  };
}

const DELIVERED_TEXT_TOOL_CALL_RETRY_INSTRUCTION =
  `You wrote a tool call as text, so nothing ran for that call. ` +
  `Only call the tool natively through the tool interface if the conversation clearly shows the user asked you to perform that action. ` +
  `If the user asked for the tool call as literal text or an example without executing it, do not call any tools and reply with ONLY ${DELIVERED_TEXT_TOOL_CALL_LITERAL_EXAMPLE_TAG}. ` +
  `If the conversation does not ask to run a tool (for example, the user is closing the conversation or intent is unclear), do not call any tools and reply with ONLY ${DELIVERED_TEXT_TOOL_CALL_NO_TOOL_NEEDED_TAG}.`;
const TOOL_USE_WITHOUT_CALL_RETRY_INSTRUCTION =
  "The previous assistant turn stopped for tool use but contained no tool call, so nothing ran. Continue from the current state: call the tool you need through the tool interface instead of writing the call as text, or produce the visible answer now. Do not restart from scratch.";
const REJECTED_TOOL_CALL_RETRY_INSTRUCTION =
  "The previous assistant turn's tool call was rejected before it ran because the provider returned incomplete or malformed tool-call arguments, so nothing ran for that call. Any visible text from that turn has already been shown; do not repeat it. Continue from the current state: re-issue the call you need through the tool interface with complete, valid JSON arguments, or produce the visible answer now. Do not repeat completed tool calls or restart from scratch.";
const OVERSIZED_TOOL_CALL_RETRY_INSTRUCTION =
  "The previous assistant turn's tool call was rejected before it ran because its arguments exceeded the 256,000-byte limit for one tool call, so nothing ran for that call. Any visible text from that turn has already been shown; do not repeat it. Continue from the current state: split the work into several smaller tool calls (for example, write a large file in parts), or produce the visible answer now. Do not repeat completed tool calls or restart from scratch.";
const SETTLED_TOOL_TERMINAL_CONTINUATION_INSTRUCTION =
  "Your turn ended without a final reply. Give results, not progress. Note unfinished work. If already answered, answer exactly NO_REPLY. Do not repeat completed tool calls or restart from scratch. Answer from the results already recorded.";
const REQUIRED_RESULT_TOOL_TERMINAL_CONTINUATION_INSTRUCTION =
  "Your turn ended without a final result. Continue from the current transcript and produce the required result now. NO_REPLY is not allowed. Do not repeat completed tool calls or restart from scratch. Answer from the results already recorded.";
const READ_ONLY_TOOL_CONTINUATION_INSTRUCTION =
  "Your turn ended before completing the task. Continue from the current transcript, using tools for any remaining work, then produce the final reply. Do not repeat completed tool calls or restart from scratch.";
const LENGTH_LIMIT_FINALIZATION_INSTRUCTION =
  "Your previous turn reached a length limit, so the task may be incomplete. Report only what the tool results show was done, and say plainly what was not finished. Do not describe unfinished steps as done.";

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

export function settledReplyStopReason(
  attempt: Pick<IncompleteTurnAttempt, "keptAnswer" | "sourceReplyDeliveryState">,
  operation: object | undefined,
): "reply_delivered" | "reply_composed" | undefined {
  if (
    attempt.sourceReplyDeliveryState === "delivered" &&
    !hasUnansweredSteeredUserInput(operation)
  ) {
    return "reply_delivered";
  }
  // A segment closes when the next user input arrives. Only the current input's
  // answer can stop its recovery. Earlier answers travel with the handoff.
  return attempt.keptAnswer ? "reply_composed" : undefined;
}

export async function resolveReplyAfterFailedModelStep(
  attempt: Parameters<typeof resolveAttemptReplyCustody>[0] &
    Pick<EmbeddedRunAttemptResult, "assistantTexts" | "messagesSnapshot"> & {
      answerSegments?: readonly { messageEnd: number; textEnd?: number }[];
      lastAssistantMessageStartIndex?: number;
      keptAnswer?: CompletedAssistantAnswer;
    },
  observer: ReplyDeliveryObserver | undefined,
): Promise<ReturnType<typeof resolveAttemptReplyCustody> | "composed"> {
  const custody = resolveAttemptReplyCustody(attempt);
  if (custody !== "owed") {
    return custody;
  }
  const lastMessage = attempt.messagesSnapshot.at(-1);
  const refusedMessage =
    lastMessage?.role === "assistant" &&
    isFailoverProviderRefusal(resolveProviderRefusal(lastMessage))
      ? lastMessage
      : undefined;
  if (
    attempt.keptAnswer !== undefined ||
    hasComposedVisibleAnswerAfterSettledTools({
      assistantTexts: refusedMessage
        ? []
        : attempt.assistantTexts
            .slice(attempt.answerSegments?.at(-1)?.textEnd ?? 0)
            .filter((text) => text.trim() !== REPETITIVE_OUTPUT_STOPPED_TEXT),
      messagesSnapshot: attempt.messagesSnapshot
        .map((message) =>
          message.role === "assistant" && message.errorCode === REPETITIVE_OUTPUT_ERROR_CODE
            ? {
                ...message,
                content: message.content.filter(
                  (block) => block.type !== "text" || block.text !== REPETITIVE_OUTPUT_STOPPED_TEXT,
                ),
              }
            : message,
        )
        .slice(0, refusedMessage ? -1 : undefined),
    })
  ) {
    return "composed";
  }
  const delivery = await observeReplyDelivery(
    observer,
    (attempt.answerSegments?.at(-1)?.messageEnd ?? -1) + 1,
    (error) =>
      log.warn(
        `reply delivery observation failed; retaining custody: ${formatErrorMessage(error)}`,
      ),
    refusedMessage ? attempt.lastAssistantMessageStartIndex : undefined,
  );
  return resolveAttemptReplyCustody(attempt, delivery);
}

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
    isResponsesOutputLimitToolCallError(assistant)
  ) {
    return false;
  }

  const { content } = assistant;
  if (!Array.isArray(content)) {
    return false;
  }
  if (content.every((block) => block.type === "text" && !block.text.trim())) {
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

function resolveReasoningOnlyRetryInstruction(params: IncompleteTurnRecoveryParams): string | null {
  if (shouldSkipNonVisibleTurnRetry(params) || !shouldApplyNonVisibleTurnRetryGuard(params)) {
    return null;
  }

  const assistant = resolveCurrentAttemptAssistant(params.attempt);
  return joinAssistantTexts(params.attempt.assistantTexts).length === 0 &&
    assistant &&
    assistant.stopReason !== "error" &&
    !isReasoningOnlyLengthAssistantTurn(assistant) &&
    !assistant.openclawDelivery?.tts?.text?.trim() &&
    Array.isArray(assistant.content) &&
    assistant.content.length > 0 &&
    assessLastAssistantMessage(assistant) !== "valid"
    ? REASONING_ONLY_RETRY_INSTRUCTION
    : null;
}

type SettledToolCall = {
  id: string | null;
  name: string | null;
  result?: ToolResultMessage;
  metadata?: EmbeddedRunAttemptResult["toolMetas"][number];
};

function toolOccurrenceKey(id: string, name: string): string {
  return JSON.stringify([id, name]);
}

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

type ToolBatchAssistant = NonNullable<EmbeddedRunAttemptResult["currentAttemptAssistant"]>;

function sameToolResponse(
  issued: ToolBatchAssistant,
  fragment: ToolBatchAssistant,
): boolean | undefined {
  const responseId = issued.responseId?.trim();
  const fragmentResponseId = fragment.responseId?.trim();
  if (responseId && fragmentResponseId) {
    return responseId === fragmentResponseId;
  }
  const turnId = issued.turnId?.trim();
  const fragmentTurnId = fragment.turnId?.trim();
  if ((!responseId && !turnId) || (!fragmentResponseId && !fragmentTurnId)) {
    return undefined;
  }
  return turnId === fragmentTurnId;
}

function isSuccessfulTerminalCall({ metadata }: SettledToolCall): boolean {
  return metadata?.terminate === true && metadata.isError !== true;
}

function isToolBatchPresentation(
  issued: EmbeddedRunAttemptResult["currentAttemptAssistant"],
  fragment: ToolBatchAssistant,
  hasTerminalCall: boolean,
): boolean {
  if (!issued || readSettledToolCalls(fragment).length > 0) {
    return false;
  }
  const sameResponse = sameToolResponse(issued, fragment);
  if (
    sameResponse === true &&
    issued.content.some((block) => block?.type === "toolCall" && block.async)
  ) {
    return true;
  }
  return (
    hasTerminalCall &&
    sameResponse !== false &&
    fragment.stopReason === "stop" &&
    fragment.content.some((block) => block?.type === "text" && block.text.trim())
  );
}

/** Runtime notice that resumes a transcript cut off at the provider's output limit. */
export function buildOutputLimitNoticeText(toolCallId: string | undefined): string {
  return (
    (toolCallId
      ? `Runtime notice: The tool call ${JSON.stringify(toolCallId.slice(0, 200))} was cut off at the provider's output limit (max_output_tokens) and was not executed. Split the remaining work into smaller tool calls with shorter arguments only if the original request allows continuing that work. `
      : "Runtime notice: The model response reached the provider's output limit (max_output_tokens) before producing an answer. Continue with a shorter response and smaller tool calls only if the original request allows continuing that work. ") +
    "Use recorded tool results to determine what completed, and do not repeat completed actions. Inspect state only for actions whose outcomes are unknown."
  );
}

/** A bodyless length stop can interrupt unfinished work after a tool returned. */
export function isEmptyLengthStop(
  assistant: EmbeddedRunAttemptResult["lastAssistant"],
  contextTokenBudget: number | undefined,
  attempt: Pick<EmbeddedRunAttemptResult, "lastToolError">,
): boolean {
  return (
    assistant?.stopReason === "length" &&
    assistant.content.length === 0 &&
    !isContextOverflow(assistant, contextTokenBudget) &&
    !attempt.lastToolError
  );
}

export function settledToolsAllowContinuation(
  attempt: Pick<EmbeddedRunAttemptResult, "toolMetas" | "didSendDeterministicApprovalPrompt">,
  settledEvidence: { intentionalTermination: boolean },
  allowSettledAsync = false,
): boolean {
  return (
    !settledEvidence.intentionalTermination &&
    (allowSettledAsync || !hasAsyncActivity(attempt.toolMetas)) &&
    !attempt.didSendDeterministicApprovalPrompt
  );
}

/** The finished attempt's transcript can be continued without replaying unsettled work. */
export function canContinueSettledTranscript(
  attempt: Pick<
    EmbeddedRunAttemptResult,
    | "toolMetas"
    | "didSendDeterministicApprovalPrompt"
    | "itemLifecycle"
    | "replayMetadata"
    | "currentAttemptReplayMetadata"
  >,
  settledEvidence: { intentionalTermination: boolean; allToolsProvenSettled: boolean },
  allowSettledAsync = false,
): boolean {
  return (
    (isCurrentAttemptReplaySafe(attempt) || settledEvidence.allToolsProvenSettled) &&
    attempt.itemLifecycle.activeCount === 0 &&
    settledToolsAllowContinuation(attempt, settledEvidence, allowSettledAsync)
  );
}

/** Proves settlement and intentional termination for the exact current-turn tool-call batch. */
/**
 * A recorded structured_output is the collector's answer: its run ends without closing text,
 * beside any sibling call. Attempt-wide because harnesses differ in call IDs and message grouping.
 */
export function hasRecordedCollectorResult(
  toolMetas: EmbeddedRunAttemptResult["toolMetas"],
): boolean {
  return toolMetas.some(
    (entry) =>
      entry.toolName === "structured_output" && entry.terminate === true && entry.isError !== true,
  );
}

export function resolveSettledToolBatchEvidence(
  attempt: IncompleteTurnAttempt,
  options?: { midTurn?: boolean; run?: Pick<TerminalRunParams, "runId" | "replyOperation"> },
) {
  const snapshot = attempt.messagesSnapshot ?? [];
  let assistant = attempt.currentAttemptAssistant;
  let assistantIndex = assistant ? snapshot.indexOf(assistant) : -1;
  const run =
    resolveCurrentAttemptAssistant(attempt)?.stopReason === "error" ? options?.run : undefined;
  let latestSteer = -1;
  const latestUserIndex = snapshot.findLastIndex((message, index) => {
    if (
      message.role !== "user" ||
      (options?.midTurn && assistantIndex >= 0 && index > assistantIndex)
    ) {
      return false;
    }
    if (run && isSteeredInputForRun(message, run)) {
      latestSteer = Math.max(latestSteer, index);
      return false;
    }
    return true;
  });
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
  const streamedCalls: SettledToolCall[] = [];
  const unresolvedAsync = createToolCallOccurrenceQueue<SettledToolCall>();
  for (let i = latestUserIndex + 1; i < assistantIndex; i++) {
    const message = snapshot[i];
    if (message?.role === "assistant" && Array.isArray(message.content)) {
      const sameResponse = assistant && sameToolResponse(message, assistant);
      if (sameResponse === false) {
        continue;
      }
      for (const block of message.content) {
        if (block?.type === "toolCall" && block.async && block.id && block.name) {
          const call = { id: block.id, name: block.name };
          unresolvedAsync.add(toolOccurrenceKey(call.id, call.name), call);
          if (sameResponse) {
            streamedCalls.push(call);
          }
        }
      }
    } else if (
      message?.role === "toolResult" &&
      unresolvedAsync.size > 0 &&
      !isSyntheticMissingToolResult(message)
    ) {
      const call = unresolvedAsync.claim(toolOccurrenceKey(message.toolCallId, message.toolName));
      if (call) {
        call.result = message;
      }
    }
  }
  const currentCalls = readSettledToolCalls(assistant);
  const requestedToolCalls = [...streamedCalls, ...currentCalls];
  const pending = createToolCallOccurrenceQueue<SettledToolCall>();
  for (const call of requestedToolCalls.toReversed()) {
    if (call.id && call.name) {
      pending.add(toolOccurrenceKey(call.id, call.name), call);
    }
  }
  for (let i = attempt.toolMetas.length - 1; pending.size > 0 && i >= 0; i--) {
    const metadata = attempt.toolMetas[i];
    if (!metadata?.toolCallId) {
      continue;
    }
    const call = pending.claim(toolOccurrenceKey(metadata.toolCallId, metadata.toolName));
    if (call) {
      call.metadata = metadata;
    }
  }
  const hasTerminalCall = requestedToolCalls.some(isSuccessfulTerminalCall);
  pending.clear();
  for (const call of currentCalls) {
    if (call.id && call.name) {
      const key = toolOccurrenceKey(call.id, call.name);
      if (!unresolvedAsync.claim(key)) {
        pending.add(key, call);
      }
    }
  }
  for (const call of streamedCalls) {
    if (!call.result && call.id && call.name) {
      pending.add(toolOccurrenceKey(call.id, call.name), call);
    }
  }
  for (let i = assistantIndex + 1; pending.size > 0 && i < snapshot.length; i++) {
    const message = snapshot[i];
    if (
      !message ||
      (message.role === "assistant" &&
        !isToolBatchPresentation(assistant, message, hasTerminalCall)) ||
      (message.role === "user" && !(run && isSteeredInputForRun(message, run)))
    ) {
      break;
    }
    if (message.role === "toolResult" && !isSyntheticMissingToolResult(message)) {
      const call = pending.claim(toolOccurrenceKey(message.toolCallId, message.toolName));
      if (call) {
        call.result = message;
      }
    }
  }
  const allToolCallsRecorded =
    requestedToolCalls.length > 0 &&
    requestedToolCalls.every(
      ({ result, metadata }) =>
        result !== undefined && (assistantIndex > latestSteer || metadata !== undefined),
    );
  const allToolsProvenSettled =
    allToolCallsRecorded &&
    attempt.itemLifecycle.startedCount > 0 &&
    attempt.itemLifecycle.completedCount === attempt.itemLifecycle.startedCount &&
    attempt.itemLifecycle.activeCount === 0;
  const parkedCodeModeRun =
    allToolCallsRecorded &&
    requestedToolCalls.some(({ id }) =>
      attempt.toolMetas.some(
        (entry) => entry.toolCallId === id && entry.codeModeSuspended === true,
      ),
    );
  const failedToolNames = new Set(
    requestedToolCalls.flatMap(({ result }) => (result?.isError === true ? [result.toolName] : [])),
  );
  const hasStaleToolError = Boolean(
    attempt.lastToolError &&
    assistant?.stopReason === "toolUse" &&
    allToolsProvenSettled &&
    failedToolNames.size === 0,
  );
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
    !hasAsyncActivity(attempt.toolMetas) &&
    (hasRecordedCollectorResult(attempt.toolMetas) ||
      (failedToolNames.size === 0 &&
        !hasUnsettledToolError &&
        requestedToolCalls.every(isSuccessfulTerminalCall)));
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
        ({ name, result }) =>
          name === "sessions_yield" && isResumingAlreadyPendingSessionsYieldResult(name, result),
      ),
  };
}

export function isSettledTurnCutOffByLengthLimit(
  attempt: Pick<
    EmbeddedRunAttemptResult,
    "currentAttemptAssistant" | "currentAttemptCompletedAssistant"
  >,
): boolean {
  return resolveCurrentAttemptAssistant(attempt)?.stopReason === "length";
}

export function resolveSettledToolTerminalContinuation(
  params: IncompleteTurnRecoveryParams & {
    allowEmptyStopContinuation?: boolean;
    currentUserIdempotencyKey?: string;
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
  const nonVisibleStopAfterSettledTools = Boolean(
    params.allowEmptyStopContinuation &&
    (!toolBatchAssistant || allToolsProvenSettled) &&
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
    isSkillReadRecoveryMessage(attempt.lastToolError?.error) ||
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
  const keepTools =
    (assistantState.assistant?.stopReason === "stop" ||
      assistantState.assistant?.stopReason === "length") &&
    assistantState.visibleText.length === 0 &&
    attempt.currentAttemptReplayMetadata?.hadPotentialSideEffects === false;
  const resultRequired = params.terminalReplyExpectation === "result-required";
  const instruction = keepTools
    ? `${READ_ONLY_TOOL_CONTINUATION_INSTRUCTION}${resultRequired ? " NO_REPLY is not allowed." : ""}`
    : `${resultRequired ? REQUIRED_RESULT_TOOL_TERMINAL_CONTINUATION_INSTRUCTION : SETTLED_TOOL_TERMINAL_CONTINUATION_INSTRUCTION}${
        isSettledTurnCutOffByLengthLimit(attempt) ? ` ${LENGTH_LIMIT_FINALIZATION_INSTRUCTION}` : ""
      }`;
  return {
    instruction:
      allToolsProvenSettled &&
      (failedToolNames.size > 0 || hasStaleToolError) &&
      !turnHoldsToolFailureInstruction(attempt.messagesSnapshot, params.currentUserIdempotencyKey)
        ? `${instruction} ${TOOL_FAILURE_INSTRUCTION}`
        : instruction,
    disableTools: !keepTools,
  };
}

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

function resolveEmptyResponseRetryInstruction(
  params: IncompleteTurnRecoveryParams & {
    payloadCount: number;
    replyDeliveryState: ReplyDeliveryState;
    allowLiteralToolCallExample?: boolean;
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
    return params.attempt.textToolCallName
      ? params.allowLiteralToolCallExample
        ? DELIVERED_TEXT_TOOL_CALL_RETRY_INSTRUCTION
        : TEXT_TOOL_CALL_RETRY_INSTRUCTION
      : null;
  }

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

  if (shouldApplyNonVisibleTurnRetryGuard(params) || isZeroUsageEmptyStopAssistantTurn(assistant)) {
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
    allowLiteralToolCallExample?: boolean;
    settledToolPayloadCount: number;
    hasTerminalToolPresentation?: boolean;
    currentUserIdempotencyKey?: string;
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

export function resolveEmptyFinalization(params: {
  acceptableSilence: boolean;
  preserveOriginalTerminal: boolean;
  canRetry: boolean;
}): "silent" | "preserve-failure" | "retry" | "unanswered" {
  if (params.acceptableSilence) {
    return params.preserveOriginalTerminal ? "preserve-failure" : "silent";
  }
  return params.canRetry ? "retry" : "unanswered";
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
    currentUserIdempotencyKey: persistedUserTurnKey(input.runParams.userTurnTranscriptRecorder),
  });
  return continuation?.disableTools ? continuation.instruction : null;
}
