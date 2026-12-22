import { isContextOverflow } from "@openclaw/ai/internal/runtime";
import { isProviderRefusalAssistantError } from "@openclaw/llm-core/diagnostics";
import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { formatErrorMessage } from "../../../infra/errors.js";
import type { AssistantMessage, Model } from "../../../llm/types.js";
import { CONTEXT_OVERFLOW_ERROR_MESSAGE } from "../../../shared/assistant-error-format.js";
import { MAX_OVERFLOW_COMPACTION_ATTEMPTS } from "../../agent-compaction-constants.js";
import { projectAgentRunAttemptTerminal } from "../../agent-run-terminal-outcome.js";
import { declineBoundaryMaintenance } from "../../context-pressure.js";
import {
  extractObservedOverflowTokenCount,
  isCompactionFailureError,
} from "../../embedded-agent-helpers/context-overflow-observation.js";
import {
  getFailoverHttpStatus,
  resolveFailoverClassificationFromError,
} from "../../failover-error.js";
import { isRequestBodyTooLarge } from "../../failover/context-overflow-tables.js";
import { isLikelyContextOverflowError } from "../../failover/context-overflow.js";
import { isProviderRequestSizeCeilingError } from "../../failover/message-patterns.js";
import { resolveRetryAfterMs } from "../../failover/retry-evidence.js";
import type { FailoverClassification, FailoverReason } from "../../failover/signal.js";
import { sessionManagerReadToolResultProjectionEntries } from "../../sessions/session-manager-view-types.js";
import { withSessionManagerWrite } from "../../sessions/session-manager-write-admission.js";
import { classifyCompactionReason, isBenignCompactionSkipResult } from "../compact-reasons.js";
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
  resolveLiveToolResultMaxChars,
  restoreCacheTtlToolResultProjections,
  sessionLikelyHasOversizedToolResults,
  truncateOversizedToolResultsInSessionManager,
} from "../tool-result-truncation.js";
import { isCurrentAttemptReplaySafe } from "./attempt-terminal-evidence.js";
import {
  compactEmbeddedRunForRecovery,
  type EmbeddedRunCompactionRecoveryInput,
} from "./compaction-runtime.js";
import { createRunRecoveryDiagId } from "./helpers.js";
import {
  isNoRealConversationCompactionNoop,
  resetNoRealConversationTokenSnapshot,
} from "./session-bootstrap.js";

const TRANSIENT_COMPACTION_FAILURE_REASONS = [
  "rate_limit",
  "overloaded",
  "server_error",
  "timeout",
] as const satisfies readonly FailoverReason[];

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
    };

type EmbeddedRunOverflowRecoveryInput = EmbeddedRunCompactionRecoveryInput & {
  requestModel?: Pick<Model, "id" | "provider" | "api" | "baseUrl" | "input">;
  aborted: boolean;
  signalOwnedInterruption: boolean;
  promptError: unknown;
  assistantErrorText?: string;
  assistantOverflowCandidate?: {
    message: AssistantMessage;
    classification: FailoverClassification | null;
  };
  attemptCompactionCount: number;
  prepareCurrentTranscriptRetry: () => void;
  markOwnedTranscriptRetry: () => void;
  /** Waits out a transient provider failure; false when the retry policy declines. */
  retryTransientCompactionFailure: (failure: {
    reason: FailoverReason;
    code?: string;
    message?: string;
    retryAfterMs?: number;
  }) => Promise<boolean>;
};

/** Soft pressure stopped this attempt at a safe boundary; it must never fail the turn. */
function isBoundaryMaintenance(input: EmbeddedRunOverflowRecoveryInput): boolean {
  return (
    input.attempt.preflightRecovery?.pressure === "maintenance" &&
    projectAgentRunAttemptTerminal(input.attempt.terminal).promptErrorSource === "precheck"
  );
}

export async function recoverEmbeddedRunOverflow(
  input: EmbeddedRunOverflowRecoveryInput,
): Promise<EmbeddedRunOverflowRecoveryOutcome> {
  const maintenance = isBoundaryMaintenance(input);
  const outcome = await recoverContextPressure(input, maintenance);
  if (!maintenance || outcome.action === "retry") {
    return outcome;
  }
  // Maintenance could not reduce context. The request still fits, so send it and
  // leave further reduction to the window guard for the rest of this run.
  declineBoundaryMaintenance(input.runParams.runId);
  log.warn(
    `[context-maintenance] declined for ${input.modelSelection.provider}/${input.modelSelection.model}; ` +
      `continuing the turn without maintenance reason=${outcome.action === "surface" ? truncateUtf16Safe(outcome.errorText, 200) : "recovery_unavailable"}`,
  );
  input.markOwnedTranscriptRetry();
  if (
    input.attempt.preflightRecovery?.source === "mid-turn" ||
    !isCurrentAttemptReplaySafe(input.attempt)
  ) {
    input.prepareCurrentTranscriptRetry();
  }
  return { action: "retry" };
}

