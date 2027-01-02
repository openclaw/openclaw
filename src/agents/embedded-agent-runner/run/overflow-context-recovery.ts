import { isContextOverflow } from "@openclaw/ai/internal/runtime";
import { isProviderRefusalAssistantError } from "@openclaw/llm-core/diagnostics";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type {
  ContextEngineRuntimeContext,
  ContextEngineRuntimeSettings,
} from "../../../context-engine/types.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import {
  hasRuntimeContextMarker,
  type AssistantHistoryMessage,
  type Model,
} from "../../../llm/types.js";
import { recordLiveServingContextLimit } from "../../../plugins/provider-catalog-expiry.js";
import { isSharedChat } from "../../../sessions/session-chat-type-shared.js";
import {
  CONTEXT_OVERFLOW_ERROR_MESSAGE,
  formatContextOverflowLimitGuidance,
} from "../../../shared/assistant-error-format.js";
import { resolveEffectiveCompactionReserveTokens } from "../../agent-compaction-constants.js";
import { declineEngineCompaction } from "../../context-pressure.js";
import {
  extractObservedOverflowTokenCount,
  extractObservedOverflowContextWindow,
  isCompactionFailureError,
} from "../../embedded-agent-helpers/context-overflow-observation.js";
import {
  getFailoverHttpStatus,
  resolveFailoverClassificationFromError,
} from "../../failover-error.js";
import { renderSpecificProviderAccessFailureCopy } from "../../failover/assistant-request-failure-copy.js";
import { isRequestBodyTooLarge } from "../../failover/context-overflow-tables.js";
import { isLikelyContextOverflowError } from "../../failover/context-overflow.js";
import { readProviderRequestSizeCeiling } from "../../failover/message-patterns.js";
import { classifySpecificProviderAccessFailure } from "../../failover/provider-access-failure.js";
import type { FailoverClassification } from "../../failover/signal.js";
import { MODELS_SIGN_IN_HINT, renderAuthProfileFailoverCopy } from "../../failover/user-copy.js";
import {
  readModelServingContextWindow,
  readRecordedModelServingContextLimit,
} from "../../model-serving-context.js";
import { compactionEstimateLimit } from "../../sessions/context-token-pressure.js";
import { sessionManagerReadToolResultProjectionEntries } from "../../sessions/session-manager-view-types.js";
import {
  ACCOUNT_FAILURES,
  classifyCompactionReason,
  isBenignCompactionSkipResult,
} from "../compact-reasons.js";
import { runContextEngineMaintenance } from "../context-engine-maintenance.js";
import { log } from "../logger.js";
import {
  getProviderPromptState,
  markLastProviderPromptContextRejected,
} from "../provider-prompt-state.js";
import {
  persistToolResultProjections,
  retainEmbeddedSessionPromptState,
} from "../session-prompt-state.js";
import {
  projectToolResultMessages,
  restoreCacheTtlToolResultProjections,
} from "../tool-result-truncation.js";
import { isCurrentAttemptReplaySafe } from "./attempt-terminal-evidence.js";
import {
  compactEmbeddedRunForRecovery,
  type EmbeddedRunCompactionRecoveryInput,
} from "./compaction-runtime.js";
import { createRunRecoveryDiagId } from "./helpers.js";
import type { CompactedTurnRetry } from "./internal-params.js";

function renderRecoverySideEffectCaution(
  attempt: EmbeddedRunCompactionRecoveryInput["attempt"],
): string {
  const replayMetadata = attempt.currentAttemptReplayMetadata ?? attempt.replayMetadata;
  return replayMetadata.hadPotentialSideEffects
    ? " Completed tool actions were not replayed; verify their effects before retrying."
    : "";
}

type EmbeddedRunOverflowRecoveryOutcome =
  | { action: "none" }
  | { action: "retry" }
  | {
      action: "surface";
      kind: "compaction_failure" | "context_overflow";
      errorText: string;
      userText: string;
      loginFailure?: { reason: "auth" | "auth_permanent"; rawError?: string; code?: string };
    };

