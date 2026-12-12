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
import { isLikelyContextOverflowError } from "../../failover/context-overflow.js";
import { readProviderRequestSizeCeiling } from "../../failover/message-patterns.js";
import type { FailoverClassification } from "../../failover/signal.js";
import {
  readModelServingContextWindow,
  readRecordedModelServingContextLimit,
} from "../../model-serving-context.js";
import { compactionEstimateLimit } from "../../sessions/context-token-pressure.js";
import { runPostCompactionSideEffects } from "../compaction-hooks.js";
import { classifyCompactionReason, isBenignCompactionSkipResult } from "../compact-reasons.js";
import { runContextEngineMaintenance } from "../context-engine-maintenance.js";
import { log } from "../logger.js";
import {
  getProviderPromptState,
  markLastProviderPromptContextRejected,
} from "../provider-prompt-state.js";
import { isCurrentAttemptReplaySafe } from "./attempt-terminal-evidence.js";
import {
  compactEmbeddedRunForRecovery,
  type EmbeddedRunCompactionRecoveryInput,
} from "./compaction-runtime.js";
import { createRunRecoveryDiagId } from "./helpers.js";

function renderRecoverySideEffectCaution(
  attempt: EmbeddedRunCompactionRecoveryInput["attempt"],
): string {
  const replayMetadata = attempt.currentAttemptReplayMetadata ?? attempt.replayMetadata;
  return replayMetadata.hadPotentialSideEffects
    ? " Completed tool actions were not replayed; verify their effects before retrying."
    : "";
}

/**
 * Publishes the post-compaction effects the delegated runtime would have produced for
 * recovery compactions. The runtime suppresses its own refresh once the recorder marks this
 * host as the lifecycle owner, so the host must still publish the transcript update and
 * memory sync here.
 *
 * A committed compaction keeps its side effects even when the engine reports failure
 * afterwards: the transcript was already rewritten, so skipping the refresh would leave
 * observers and memory indexing on the pre-compaction state.
 */
async function runOwnedRecoverySideEffects(
  input: EmbeddedRunCompactionRecoveryInput,
  result: { ok: boolean; compacted: boolean },
): Promise<void> {
  if (
    !result.compacted ||
    input.contextEngine.info.ownsCompaction !== true ||
    input.runParams.sessionPersistence === "detached"
  ) {
    return;
  }
  const activeSession = input.getActiveSession();
  await runPostCompactionSideEffects({
    config: input.runParams.config,
    sessionKey: input.runParams.sessionKey,
    sessionId: activeSession.id,
    agentId: input.sessionAgentId,
    memoryAudience: input.runInput?.hookContext.memoryAudience,
    sandboxed: input.runInput?.hookContext.sandboxed,
    sessionFile: activeSession.file,
    assertActive: input.assertRecoveryActive,
  });
  input.assertRecoveryActive();
}

type EmbeddedRunOverflowRecoveryOutcome =
  | { action: "none" }
  | { action: "retry" }
  | {
      action: "surface";
      kind: "compaction_failure" | "context_overflow";
      errorText: string;
      userText: string;
    };

type EmbeddedRunOverflowRecoveryInput = EmbeddedRunCompactionRecoveryInput & {
  /** The rejected request's actual transport route, not a separately selected summarizer. */
  requestModel?: Pick<Model, "id" | "provider" | "api" | "baseUrl">;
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
  markOwnedTranscriptRetry: () => void;
};

const REJECTED_HISTORY_NOTICE =
  "⚠️ The model provider rejected an earlier message in this conversation, so the whole conversation so far was summarized, including the recent turns, to continue. Resend any details the reply still needs.";

/**
 * The provider rejected an item carried from earlier history (a transport-owned fact), so
 * resending the same history fails on every turn. Compact once down to the minimum tail, which
 * moves the rejected row into the summary, and retry; a second rejection, or a session that
 * compaction cannot shrink, stays terminal.
 */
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
    // The rejected row is usually the previous turn, inside the normal kept tail.
    minimumTail: true,
  });
  const { result, previousSessionId } = compaction;
  input.assertRecoveryActive();
  await maintainAfterRecoveryCompaction(input, compaction);
  await input.runOwnsCompactionAfterHook("rejected history recovery", result, previousSessionId);
  input.assertRecoveryActive();
  await runOwnedRecoverySideEffects(input, result);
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

/** An engine with `maintain()` sees the compacted session before the run continues. */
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

/**
 * The context engine asked for a compaction and the request boundary stopped at a settled
 * tool batch. Run the engine's `compact()` once; a compaction that compacts nothing declines
 * later requests for the rest of the run. The caller continues the turn either way.
 */