async function recoverContextPressure(
  input: EmbeddedRunOverflowRecoveryInput,
  maintenance: boolean,
): Promise<EmbeddedRunOverflowRecoveryOutcome> {
  const assistant = input.assistantOverflowCandidate?.message;
  const classification = input.assistantOverflowCandidate?.classification;
  const bodyError = input.promptError
    ? formatErrorMessage(input.promptError)
    : (assistant?.errorMessage ?? input.assistantErrorText);
  const bodyStatus = input.promptError ? getFailoverHttpStatus(input.promptError) : undefined;
  const bodyTooLarge =
    !maintenance &&
    !input.aborted &&
    !input.signalOwnedInterruption &&
    bodyError &&
    isRequestBodyTooLarge(bodyError, bodyStatus) &&
    !isLikelyContextOverflowError(bodyError, bodyStatus) &&
    !(
      assistant &&
      !input.promptError &&
      input.contextTokenBudget !== undefined &&
      isContextOverflow(assistant, input.contextTokenBudget)
    ) &&
    (input.promptError
      ? !resolveFailoverClassificationFromError(input.promptError, input.modelSelection.provider)
      : !classification && !isProviderRefusalAssistantError(assistant));
  if (bodyTooLarge && input.state.requestTooLargeRecoveryAttempted) {
    return { action: "none" };
  }
  const contextOverflowError =
    !input.aborted && !input.signalOwnedInterruption
      ? (() => {
          if (input.promptError) {
            const errorText = formatErrorMessage(input.promptError);
            if (
              maintenance ||
              bodyTooLarge ||
              isLikelyContextOverflowError(errorText, bodyStatus)
            ) {
              return { text: errorText, source: "promptError" as const };
            }
            // A non-overflow prompt failure must not inherit a stale assistant
            // error from the previous transcript leaf.
            return null;
          }
          // Preserve the structured terminal outcome before the text-only fallback below.
          if (isProviderRefusalAssistantError(assistant)) {
            return null;
          }
          // This decision belongs to the selected response, not a text-only guess.
          if (assistant?.stopReason === "error" && classification?.kind === "reason") {
            return null;
          }
          if (
            assistant &&
            (classification?.kind === "context_overflow" ||
              (input.contextTokenBudget !== undefined &&
                isContextOverflow(assistant, input.contextTokenBudget)))
          ) {
            return {
              text: assistant.errorMessage?.trim() || "Context window exceeded",
              source: "assistantError" as const,
            };
          }
          if (bodyTooLarge && bodyError) {
            return { text: bodyError, source: "assistantError" as const };
          }
          if (assistant?.stopReason === "length") {
            return null;
          }
          if (input.assistantErrorText && isLikelyContextOverflowError(input.assistantErrorText)) {
            return { text: input.assistantErrorText, source: "assistantError" as const };
          }
          return null;
        })()
      : null;
  if (
    !contextOverflowError ||
    !input.genericCompactionRecoveryAllowed ||
    input.contextTokenBudget === undefined
  ) {
    return { action: "none" };
  }

  input.assertRecoveryActive();
  const contextTokenBudget = input.contextTokenBudget;
  const terminal = projectAgentRunAttemptTerminal(input.attempt.terminal);
  const isPreflightRecovery = terminal.promptErrorSource === "precheck";
  const compactionTrigger = isPreflightRecovery ? "budget" : "overflow";
  const recoveryReason = isPreflightRecovery ? "context budget recovery" : "overflow recovery";
  const pressureDescription = isPreflightRecovery
    ? "predicted context pressure"
    : "context overflow";
  const providerPromptRejection =
    contextOverflowError.source === "assistantError" || terminal.promptErrorSource === "prompt"
      ? markLastProviderPromptContextRejected(getProviderPromptState(input.runParams.runId))
      : undefined;

  const runParams = input.runParams;
  const overflowDiagId = createRunRecoveryDiagId();
  const errorText = contextOverflowError.text;
  const observedOverflowTokens = extractObservedOverflowTokenCount(errorText);
  const preflightRecovery = input.attempt.preflightRecovery;
  const requiresTranscriptContinuation =
    preflightRecovery?.source === "mid-turn" || !isCurrentAttemptReplaySafe(input.attempt);
  if (
    bodyTooLarge &&
    input.requestModel?.input.includes("image") &&
    (await omitRejectedImages(input))
  ) {
    input.markOwnedTranscriptRetry();
    if (requiresTranscriptContinuation) {
      input.prepareCurrentTranscriptRetry();
    } else {
      await input.prepareCompactedTranscriptRetry(input.assertRecoveryActive);
      input.assertRecoveryActive();
    }
    return { action: "retry" };
  }
  if ((input.state.compactionRequestBudget?.fixedTokens ?? 0) >= contextTokenBudget) {
    return {
      action: "surface",
      kind: "context_overflow",
      errorText,
      userText:
        "Context overflow: the system prompt, injected context, or tool definitions exceed the model's context window before chat history. " +
        "Reduce plugin-provided system context or other fixed instructions (inspect /context detail), or use a larger-context model. Resetting the session will not shrink this context." +
        renderRecoverySideEffectCaution(input.attempt),
    };
  }
  // Compaction cannot shrink pending input; rewriting history cannot make this retry fit.
  if (
    !requiresTranscriptContinuation &&
    (input.state.compactionRequestBudget?.pendingTokens ?? 0) >= contextTokenBudget
  ) {
    return {
      action: "surface",
      kind: "context_overflow",
      errorText,
      userText:
        "This message exceeds the model's context window on its own. Send a smaller message or use a larger-context model." +
        renderRecoverySideEffectCaution(input.attempt),
    };
  }
  const retryCurrentTranscript = (): EmbeddedRunOverflowRecoveryOutcome => {
    if (requiresTranscriptContinuation) {
      input.prepareCurrentTranscriptRetry();
    }
    return { action: "retry" };
  };
  const truncateToolResults = async () => {
    const { sessionManager, assertActive } = await input.prepareRecoverySession();
    if (!sessionManager) {
      return {
        truncated: false,
        truncatedCount: 0,
        reason: "detached recovery has no caller-owned transcript",
      };
    }
    return await withSessionManagerWrite(sessionManager, async () => {
      const target = sessionManager.getSessionTarget();
      assertActive();
      using promptState = retainEmbeddedSessionPromptState(input.getActiveSession().id);
      const projectionState = promptState.state.toolResults;
      restoreCacheTtlToolResultProjections(
        projectionState,
        sessionManager[sessionManagerReadToolResultProjectionEntries](),
      );
      const result = await truncateOversizedToolResultsInSessionManager({
        sessionManager,
        contextWindowTokens: contextTokenBudget,
        maxCharsOverride: resolveLiveToolResultMaxChars({
          contextWindowTokens: contextTokenBudget,
        }),
        protectTrailingToolResults:
          !isPreflightRecovery && preflightRecovery?.route === "compact_then_truncate",
        preserveSentToolResults: isPreflightRecovery,
        projectionState,
        ...target,
      });
      assertActive();
      return result;
    });
  };
  const promptBudget = isPreflightRecovery
    ? asPositiveFiniteNumber(preflightRecovery?.promptBudgetBeforeReserve)
    : undefined;
  const estimatedPromptTokens = isPreflightRecovery
    ? asPositiveFiniteNumber(preflightRecovery?.estimatedPromptTokens)
    : undefined;
  const preflightPromptBudget = promptBudget === undefined ? undefined : Math.floor(promptBudget);
  const preflightEstimatedPromptTokens =
    estimatedPromptTokens === undefined ? undefined : Math.ceil(estimatedPromptTokens);
  const overflowTokenCountForCompaction =
    observedOverflowTokens ??
    preflightEstimatedPromptTokens ??
    (input.contextTokenBudget > 0 ? input.contextTokenBudget + 1 : undefined);
  const activeSession = input.getActiveSession();
  log.warn(
    `[context-overflow-diag] sessionKey=${runParams.sessionKey ?? runParams.sessionId} ` +
      `provider=${input.modelSelection.provider}/${input.modelSelection.model} source=${contextOverflowError.source} ` +
      `trigger=${compactionTrigger} ` +
      `messages=${input.attempt.messagesSnapshot.length} sessionFile=${activeSession.file} ` +
      `diagId=${overflowDiagId} compactionAttempts=${input.state.overflowCompactionAttempts} ` +
      `observedTokens=${observedOverflowTokens ?? "unknown"} ` +
      `preflightEstimatedTokens=${preflightEstimatedPromptTokens ?? "unknown"} ` +
      `compactionTokens=${overflowTokenCountForCompaction ?? "unknown"} ` +
      `providerPayloadBytes=${providerPromptRejection?.byteWeight ?? "unknown"} ` +
      `error=${truncateUtf16Safe(errorText, 200)}`,
  );

  const isCompactionFailure = isCompactionFailureError(errorText);

  // Compaction here budgets against the model's context window, so it cannot make the request fit
  // under the provider's own ceiling, and every retry re-sends a payload already rejected. Stop
  // the run instead of compacting, adopting a successor transcript, or truncating and retrying:
  // declining would return this to the same-model rate-limit retry that reported the refusal.
  if (isProviderRequestSizeCeilingError(errorText)) {
    log.warn(
      `[context-overflow-recovery] provider request-size ceiling for ${input.modelSelection.provider}/${input.modelSelection.model}; ` +
        `livenessState=blocked suggestedAction=reset_or_new kind=${isCompactionFailure ? "compaction_failure" : "context_overflow"} ` +
        `compaction=skipped retry=skipped`,
    );
    return {
      action: "surface",
      kind: isCompactionFailure ? "compaction_failure" : "context_overflow",
      errorText,
      userText: CONTEXT_OVERFLOW_ERROR_MESSAGE + renderRecoverySideEffectCaution(input.attempt),
    };
  }

  // A parked code-mode run is bound to the session it started in and `wait`
  // rejects any other session, so a compaction that adopts a successor cannot
  // redeem parked nested work. The compaction itself stays committed (hooks and
  // maintenance still run); only the mid-turn continuation is withheld.
  let parkedWorkBlocksContinuation = false;
  let failedCompactionReason: string | undefined;
  let compactionSkippedBenignly = false;
  let providerUnavailable = false;
  if (
    !isCompactionFailure &&
    input.attemptCompactionCount > 0 &&
    input.state.overflowCompactionAttempts < MAX_OVERFLOW_COMPACTION_ATTEMPTS
  ) {
    input.markOwnedTranscriptRetry();
    input.state.overflowCompactionAttempts += 1;
    log.warn(
      `${pressureDescription} persisted after in-attempt compaction (attempt ${input.state.overflowCompactionAttempts}/${MAX_OVERFLOW_COMPACTION_ATTEMPTS}); retrying prompt without additional compaction for ${input.modelSelection.provider}/${input.modelSelection.model}`,
    );
    return retryCurrentTranscript();
  }

  if (
    !isCompactionFailure &&
    input.attemptCompactionCount === 0 &&
    input.state.overflowCompactionAttempts < MAX_OVERFLOW_COMPACTION_ATTEMPTS
  ) {
    input.state.overflowCompactionAttempts += 1;
    log.warn(
      `${pressureDescription} detected (attempt ${input.state.overflowCompactionAttempts}/${MAX_OVERFLOW_COMPACTION_ATTEMPTS}); attempting auto-compaction for ${input.modelSelection.provider}/${input.modelSelection.model}`,
    );
    const compaction = await compactEmbeddedRunForRecovery(input, {
      tokenBudget: preflightPromptBudget ?? input.contextTokenBudget,
      trigger: compactionTrigger,
      diagId: overflowDiagId,
      attempt: input.state.overflowCompactionAttempts,
      maxAttempts: MAX_OVERFLOW_COMPACTION_ATTEMPTS,
      currentTokenCount: overflowTokenCountForCompaction,
    });
    const { result: compactResult, previousSessionId } = compaction;
    input.assertRecoveryActive();
    if (compactResult.ok && compactResult.compacted) {
      const adoptedSession = input.getActiveSession();
      // A parked Code Mode run cannot follow a rotated session. The compaction
      // stays committed, but only a same-session mid-turn continuation is safe.
      parkedWorkBlocksContinuation =
        previousSessionId !== undefined &&
        requiresTranscriptContinuation &&
        input.attempt.toolMetas.some((entry) => entry.codeModeSuspended === true);
      if (parkedWorkBlocksContinuation) {
        log.warn(
          `[context-overflow-recovery] compaction rotated ${previousSessionId} -> ${adoptedSession.id} ` +
            `while nested tool work was parked; not continuing mid-turn for ${input.modelSelection.provider}/${input.modelSelection.model}`,
        );
      }
      if (input.contextEngine.maintain) {
        const transcript = await input.prepareRecoverySession();
        await runContextEngineMaintenance({
          ...transcript,
          contextEngine: input.contextEngine,
          sessionId: adoptedSession.id,
          sessionKey: runParams.sessionKey,
          sessionTarget: adoptedSession.target,
          sessionFile: adoptedSession.file,
          reason: "compaction",
          runtimeContext: compaction.runtimeContext,
          runtimeSettings: compaction.runtimeSettings,
          config: runParams.config,
          agentId: input.sessionAgentId,
          contextEngineAgentId: input.contextEngineAgentId,
          abortSignal: runParams.abortSignal,
        });
        input.assertRecoveryActive();
      }
    }
    await input.runOwnsCompactionAfterHook(recoveryReason, compactResult, previousSessionId);
    input.assertRecoveryActive();

    if (preflightRecovery && isNoRealConversationCompactionNoop(compactResult)) {
      input.state.lastCompactionTokensAfter = undefined;
      input.state.lastContextBudgetStatus = undefined;
      const transcript = await input.prepareRecoverySession();
      await resetNoRealConversationTokenSnapshot({
        sessionTarget: transcript.sessionManager?.getSessionTarget(),
        sessionPersistence: runParams.sessionPersistence,
        assertActive: transcript.assertActive,
      });
      input.assertRecoveryActive();
      log.info(
        `[context-overflow-precheck] stale token state had no real conversation messages for ` +
          `${input.modelSelection.provider}/${input.modelSelection.model}; resetting the context snapshot and retrying prompt`,
      );
      return retryCurrentTranscript();
    }

    if (compactResult.compacted) {
      const tokensBefore = compactResult.result?.tokensBefore;
      const tokensAfter = compactResult.result?.tokensAfter;
      const noReduction =
        typeof tokensBefore === "number" &&
        Number.isFinite(tokensBefore) &&
        typeof tokensAfter === "number" &&
        Number.isFinite(tokensAfter) &&
        tokensAfter >= tokensBefore;
      const compactionOutcome = noReduction
        ? "auto-compaction removed nothing"
        : "auto-compaction succeeded";
      if (maintenance && noReduction) {
        // Repeating maintenance that removes nothing would stop every later request.
        declineBoundaryMaintenance(runParams.runId);
      }
      if (preflightRecovery?.route === "compact_then_truncate") {
        const truncResult = await truncateToolResults();
        if (truncResult.truncated) {
          log.info(
            `[context-overflow-precheck] post-compaction tool-result truncation succeeded for ${input.modelSelection.provider}/${input.modelSelection.model}; truncated ${truncResult.truncatedCount} tool result(s)`,
          );
        } else {
          log.warn(
            `[context-overflow-precheck] post-compaction tool-result truncation did not help for ${input.modelSelection.provider}/${input.modelSelection.model}: ${truncResult.reason ?? "unknown"}`,
          );
        }
      }
      input.assertRecoveryActive();
      input.runParams.onAutoCompactionSucceeded?.(input.state.autoCompactionCount);
      input.assertRecoveryActive();
      if (parkedWorkBlocksContinuation) {
        log.warn(
          `${compactionOutcome} for ${input.modelSelection.provider}/${input.modelSelection.model}, but parked nested tool work cannot follow the rotated session; surfacing overflow guidance`,
        );
      } else {
        log.info(
          `${compactionOutcome} for ${input.modelSelection.provider}/${input.modelSelection.model}; retrying prompt`,
        );
        input.markOwnedTranscriptRetry();
        if (requiresTranscriptContinuation) {
          input.prepareCurrentTranscriptRetry();
        } else {
          await input.prepareCompactedTranscriptRetry(input.assertRecoveryActive);
          input.assertRecoveryActive();
        }
        return { action: "retry" };
      }
    } else {
      failedCompactionReason = formatErrorMessage(compactResult.reason ?? "nothing to compact");
      compactionSkippedBenignly = isBenignCompactionSkipResult(compactResult);
      log.warn(
        `auto-compaction failed for ${input.modelSelection.provider}/${input.modelSelection.model}: ${failedCompactionReason}`,
      );
      const failure = compactResult.failure;
      const transientReason =
        classifyCompactionReason(failedCompactionReason) === "timeout"
          ? undefined // A compaction watchdog timeout already used its whole budget.
          : TRANSIENT_COMPACTION_FAILURE_REASONS.find((reason) => reason === failure?.reason);
      providerUnavailable = transientReason !== undefined;
      if (
        transientReason &&
        (await input.retryTransientCompactionFailure({
          reason: transientReason,
          code: failure?.code,
          message: failure?.rawError ?? failedCompactionReason,
          retryAfterMs: resolveRetryAfterMs(failure?.rawError, Date.now()),
        }))
      ) {
        input.assertRecoveryActive();
        // The failed summary compacted nothing, so it does not use up an overflow attempt.
        input.state.overflowCompactionAttempts -= 1;
        input.markOwnedTranscriptRetry();
        return retryCurrentTranscript();
      }
    }
  }

  if (!parkedWorkBlocksContinuation && !input.state.toolResultTruncationAttempted) {
    const toolResultMaxChars = resolveLiveToolResultMaxChars({
      contextWindowTokens: input.contextTokenBudget,
    });
    const hasOversized = sessionLikelyHasOversizedToolResults({
      messages: input.attempt.messagesSnapshot,
      contextWindowTokens: input.contextTokenBudget,
      maxCharsOverride: toolResultMaxChars,
      preserveSentToolResults: isPreflightRecovery,
    });
    if (hasOversized) {
      input.state.toolResultTruncationAttempted = true;
      log.warn(
        `[context-overflow-recovery] Attempting tool result truncation for ${input.modelSelection.provider}/${input.modelSelection.model} ` +
          `(contextWindow=${input.contextTokenBudget} tokens)`,
      );
      const truncResult = await truncateToolResults();
      if (truncResult.truncated) {
        input.markOwnedTranscriptRetry();
        log.info(
          `[context-overflow-recovery] Truncated ${truncResult.truncatedCount} tool result(s); retrying prompt`,
        );
        return retryCurrentTranscript();
      }
      log.warn(
        `[context-overflow-recovery] Tool result truncation did not help: ${truncResult.reason ?? "unknown"}`,
      );
    }
  }

  // A benign skip after a provider rejection leaves that overflow as the accurate cause.
  const recoveryCompactionFailed =
    failedCompactionReason !== undefined && (isPreflightRecovery || !compactionSkippedBenignly);
  const reasonClass = classifyCompactionReason(failedCompactionReason);
  const unshrinkableRequest = reasonClass === "unshrinkable_request";
  const compactionFailed = recoveryCompactionFailed || unshrinkableRequest;
  const kind = isCompactionFailure || compactionFailed ? "compaction_failure" : "context_overflow";
  const failurePhase = isPreflightRecovery
    ? "before the next model request"
    : "after the provider rejected the prompt";
  const failureText = compactionFailed
    ? `Auto-compaction failed ${failurePhase}: ${failedCompactionReason}`
    : errorText;
  const userText = unshrinkableRequest
    ? `${failedCompactionReason}` + renderRecoverySideEffectCaution(input.attempt)
    : recoveryCompactionFailed
      ? `${reasonClass === "timeout" ? "Auto-compaction timed out" : providerUnavailable ? "Auto-compaction could not reach the model provider" : "Auto-compaction failed"} ${failurePhase}. Try again or run /compact.` +
        renderRecoverySideEffectCaution(input.attempt)
      : CONTEXT_OVERFLOW_ERROR_MESSAGE + renderRecoverySideEffectCaution(input.attempt);
  // Declined maintenance is reported by its owner; it does not block the run.
  if (!maintenance) {
    log.warn(
      `[context-overflow-recovery] exhausted ${isPreflightRecovery ? "context budget" : "provider overflow"} recovery for ${input.modelSelection.provider}/${input.modelSelection.model}; ` +
        `livenessState=blocked suggestedAction=${unshrinkableRequest ? "reduce_context" : recoveryCompactionFailed ? "retry_or_compact" : "reset_or_new"} kind=${kind}`,
    );
  }
  return { action: "surface", kind, errorText: failureText, userText };
}

async function omitRejectedImages(input: EmbeddedRunOverflowRecoveryInput): Promise<boolean> {
  const { sessionManager, assertActive } = await input.prepareRecoverySession();
  if (!sessionManager) {
    return false;
  }
  return await withSessionManagerWrite(sessionManager, async () => {
    assertActive();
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
      return false;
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
    assertActive();
    return true;
  });
}