type EmbeddedRunOverflowRecoveryInput = EmbeddedRunCompactionRecoveryInput & {
  requestModel?: Pick<Model, "id" | "provider" | "api" | "baseUrl" | "input">;
  aborted: boolean;
  signalOwnedInterruption: boolean;
  promptError: unknown;
  assistantErrorText?: string;
  assistantOverflowCandidate?: {
    message: AssistantHistoryMessage;
    classification: FailoverClassification | null;
  };
  attemptCompactionCount: number;
  prepareCurrentTranscriptRetry: () => void;
  markOwnedTranscriptRetry: (retry?: CompactedTurnRetry) => void;
};

const REJECTED_HISTORY_NOTICE =
  "⚠️ The model provider rejected an earlier message in this conversation, so the whole conversation so far was summarized, including the recent turns, to continue. Resend any details the reply still needs.";

async function recoverRejectedEarlierHistory(
  input: EmbeddedRunOverflowRecoveryInput,
): Promise<{ action: "none" } | { action: "retry" }> {
  const rejection = input.assistantOverflowCandidate?.message;
  const position = rejection?.stopReason === "error" ? rejection.rejectedEarlierItem : undefined;
  if (
    !position ||
    input.promptError ||
    input.aborted ||
    input.signalOwnedInterruption ||
    !isCurrentAttemptReplaySafe(input.attempt) ||
    input.state.rejectedHistoryCompactionAttempted ||
    !input.genericCompactionRecoveryAllowed ||
    input.contextTokenBudget === undefined
  ) {
    return { action: "none" };
  }
  input.assertRecoveryActive();
  input.state.rejectedHistoryCompactionAttempted = true;
  const { provider, model } = input.modelSelection;
  log.warn(
    `[rejected-history-recovery] ${provider}/${model} rejected earlier item ${position}; compacting once and retrying ` +
      `error=${truncateUtf16Safe(rejection?.errorMessage ?? "", 300)}`,
  );
  const compaction = await compactEmbeddedRunForRecovery(input, {
    tokenBudget: input.contextTokenBudget,
    diagId: createRunRecoveryDiagId(),
    minimumTail: true,
  });
  const { result, previousSessionId } = compaction;
  input.assertRecoveryActive();
  await maintainAfterRecoveryCompaction(input, compaction);
  await input.runOwnsCompactionAfterHook("rejected history recovery", result, previousSessionId);
  input.assertRecoveryActive();
  if (!result.ok || !result.compacted) {
    log.warn(
      `[rejected-history-recovery] compaction did not run for ${provider}/${model}: ${formatErrorMessage(result.reason ?? "nothing to compact")}`,
    );
    return { action: "none" };
  }
  input.onCompactionHookMessages({ phase: "after", messages: [REJECTED_HISTORY_NOTICE] });
  input.markOwnedTranscriptRetry();
  await input.prepareCompactedTranscriptRetry(input.assertRecoveryActive);
  input.assertRecoveryActive();
  return { action: "retry" };
}

async function maintainAfterRecoveryCompaction(
  input: EmbeddedRunCompactionRecoveryInput,
  compaction: {
    result: { ok: boolean; compacted: boolean };
    runtimeContext: ContextEngineRuntimeContext;
    runtimeSettings: ContextEngineRuntimeSettings;
  },
): Promise<void> {
  if (!compaction.result.ok || !compaction.result.compacted || !input.contextEngine.maintain) {
    return;
  }
  const adoptedSession = input.getActiveSession();
  await runContextEngineMaintenance({
    ...(await input.prepareRecoverySession()),
    contextEngine: input.contextEngine,
    sessionId: adoptedSession.id,
    sessionKey: input.runParams.sessionKey,
    sessionTarget: adoptedSession.target,
    sessionFile: adoptedSession.file,
    reason: "compaction",
    runtimeContext: compaction.runtimeContext,
    runtimeSettings: compaction.runtimeSettings,
    config: input.runParams.config,
    agentId: input.sessionAgentId,
    contextEngineAgentId: input.contextEngineAgentId,
    abortSignal: input.runParams.abortSignal,
  });
  input.assertRecoveryActive();
}