export async function compactForEngineRequest(
  input: EmbeddedRunCompactionRecoveryInput,
): Promise<void> {
  const { provider, model } = input.modelSelection;
  if (!input.genericCompactionRecoveryAllowed || input.contextTokenBudget === undefined) {
    declineEngineCompaction(input.runParams.runId);
    log.warn(`[context-engine] requested compaction is not available for ${provider}/${model}`);
    return;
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
  await runOwnedRecoverySideEffects(input, result);
  if (result.compacted) {
    input.runParams.onAutoCompactionSucceeded?.(input.state.autoCompactionCount);
    return;
  }
  declineEngineCompaction(input.runParams.runId);
  log.warn(
    `[context-engine] requested compaction compacted nothing for ${provider}/${model}; ` +
      `ignoring further requests this run: ${formatErrorMessage(result.reason ?? "nothing to compact")}`,
  );
}

/**
 * The provider rejected the request as too large. Compact once through the session's
 * compaction owner and retry once; anything else surfaces a clear error. A rejected item
 * from earlier history gets its own single compaction first.
 */
export async function recoverEmbeddedRunOverflow(
  input: EmbeddedRunOverflowRecoveryInput,
): Promise<EmbeddedRunOverflowRecoveryOutcome> {
  if ((await recoverRejectedEarlierHistory(input)).action === "retry") {
    return { action: "retry" };
  }
  const errorText = readProviderOverflowError(input);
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
    // Foreground facts still describe this request, but its old window and reserve do not.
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
  ): EmbeddedRunOverflowRecoveryOutcome => {
    log.warn(
      `[context-overflow-recovery] unrecoverable provider overflow for ${provider}/${model}; ` +
        `livenessState=blocked kind=${kind} error=${truncateUtf16Safe(failureText, 200)}`,
    );
    return {
      action: "surface",
      kind,
      errorText: failureText,
      userText: userText + (limitGuidance ? ` ${limitGuidance}` : "") + caution,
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
  // Compaction cannot shrink pending input; rewriting history cannot make this retry fit.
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
  // Compaction budgets against the model's window, so it cannot fit the provider's own
  // request ceiling; retrying would re-send a payload already rejected.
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
  // One compaction and one retry; a second rejection is the user's clear error.
  if (isCompactionFailure || input.state.overflowRecoveryAttempted) {
    return surface(isCompactionFailure ? "compaction_failure" : "context_overflow", overflowText);
  }
  input.state.overflowRecoveryAttempted = true;
  const retry = async (): Promise<EmbeddedRunOverflowRecoveryOutcome> => {
    input.markOwnedTranscriptRetry();
    if (requiresTranscriptContinuation) {
      input.prepareCurrentTranscriptRetry();
    } else {
      await input.prepareCompactedTranscriptRetry(input.assertRecoveryActive);
      input.assertRecoveryActive();
    }
    return { action: "retry" };
  };
  // A compaction already ran in this attempt; the retry is the recovery.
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
  // A parked Code Mode run is bound to its session and cannot follow a rotated successor.
  const parkedWorkBlocksContinuation =
    result.ok &&
    result.compacted &&
    previousSessionId !== undefined &&
    requiresTranscriptContinuation &&
    input.attempt.toolMetas.some((entry) => entry.codeModeSuspended === true);
  await maintainAfterRecoveryCompaction(input, compaction);
  await input.runOwnsCompactionAfterHook("overflow recovery", result, previousSessionId);
  input.assertRecoveryActive();
  await runOwnedRecoverySideEffects(input, result);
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
  // A benign skip leaves the provider overflow as the accurate cause.
  if (isBenignCompactionSkipResult(result)) {
    return surface("context_overflow", overflowText);
  }
  const reasonClass = classifyCompactionReason(failedReason);
  return surface(
    "compaction_failure",
    reasonClass === "unshrinkable_request"
      ? failedReason
      : reasonClass === "timeout"
        ? "Auto-compaction timed out after the provider rejected the prompt. Send the message again to retry, or use /reset (or /new) to start a fresh session."
        : "Auto-compaction failed after the provider rejected the prompt, so this conversation no longer fits. Use /reset (or /new) to start a fresh session, or use a larger-context model.",
    `Auto-compaction failed after the provider rejected the prompt: ${failedReason}`,
  );
}

/**
 * A provider's overflow rejection triggers recovery, as does the host refusing a context
 * engine's assembled view over the window. Other local pressure never does.
 */
function readProviderOverflowError(input: EmbeddedRunOverflowRecoveryInput): string | undefined {
  if (input.aborted || input.signalOwnedInterruption) {
    return undefined;
  }
  if (input.promptError) {
    const text = formatErrorMessage(input.promptError);
    // A non-overflow prompt failure must not inherit a stale assistant error.
    return isLikelyContextOverflowError(text) ? text : undefined;
  }
  const assistant = input.assistantOverflowCandidate?.message;
  const classification = input.assistantOverflowCandidate?.classification;
  // Preserve the structured terminal outcome before the text-only fallback below.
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