export async function compactForEngineRequest(
  input: EmbeddedRunCompactionRecoveryInput,
): Promise<boolean> {
  const { provider, model } = input.modelSelection;
  if (!input.genericCompactionRecoveryAllowed || input.contextTokenBudget === undefined) {
    declineEngineCompaction(input.runParams.runId);
    log.warn(`[context-engine] requested compaction is not available for ${provider}/${model}`);
    return false;
  }
  input.assertRecoveryActive();
  const compaction = await compactEmbeddedRunForRecovery(input, {
    tokenBudget: input.contextTokenBudget,
    diagId: createRunRecoveryDiagId(),
    trigger: "budget",
  });
  input.assertRecoveryActive();
  await maintainAfterRecoveryCompaction(input, compaction);
  const { result, previousSessionId } = compaction;
  await input.runOwnsCompactionAfterHook("engine-requested compaction", result, previousSessionId);
  input.assertRecoveryActive();
  if (result.compacted) {
    input.runParams.onAutoCompactionSucceeded?.(input.state.autoCompactionCount);
    return true;
  }
  if (input.attempt.boundarySummaryFailure) {
    log.warn(`Summary fallback for ${provider}/${model} wrote no checkpoint`);
    return false;
  }
  declineEngineCompaction(input.runParams.runId);
  log.warn(
    `[context-engine] requested compaction compacted nothing for ${provider}/${model}; ` +
      `ignoring further requests this run: ${formatErrorMessage(result.reason ?? "nothing to compact")}`,
  );
  return false;
}

export async function recoverEmbeddedRunOverflow(
  input: EmbeddedRunOverflowRecoveryInput,
): Promise<EmbeddedRunOverflowRecoveryOutcome> {
  if ((await recoverRejectedEarlierHistory(input)).action === "retry") {
    return { action: "retry" };
  }
  const requestTooLarge = await recoverRequestTooLarge(input);
  if (typeof requestTooLarge === "boolean") {
    return requestTooLarge ? await retryFromTranscript(input) : { action: "none" };
  }
  const errorText = requestTooLarge ?? readProviderOverflowError(input);
  if (
    errorText === undefined ||
    !input.genericCompactionRecoveryAllowed ||
    input.contextTokenBudget === undefined
  ) {
    return { action: "none" };
  }
  input.assertRecoveryActive();
  const { provider, model } = input.modelSelection;
  const reportedWindow = extractObservedOverflowContextWindow(errorText);
  const statedContextWindow =
    reportedWindow ??
    (input.requestModel && readRecordedModelServingContextLimit(input.requestModel)
      ? readModelServingContextWindow(input.requestModel)
      : undefined);
  const contextTokenBudget = Math.min(input.contextTokenBudget, statedContextWindow ?? Infinity);
  if (statedContextWindow !== undefined && statedContextWindow < input.contextTokenBudget) {
    const requestModel = input.requestModel;
    if (reportedWindow !== undefined && requestModel?.baseUrl) {
      recordLiveServingContextLimit(
        {
          id: requestModel.id,
          api: requestModel.api,
          baseUrl: requestModel.baseUrl,
          tokens: reportedWindow,
        },
        requestModel.provider,
      );
    }
    const budget = input.state.compactionRequestBudget;
    if (budget && budget.contextWindow > contextTokenBudget) {
      input.state.compactionRequestBudget = {
        ...budget,
        contextWindow: contextTokenBudget,
        reserveTokens: resolveEffectiveCompactionReserveTokens({
          contextTokenBudget,
          reserveTokens: budget.reserveTokens,
        }),
      };
    }
  }
  const limitGuidance =
    statedContextWindow === undefined
      ? ""
      : formatContextOverflowLimitGuidance(
          input.requestModel?.provider ?? provider,
          statedContextWindow,
        );
  const caution = renderRecoverySideEffectCaution(input.attempt);
  const surface = (
    kind: "compaction_failure" | "context_overflow",
    userText: string,
    failureText = errorText,
    guidance = limitGuidance,
    loginFailure?: { reason: "auth" | "auth_permanent"; rawError?: string; code?: string },
  ): EmbeddedRunOverflowRecoveryOutcome => {
    log.warn(
      `[context-overflow-recovery] unrecoverable provider overflow for ${provider}/${model}; ` +
        `livenessState=blocked kind=${kind} error=${truncateUtf16Safe(failureText, 200)}`,
    );
    return {
      action: "surface",
      kind,
      errorText: failureText,
      userText: userText + (guidance ? ` ${guidance}` : "") + caution,
      loginFailure,
    };
  };
  const providerPromptRejection = markLastProviderPromptContextRejected(
    getProviderPromptState(input.runParams.runId),
  );
  const diagId = createRunRecoveryDiagId();
  const observedOverflowTokens = extractObservedOverflowTokenCount(errorText);
  log.warn(
    `[context-overflow-diag] sessionKey=${input.runParams.sessionKey ?? input.runParams.sessionId} ` +
      `provider=${provider}/${model} messages=${input.attempt.messagesSnapshot.length} ` +
      `sessionFile=${input.getActiveSession().file} diagId=${diagId} ` +
      `alreadyRecovered=${input.state.overflowRecoveryAttempted} ` +
      `observedTokens=${observedOverflowTokens ?? "unknown"} ` +
      `statedContextWindow=${statedContextWindow ?? "unknown"} ` +
      `providerPayloadBytes=${providerPromptRejection?.byteWeight ?? "unknown"} ` +
      `error=${truncateUtf16Safe(errorText, 200)}`,
  );

  const hardLimit = compactionEstimateLimit(contextTokenBudget);
  if ((input.state.compactionRequestBudget?.fixedTokens ?? 0) >= hardLimit) {
    return surface(
      "context_overflow",
      "Context overflow: the system prompt, injected context, or tool definitions exceed the model's context window before chat history. " +
        "Reduce plugin-provided system context or other fixed instructions (inspect /context detail), or use a larger-context model. Resetting the session will not shrink this context.",
    );
  }
  const requiresTranscriptContinuation = !isCurrentAttemptReplaySafe(input.attempt);
  if (
    !requiresTranscriptContinuation &&
    (input.state.compactionRequestBudget?.pendingTokens ?? 0) >= hardLimit
  ) {
    return surface(
      "context_overflow",
      "This message exceeds the model's context window on its own. Send a smaller message or use a larger-context model.",
    );
  }
  const isCompactionFailure = isCompactionFailureError(errorText);
  const ceiling = readProviderRequestSizeCeiling(errorText);
  if (ceiling) {
    const messages = input.attempt.messagesSnapshot;
    const currentUserIndex = messages.findLastIndex(
      (message) =>
        message.role === "user" &&
        !message.synthetic &&
        !message.operatorMessage &&
        !hasRuntimeContextMarker(message),
    );
    const hasChatHistory = messages.some(
      (message, index) =>
        message.role === "compactionSummary" ||
        message.role === "branchSummary" ||
        (index < currentUserIndex &&
          message.role === "assistant" &&
          message.stopReason !== "error" &&
          message.stopReason !== "aborted"),
    );
    return surface(
      isCompactionFailure ? "compaction_failure" : "context_overflow",
      `This request needs ${ceiling.requested.toLocaleString("en-US")} tokens. Your limit is ${ceiling.limit.toLocaleString("en-US")}. ` +
        (hasChatHistory
          ? "Try /reset (or /new) to start a fresh session."
          : "Try another model or provider."),
    );
  }
  const overflowText = limitGuidance
    ? "Context overflow: prompt too large for the model."
    : CONTEXT_OVERFLOW_ERROR_MESSAGE;
  if (isCompactionFailure || input.state.overflowRecoveryAttempted) {
    return surface(isCompactionFailure ? "compaction_failure" : "context_overflow", overflowText);
  }
  input.state.overflowRecoveryAttempted = true;
  const retry = () =>
    retryFromTranscript(input, { contextTokenBudget, toolMetas: input.attempt.toolMetas });
  if (input.attemptCompactionCount > 0) {
    log.warn(
      `context overflow persisted after in-attempt compaction for ${provider}/${model}; retrying once without another compaction`,
    );
    return await retry();
  }
  log.warn(`context overflow detected; compacting once for ${provider}/${model}`);
  const compaction = await compactEmbeddedRunForRecovery(input, {
    tokenBudget: contextTokenBudget,
    diagId,
    currentTokenCount: observedOverflowTokens ?? contextTokenBudget + 1,
  });
  const { result, previousSessionId } = compaction;
  input.assertRecoveryActive();
  const parkedWorkBlocksContinuation =
    result.ok &&
    result.compacted &&
    previousSessionId !== undefined &&
    requiresTranscriptContinuation &&
    input.attempt.toolMetas.some((entry) => entry.codeModeSuspended === true);
  await maintainAfterRecoveryCompaction(input, compaction);
  await input.runOwnsCompactionAfterHook("overflow recovery", result, previousSessionId);
  input.assertRecoveryActive();
  if (result.compacted) {
    input.runParams.onAutoCompactionSucceeded?.(input.state.autoCompactionCount);
    input.assertRecoveryActive();
    if (parkedWorkBlocksContinuation) {
      log.warn(
        `[context-overflow-recovery] compaction rotated ${previousSessionId} -> ${input.getActiveSession().id} ` +
          `while nested tool work was parked; not continuing mid-turn for ${provider}/${model}`,
      );
      return surface("context_overflow", overflowText);
    }
    log.info(`auto-compaction succeeded for ${provider}/${model}; retrying prompt`);
    return await retry();
  }
  const failedReason = formatErrorMessage(result.reason ?? "nothing to compact");
  log.warn(`auto-compaction failed for ${provider}/${model}: ${failedReason}`);
  if (isBenignCompactionSkipResult(result)) {
    return surface("context_overflow", overflowText);
  }
  const reasonClass = classifyCompactionReason(failedReason);
  const accountReason = result.failure?.reason;
  const loginFailure =
    accountReason === "auth" || accountReason === "auth_permanent"
      ? { reason: accountReason, rawError: result.failure?.rawError, code: result.failure?.code }
      : undefined;
  const access =
    loginFailure &&
    classifySpecificProviderAccessFailure({
      message: loginFailure.rawError,
      code: loginFailure.code,
      status: result.failure?.status,
    });
  const shared = isSharedChat(input.runParams.chatType, input.runParams.sessionKey);
  const accessText =
    access === "api_key_rejected"
      ? undefined
      : renderSpecificProviderAccessFailureCopy(
          access,
          shared ? undefined : result.failure?.provider,
        );
  const signInText =
    loginFailure &&
    (accessText ??
      (result.failure?.provider
        ? renderAuthProfileFailoverCopy({
            reason: loginFailure.reason,
            provider: result.failure.provider,
            allInCooldown: false,
            recoveryHint: MODELS_SIGN_IN_HINT,
          })
        : `Couldn't sign in to summarize this conversation. ${MODELS_SIGN_IN_HINT}`));
  const accountFailure = ACCOUNT_FAILURES.has(accountReason ?? "");
  const reportReason = reasonClass === "unshrinkable_request" || accountFailure;
  if (reportReason || input.contextEngine.info.ownsCompaction) {
    return surface(
      "compaction_failure",
      reportReason
        ? (signInText ?? failedReason)
        : reasonClass === "timeout"
          ? "Auto-compaction timed out after the provider rejected the prompt. Send the message again to retry, or use /reset (or /new) to start a fresh session."
          : "Auto-compaction failed after the provider rejected the prompt, so this conversation no longer fits. Use /reset (or /new) to start a fresh session, or use a larger-context model.",
      `Auto-compaction failed after the provider rejected the prompt: ${signInText ?? failedReason}`,
      accountFailure ? "" : limitGuidance,
      loginFailure,
    );
  }
  log.warn(`retrying once with earlier history shortened for ${provider}/${model}`);
  input.state.rejectedPrompt = {
    tokens: Math.max(observedOverflowTokens ?? contextTokenBudget * 2, contextTokenBudget + 1),
    contextWindow: contextTokenBudget,
  };
  return await retry();
}

async function retryFromTranscript(
  input: EmbeddedRunOverflowRecoveryInput,
  retry?: CompactedTurnRetry,
): Promise<EmbeddedRunOverflowRecoveryOutcome> {
  if (!isCurrentAttemptReplaySafe(input.attempt)) {
    input.prepareCurrentTranscriptRetry();
  } else {
    await input.prepareCompactedTranscriptRetry(input.assertRecoveryActive);
    input.assertRecoveryActive();
  }
  input.markOwnedTranscriptRetry(retry);
  return { action: "retry" };
}

async function recoverRequestTooLarge(
  input: EmbeddedRunOverflowRecoveryInput,
): Promise<boolean | string | undefined> {
  const errorText = input.promptError
    ? formatErrorMessage(input.promptError)
    : (input.assistantOverflowCandidate?.message.errorMessage ?? input.assistantErrorText);
  if (
    input.aborted ||
    input.signalOwnedInterruption ||
    !errorText ||
    !isRequestBodyTooLarge(
      errorText,
      input.promptError ? getFailoverHttpStatus(input.promptError) : undefined,
    ) ||
    readProviderOverflowError(input) !== undefined ||
    (input.promptError
      ? resolveFailoverClassificationFromError(input.promptError, input.modelSelection.provider)
      : input.assistantOverflowCandidate?.classification)
  ) {
    return undefined;
  }
  if (input.state.requestTooLargeRecoveryAttempted) {
    return false;
  }
  if (!input.requestModel?.input.includes("image")) {
    return errorText;
  }
  input.assertRecoveryActive();
  const { sessionManager } = await input.prepareRecoverySession();
  if (!sessionManager) {
    return errorText;
  }
  const messages = sessionManager
    .getBranch()
    .flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
  const turnStart = messages.findLastIndex(
    (message) =>
      message.role === "user" || (message.role === "assistant" && message.stopReason !== "error"),
  );
  using lease = retainEmbeddedSessionPromptState(input.getActiveSession().id);
  const projection = lease.state.toolResults;
  restoreCacheTtlToolResultProjections(
    projection,
    sessionManager[sessionManagerReadToolResultProjectionEntries](),
  );
  const effective = projectToolResultMessages({ messages, projectionState: projection });
  const batch = effective.messages.flatMap((message, index) => {
    const key = effective.keys[index];
    if (index <= turnStart || !key || message.role !== "toolResult") {
      return [];
    }
    const images = message.content.filter((block) => block.type === "image").length;
    return images > 0 ? [{ key, message, images }] : [];
  });
  const images = batch.reduce((sum, item) => sum + item.images, 0);
  if (turnStart < 0 || images === 0) {
    return errorText;
  }
  input.state.requestTooLargeRecoveryAttempted = true;
  for (const { key, message, images: count } of batch) {
    const note =
      `[${count} image${count === 1 ? "" : "s"} not sent: the provider rejected the request as too large ` +
      `(HTTP 413). View fewer images per call or smaller crops.]`;
    projection.replacements.set(key, {
      cacheTtl: "hard",
      content: [
        ...message.content.filter((block) => block.type === "text"),
        { type: "text", text: note },
      ],
    });
    projection.frozen.add(key);
  }
  await persistToolResultProjections(projection, (customType, data) =>
    sessionManager.appendCustomEntryAsync(customType, data),
  );
  input.assertRecoveryActive();
  const { provider, model } = input.modelSelection;
  log.warn(
    `[request-too-large] ${provider}/${model} rejected the request body (HTTP 413); omitted ${images} tool-result image(s)`,
  );
  return true;
}

function readProviderOverflowError(input: EmbeddedRunOverflowRecoveryInput): string | undefined {
  if (input.aborted || input.signalOwnedInterruption) {
    return undefined;
  }
  if (input.promptError) {
    const text = formatErrorMessage(input.promptError);
    return isLikelyContextOverflowError(text, getFailoverHttpStatus(input.promptError))
      ? text
      : undefined;
  }
  const assistant = input.assistantOverflowCandidate?.message;
  const classification = input.assistantOverflowCandidate?.classification;
  if (isProviderRefusalAssistantError(assistant)) {
    return undefined;
  }
  if (assistant?.stopReason === "error" && classification?.kind === "reason") {
    return undefined;
  }
  if (
    assistant &&
    (classification?.kind === "context_overflow" ||
      (input.contextTokenBudget !== undefined &&
        isContextOverflow(assistant, input.contextTokenBudget)))
  ) {
    return assistant.errorMessage?.trim() || "Context window exceeded";
  }
  if (assistant?.stopReason === "length") {
    return undefined;
  }
  return input.assistantErrorText && isLikelyContextOverflowError(input.assistantErrorText)
    ? input.assistantErrorText
    : undefined;
}
