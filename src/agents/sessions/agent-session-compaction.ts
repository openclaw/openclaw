import { resolveCompletionTokenReservation } from "@openclaw/ai/transports";
import type { SimpleStreamOptions } from "@openclaw/llm-core";
import { parseCompactionDetails } from "../../../packages/agent-core/src/harness/compaction/compaction-details.js";
import { compactionSummaryMaxTokens } from "../../../packages/agent-core/src/harness/compaction/summary-checkpoint-prompt.js";
import { resolveAgentReasoningOption } from "../../../packages/agent-core/src/reasoning.js";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import { captureSessionModelContextView } from "../../config/sessions/session-model-context-view.js";
import { SqliteTranscriptMutationConflictError } from "../../config/sessions/session-mutation-conflict-error.js";
import { readActiveTranscriptEntryAnchorAsync } from "../../config/sessions/session-transcript-anchor-read.js";
import { sameSessionTranscriptTargetBinding } from "../../config/sessions/transcript-target-binding.js";
import { withSessionTranscriptWriteAssertion } from "../../config/sessions/transcript-write-context.js";
import type { ModelRequestHeaders } from "../../llm/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { COMPACTION_ATTEMPT_CUSTOM_TYPE } from "../../sessions/compaction-attempt-receipt.js";
import { buildCoreCompactionInstructions } from "../agent-hooks/compaction-instructions.js";
import { sanitizeCompactionReplayMessages } from "../compaction-replay.js";
import {
  compactionDeadlineAt,
  compactWithSafetyTimeout,
} from "../embedded-agent-runner/compaction-safety-timeout.js";
import { checkpointSummaryRequest } from "../embedded-agent-runner/provider-prompt-state.js";
import {
  matchesIdleCompactionHistory,
  resolveIdleCompactionAppend,
  resolveIdleCompactionSource,
} from "../prompt-cache-idle-compaction.js";
import {
  promptCacheKeepWarmState,
  type PromptCacheIdleCompaction,
} from "../prompt-cache-keep-warm-candidates.js";
import { estimateContextTokens, type CompactionResult } from "../runtime/index.js";
import { AgentSessionInspection } from "./agent-session-inspection.js";
import {
  agentSessionRecoverPreparedCompaction,
  agentSessionRunWarmCompaction,
  type AgentSessionConfig,
} from "./agent-session-types.js";
import { compactionErrorMessage } from "./agent-session-utils.js";
import { formatNoModelSelectedMessage } from "./auth-guidance.js";
import {
  collectCheckpointMessages,
  createColdCheckpointRequest,
  readCheckpointReplyText,
  runCheckpointCompaction,
  type CheckpointCompactionResult,
  type CheckpointRequest,
} from "./compaction/checkpoint.js";
import { prepareAgentCompactionWork } from "./compaction/preparation.js";
import type {
  CompactionRequestBudget,
  CompactionRequestConstraints,
} from "./compaction/preparation.types.js";
import {
  createCompactionRequestBudget,
  estimateCompactedRequestTokens,
} from "./compaction/request-budget.js";
import { SAFETY_MARGIN, estimateCompactionHistoryTokens } from "./context-token-pressure.js";
import {
  withSessionCompactionEntryUsage,
  type CompactionEntryUsage,
} from "./session-compaction-persistence.js";
import { generateSessionEntryId } from "./session-manager-id.js";
import type { CompactionEntry } from "./session-manager-types.js";
import { withSessionManagerWrite } from "./session-manager-write-admission.js";
import { recordSessionModelUsage } from "./session-model-usage.js";
import type { SettingsManager } from "./settings-manager.js";

/**
 * The warm checkpoint request: the session's next prepared request plus `instruction` as one
 * appended user item. Resolves to the provider's reply, whatever its stop reason.
 */
export type WarmCheckpointSummary = CheckpointRequest;

const log = createSubsystemLogger("agents/session");

const unselectedCheckpoint = {
  status: "skipped",
  reason: "The stored checkpoint is outside the selected branch view",
} as const;

type CompactionReason = "manual" | "threshold";
// onSummaryReady marks the end of summary generation; later waits are persistence, not summary.
// itemId: a caller that already announced this compaction keeps one identity for events and entry.
type AutomaticCompactionOptions = CompactionRequestConstraints & {
  onSummaryReady?: () => void;
  itemId?: string;
};
type CompactionWorkOutcome =
  | { status: "completed"; result: CompactionResult; tokensAfter: number }
  | { status: "aborted" }
  | { status: "skipped"; reason: string };
type SettledCompactionWorkOutcome = Exclude<CompactionWorkOutcome, { status: "aborted" }>;

/** @internal */
export const agentSessionAutomaticCompaction: unique symbol = Symbol.for(
  "openclaw.agent-session.automatic-compaction",
);

/** Installs a synchronous callback for model-context replacement during compaction. */
export const agentSessionSetContextReplacementHook: unique symbol = Symbol.for(
  "openclaw.agent-session.set-context-replacement-hook",
);

export abstract class AgentSessionCompaction extends AgentSessionInspection {
  private onContextReplaced?: (
    tokensAfter: number,
    tokensBefore: number,
    details?: unknown,
  ) => void;
  private assertContextReplacementActive?: () => void;
  /** Every callable tool, deferred catalog entries included; see AgentSessionConfig. */
  private readonly callableToolNames?: ReadonlySet<string>;

  constructor(config: AgentSessionConfig) {
    super(config);
    this.callableToolNames = config.callableToolNames;
  }

  [agentSessionSetContextReplacementHook](
    callback: ((tokensAfter: number, tokensBefore: number, details?: unknown) => void) | undefined,
    assertActive?: () => void,
  ): void {
    this.onContextReplaced = callback;
    this.assertContextReplacementActive = assertActive;
  }

  override dispose(): void {
    this.onContextReplaced = undefined;
    super.dispose();
  }

  /**
   * Resolves to the committed compaction, or undefined when nothing was written. Without
   * `summary` (a request over the window) the checkpoint comes from the cold variant. Each
   * summary request, warm or cold, runs under `timeoutMs`. `precomputed` (an idle summary
   * generated while the cache was warm) replaces generation only; everything else runs.
   */
  async [agentSessionRunWarmCompaction](
    summary: WarmCheckpointSummary | undefined,
    options: { timeoutMs: number; hooksHandled?: boolean; precomputed?: PromptCacheIdleCompaction },
  ): Promise<{ result: CompactionResult; tokensAfter: number } | undefined> {
    return await this.completeAutoCompaction({ summary, ...options });
  }

  /**
   * Manually compact the session context.
   * Aborts current agent operation first.
   */
  async compact(customInstructions?: string): Promise<CompactionResult> {
    return await this.runWithSessionWriteSettlement(async () => {
      const outcome = await this.compactWithSessionWriteSettlement(customInstructions);
      if (outcome.status === "skipped") {
        throw new Error(outcome.reason);
      }
      return outcome.result;
    });
  }

  async [agentSessionAutomaticCompaction](
    customInstructions?: string,
    requestState?: "unresolved",
    constraints?: AutomaticCompactionOptions,
  ): Promise<SettledCompactionWorkOutcome> {
    return await this.runWithSessionWriteSettlement(() =>
      this.compactWithSessionWriteSettlement(customInstructions, requestState, constraints),
    );
  }

  private async compactWithSessionWriteSettlement(
    customInstructions?: string,
    requestState?: "unresolved",
    constraints?: AutomaticCompactionOptions,
  ): Promise<SettledCompactionWorkOutcome> {
    this.disconnectFromAgent();
    await this.abort();
    const abortController = new AbortController();
    this.compactionAbortController = abortController;
    const { itemId = generateSessionEntryId(), ...requestConstraints } = constraints ?? {};
    this.emit({ type: "compaction_start", reason: "manual", itemId });

    try {
      let outcome: CompactionWorkOutcome;
      try {
        outcome = await this.runCompactionWork({
          itemId,
          customInstructions,
          mode: "manual",
          requestState,
          ...requestConstraints,
          settings: this.settingsManager.getCompactionSettings(),
          signal: abortController.signal,
        });
      } catch (error) {
        const message = compactionErrorMessage(error, "Compaction failed");
        const aborted =
          abortController.signal.aborted || (error instanceof Error && error.name === "AbortError");
        this.emit({
          type: "compaction_end",
          reason: "manual",
          itemId,
          outcome: aborted
            ? { status: "aborted" }
            : { status: "failed", reason: `Compaction failed: ${message}` },
        });
        throw error;
      }
      if (outcome.status === "skipped") {
        this.emit({ type: "compaction_end", reason: "manual", itemId, outcome });
        return outcome;
      }
      if (outcome.status === "aborted") {
        this.emit({ type: "compaction_end", reason: "manual", itemId, outcome });
        throw new Error("Compaction cancelled");
      }

      this.emitCompletedCompaction("manual", itemId, outcome);
      return outcome;
    } finally {
      if (this.compactionAbortController === abortController) {
        this.compactionAbortController = undefined;
      }
      this.reconnectToAgent();
    }
  }

  private publishCompactionContext(
    result: CompactionResult,
    estimate: (messages: AgentMessage[]) => number,
    onReplaced: typeof this.onContextReplaced,
    messages = this.sessionManager.buildSessionContext().messages,
  ) {
    this.agent.state.messages = sanitizeCompactionReplayMessages(messages, {
      preserveSignedThinking: this.preserveSignedThinkingBeforeCompaction,
    });
    const tokensAfter = estimate(this.agent.state.messages);
    onReplaced?.(tokensAfter, result.tokensBefore, result.details);
    return tokensAfter;
  }

  private async notifyCompactionExtension(
    entryId: string,
    fromExtension: boolean,
    recovered?: CompactionEntry,
  ) {
    const entry = recovered ?? this.sessionManager.getEntry(entryId);
    if (this.currentExtensionRunner && entry?.type === "compaction") {
      await this.currentExtensionRunner.emit({
        type: "session_compact",
        compactionEntry: entry,
        fromExtension,
      });
    }
  }

  private async reconcilePreparedAppend(
    idle: PromptCacheIdleCompaction,
    assertCurrent: () => void,
    signal?: AbortSignal,
  ) {
    const checkpoint = await resolveIdleCompactionAppend(idle, this.sessionManager, signal);
    assertCurrent();
    if (checkpoint) {
      promptCacheKeepWarmState.held.settleAppend(idle, checkpoint === "unselected");
    }
    return checkpoint;
  }

  async [agentSessionRecoverPreparedCompaction](
    idle: PromptCacheIdleCompaction,
    hooksHandled: boolean,
    signal?: AbortSignal,
  ) {
    const pending = idle.pendingAppend;
    if (!pending) {
      return undefined;
    }
    const assertActive = () => {
      signal?.throwIfAborted();
      this.assertContextReplacementActive?.();
    };
    assertActive();
    const checkpoint = await this.reconcilePreparedAppend(idle, assertActive, signal);
    if (!checkpoint) {
      throw new Error("Cannot verify the prepared compaction write from the selected transcript");
    }
    if (typeof checkpoint === "string") {
      this.emit({
        type: "compaction_end",
        reason: "threshold",
        itemId: pending.itemId,
        outcome:
          checkpoint === "unselected"
            ? unselectedCheckpoint
            : { status: "failed", reason: "The prepared compaction was not committed" },
        ...(hooksHandled ? { hooksHandled: true } : {}),
      });
      return undefined;
    }
    const entry = "entry" in checkpoint ? checkpoint.entry : checkpoint;
    const budget = this.modelWindowRequestBudget();
    const tokensAfter = this.publishCompactionContext(
      idle.result,
      (messages) =>
        budget
          ? estimateCompactedRequestTokens(messages, { ...budget, pendingTokens: 0 })
          : estimateContextTokens(messages).tokens,
      this.onContextReplaced,
      "entry" in checkpoint ? checkpoint.messages : undefined,
    );
    await this.notifyCompactionExtension(
      entry.id,
      entry.fromHook === true,
      "entry" in checkpoint ? entry : undefined,
    );
    const outcome = { status: "completed" as const, result: idle.result, tokensAfter };
    this.emitCompletedCompaction(
      "threshold",
      pending.itemId,
      outcome,
      hooksHandled ? { hooksHandled: true } : {},
    );
    return outcome;
  }

  private emitCompletedCompaction(
    reason: CompactionReason,
    itemId: string,
    outcome: Extract<CompactionWorkOutcome, { status: "completed" }>,
    hooksHandled: { hooksHandled?: true } = {},
  ): void {
    const details = parseCompactionDetails(outcome.result.details);
    this.emit({
      type: "compaction_end",
      reason,
      ...hooksHandled,
      itemId,
      outcome: {
        status: "completed",
        tokensBefore: outcome.result.tokensBefore,
        tokensAfter: outcome.tokensAfter,
        willRetry: false,
        ...(details?.qualityDegraded ? { qualityDegraded: true } : {}),
        ...(details?.summaryRefused ? { summaryRefused: true } : {}),
      },
    });
  }

  /** Cancel in-progress compaction (manual or auto). */
  abortCompaction(): void {
    this.compactionAbortController?.abort();
    this.autoCompactionAbortController?.abort();
  }

  private async runCompactionWork(options: {
    itemId: string;
    settings: ReturnType<SettingsManager["getCompactionSettings"]>;
    signal: AbortSignal;
    customInstructions?: string;
    mode: "manual" | "auto";
    requestState?: "unresolved";
    requestBudget?: CompactionRequestBudget;
    requestFromEntryId?: string;
    pendingUserEntryId?: string;
    minimumTail?: true;
    onSummaryReady?: () => void;
    /** Warm variant: the session's next request plus the instruction; absent runs cold only. */
    warmSummary?: WarmCheckpointSummary;
    /** An idle summary generated earlier from this branch; generation is skipped. */
    precomputed?: PromptCacheIdleCompaction;
    /** Deadline for each summary request; a timed-out request fails like any other reply. */
    summaryTimeoutMs?: number;
  }): Promise<CompactionWorkOutcome> {
    const isManual = options.mode === "manual";
    const assertContextReplacementActive = this.assertContextReplacementActive;
    const onContextReplaced = this.onContextReplaced;
    if (!this.model) {
      if (isManual) {
        throw new Error(formatNoModelSelectedMessage());
      }
      return { status: "skipped", reason: formatNoModelSelectedMessage() };
    }
    const model = this.model;
    const compactionThinkingLevel =
      this.resolveCompactionThinkingLevel?.(model) ?? this.thinkingLevel;

    let auth: { apiKey?: string; headers?: ModelRequestHeaders };
    try {
      auth = await this.getCompactionRequestAuth(model);
    } catch (error) {
      if (isManual) {
        throw error;
      }
      return {
        status: "skipped",
        reason: compactionErrorMessage(error, "Compaction authentication failed"),
      };
    }

    const pathEntries = this.sessionManager.getBranch();
    const entryByMessage = new Map<AgentMessage, { id: string }>();
    const prepared = prepareAgentCompactionWork(pathEntries, options, (entry, message) =>
      entryByMessage.set(message, entry),
    );
    if (prepared.status === "skipped") {
      return prepared;
    }
    const { requestBudget, pendingEntryIndex, requestTokenLimit, preparation, projectReplacement } =
      prepared;
    // Manual compaction keeps its own cut, but its summary replaces history for the next request,
    // so the checkpoint and its quotes still fit what the model window leaves after the kept tail.
    const windowBudget =
      preparation.summaryTokenBudget === undefined ? this.modelWindowRequestBudget() : undefined;
    if (windowBudget) {
      const emptyRequestTokens = estimateCompactedRequestTokens(
        projectReplacement(preparation, ""),
        windowBudget,
      );
      const room =
        Math.floor(
          (windowBudget.contextWindow - windowBudget.reserveTokens - emptyRequestTokens) /
            SAFETY_MARGIN,
        ) - 1;
      if (room >= 1) {
        preparation.summaryTokenBudget = room;
      }
    }
    const timeoutMs = options.summaryTimeoutMs;
    // Each streamed event resets one request's timeout; every request, regeneration and cold
    // retry of this compaction shares one ceiling.
    const deadlineAt = timeoutMs === undefined ? undefined : compactionDeadlineAt(timeoutMs);
    const bound =
      (request: CheckpointRequest): CheckpointRequest =>
      (instruction, signal, onProgress) =>
        checkpointSummaryRequest.run(true, () =>
          timeoutMs === undefined
            ? request(instruction, signal, onProgress)
            : compactWithSafetyTimeout(
                (timeoutSignal, resetTimeout) =>
                  request(instruction, timeoutSignal ?? signal, resetTimeout),
                timeoutMs,
                { abortSignal: signal, deadlineAt },
              ),
        );
    const warmSummary = options.warmSummary && bound(options.warmSummary);
    let compactionResult: CheckpointCompactionResult | undefined;
    let fromExtension = false;
    if (this.currentExtensionRunner.hasHandlers("session_before_compact")) {
      const extensionResult = await this.currentExtensionRunner.emit({
        type: "session_before_compact",
        preparation,
        branchEntries: pathEntries,
        customInstructions: options.customInstructions,
        signal: options.signal,
        // Extension-owned compaction must use the same prepared model execution
        // context as the core path below or provider wrappers and reasoning drift.
        thinkingLevel: compactionThinkingLevel,
        streamFn: this.agent.streamFn,
        ...(warmSummary
          ? {
              warmSummary: async (instructions: string, signal: AbortSignal) => {
                const reply = await warmSummary(instructions, signal);
                const text =
                  reply.stopReason === "stop" ? readCheckpointReplyText(reply) : undefined;
                if (text === undefined) {
                  throw new Error(`the summary reply ended with ${reply.stopReason} and no text`);
                }
                return text;
              },
            }
          : {}),
      });
      if (extensionResult?.cancel) {
        return { status: "aborted" };
      }
      if (extensionResult?.compaction) {
        compactionResult = extensionResult.compaction;
        fromExtension = true;
      }
    }

    compactionResult ??= options.precomputed?.result;
    if (!compactionResult) {
      const { systemPrompt, tools } = this.agent.state;
      const fixedTokens = createCompactionRequestBudget({
        contextWindow: 0,
        reserveTokens: 0,
        systemPrompt,
        tools,
      }).fixedTokens;
      // Overflow recovery narrows the request budget to the window the endpoint serves,
      // which can be smaller than the catalog window.
      const servingWindow = requestBudget?.contextWindow ?? model.contextWindow;
      const { messages: sessionMessages } = this.agent.state;
      const { lastUsageIndex, usageTokens } = estimateContextTokens(sessionMessages);
      const measuredResponse =
        lastUsageIndex === null ? undefined : sessionMessages[lastUsageIndex];
      const sameRouteMeasuredScale =
        lastUsageIndex !== null &&
        measuredResponse?.role === "assistant" &&
        measuredResponse.provider === model.provider &&
        measuredResponse.model === model.id &&
        measuredResponse.api === model.api
          ? usageTokens /
            (fixedTokens +
              estimateCompactionHistoryTokens(sessionMessages.slice(0, lastUsageIndex + 1)))
          : 1;
      const coldOptions: SimpleStreamOptions = {
        apiKey: auth.apiKey,
        headers: auth.headers,
        maxTokens: compactionSummaryMaxTokens(model, options.settings.reserveTokens),
      };
      if (model.reasoning && compactionThinkingLevel) {
        coldOptions.reasoning = resolveAgentReasoningOption(model, compactionThinkingLevel);
      }
      compactionResult = await runCheckpointCompaction({
        preparation,
        source: {
          messages: collectCheckpointMessages(pathEntries, preparation, (message) =>
            entryByMessage.get(message),
          ),
          previousSummary: preparation.previousSummary,
          // A bounded view that dropped older history without an earlier checkpoint for it.
          historyDropped:
            this.sessionManager.startsAfterOmittedHistory() &&
            !pathEntries.some((entry) => entry.type === "compaction"),
        },
        toolNames: this.callableToolNames ?? new Set(tools.map((tool) => tool.name)),
        additionalInstructions: buildCoreCompactionInstructions(
          options.customInstructions,
          preparation.latestUnresolvedUserRequest,
        ),
        ...(warmSummary ? { warm: warmSummary } : {}),
        cold: bound(
          createColdCheckpointRequest({
            pathEntries,
            model,
            streamFn: this.agent.streamFn,
            convertToLlm: (messages) => this.agent.convertToLlm(messages),
            systemPrompt,
            tools,
            options: coldOptions,
            promptTokens: servingWindow
              ? Math.floor(
                  ((servingWindow -
                    Math.max(
                      options.settings.reserveTokens,
                      resolveCompletionTokenReservation(
                        model,
                        coldOptions.maxTokens ?? model.maxTokens,
                        coldOptions.reasoning,
                      ),
                    )) /
                    Math.max(1, sameRouteMeasuredScale) -
                    fixedTokens) /
                    SAFETY_MARGIN,
                )
              : Number.POSITIVE_INFINITY,
            onResponse: (response) => recordSessionModelUsage(this.sessionManager, response.usage),
          }),
        ),
        signal: options.signal,
        onFailedUsage: (summaryUsage) =>
          this.appendCompactionAttemptReceipt({
            provider: model.provider,
            model: model.id,
            ...summaryUsage,
          }),
      });
    }
    options.onSummaryReady?.();

    const summaryUsage =
      fromExtension || !compactionResult.summaryUsage
        ? undefined
        : { provider: model.provider, model: model.id, ...compactionResult.summaryUsage };
    const checkpointEntryId = generateSessionEntryId();
    let appending = false;
    let charged = false;
    try {
      if (options.signal.aborted) {
        return { status: "aborted" };
      }

      // The checkpoint is final as generated, and a hook's compaction is its own; nothing is
      // cut or appended after it.
      const completedCompaction = compactionResult;

      // Custom hooks may choose a different retained boundary. Validate their
      // complete result before commit, without modifying an already audited artifact.
      const { firstKeptEntryId } = completedCompaction;
      const firstKeptIndex = pathEntries.findIndex((entry) => entry.id === firstKeptEntryId);
      // An idle summary was generated earlier; the history it keeps must still be on this branch.
      if (completedCompaction === options.precomputed?.result && firstKeptIndex < 0) {
        throw new Error("The idle summary's kept history is no longer on the current branch.");
      }
      if (pendingEntryIndex >= 0 && (firstKeptIndex < 0 || firstKeptIndex > pendingEntryIndex)) {
        throw new Error("Compaction must retain the unprocessed pending user request.");
      }
      if (
        requestBudget &&
        requestTokenLimit !== undefined &&
        estimateCompactedRequestTokens(
          projectReplacement(completedCompaction, completedCompaction.summary),
          requestBudget,
        ) > requestTokenLimit
      ) {
        throw new Error(
          "The finalized compaction exceeds the foreground request budget. Reduce the request or select a larger context window.",
        );
      }

      const idleTarget = options.precomputed ? this.sessionManager.getSessionTarget() : undefined;
      const idleSource = options.precomputed
        ? await resolveIdleCompactionSource(
            options.precomputed,
            this.sessionManager,
            options.signal,
          )
        : undefined;
      const committed = await withSessionManagerWrite(this.sessionManager, async () => {
        const currentController = isManual
          ? this.compactionAbortController
          : this.autoCompactionAbortController;
        if (options.signal.aborted || currentController?.signal !== options.signal) {
          return undefined;
        }
        // Revalidate after admission too. In-memory transcripts have no SQLite
        // writer fence, and cancellation must not publish a replaced context.
        assertContextReplacementActive?.();
        const idle = options.precomputed;
        if (
          idle &&
          completedCompaction === idle.result &&
          (!sameSessionTranscriptTargetBinding(
            idleTarget,
            this.sessionManager.getSessionTarget(),
          ) ||
            !matchesIdleCompactionHistory(
              idle,
              idleSource,
              this.sessionManager,
              this.sessionManager.getBranch(),
            ))
        ) {
          return undefined;
        }
        const replacementMessages = sanitizeCompactionReplayMessages(
          projectReplacement(completedCompaction, completedCompaction.summary),
          { preserveSignedThinking: this.preserveSignedThinkingBeforeCompaction },
        );
        const estimateTokensAfter = (messages: AgentMessage[]) =>
          requestBudget
            ? estimateCompactedRequestTokens(messages, {
                ...requestBudget,
                pendingTokens: 0,
              })
            : estimateContextTokens(messages).tokens;
        const tokensAfter = estimateTokensAfter(replacementMessages);
        const assertCommitCurrent = () => {
          options.signal.throwIfAborted();
          const controller = isManual
            ? this.compactionAbortController
            : this.autoCompactionAbortController;
          if (controller?.signal !== options.signal) {
            throw new Error("Compaction context changed before transcript commit");
          }
          assertContextReplacementActive?.();
        };
        const preparedIdle = completedCompaction === idle?.result ? idle : undefined;
        const append = () =>
          withSessionCompactionEntryUsage(this.sessionManager, summaryUsage, () =>
            this.sessionManager.appendCompactionAsync(
              completedCompaction.summary,
              completedCompaction.firstKeptEntryId,
              completedCompaction.tokensBefore,
              completedCompaction.details,
              fromExtension,
              { itemId: options.itemId },
              tokensAfter,
              preparedIdle ? options.itemId : checkpointEntryId,
            ),
          );
        const target = this.sessionManager.getSessionTarget();
        if (preparedIdle) {
          promptCacheKeepWarmState.held.beginAppend(preparedIdle, {
            itemId: options.itemId,
            before: captureSessionModelContextView(this.sessionManager),
          });
        }
        let recovered: { entry: CompactionEntry; messages: AgentMessage[] } | undefined;
        let entryId: string;
        try {
          appending = true;
          entryId = await (target
            ? withSessionTranscriptWriteAssertion(target, assertCommitCurrent, append)
            : append());
          charged = true;
          if (preparedIdle) {
            promptCacheKeepWarmState.held.settleAppend(preparedIdle);
          }
        } catch (error) {
          if (!preparedIdle) {
            throw error;
          }
          if (error instanceof SqliteTranscriptMutationConflictError) {
            promptCacheKeepWarmState.held.settleAppend(preparedIdle);
            throw error;
          }
          await this.sessionManager.reloadPersistedTranscriptAsync(options.signal);
          assertCommitCurrent();
          const checkpoint = await this.reconcilePreparedAppend(
            preparedIdle,
            assertCommitCurrent,
            options.signal,
          );
          if (!checkpoint) {
            throw error;
          }
          if (typeof checkpoint === "string") {
            if (checkpoint === "unselected") {
              return unselectedCheckpoint;
            }
            throw error;
          }
          if ("entry" in checkpoint) {
            recovered = checkpoint;
            entryId = checkpoint.entry.id;
          } else {
            entryId = checkpoint.id;
          }
        }
        return {
          entryId,
          recoveredEntry: recovered?.entry,
          tokensAfter: this.publishCompactionContext(
            completedCompaction,
            estimateTokensAfter,
            onContextReplaced,
            recovered?.messages,
          ),
        };
      });
      if (committed === undefined) {
        return { status: "aborted" };
      }
      if ("status" in committed) {
        return committed;
      }
      const { entryId, recoveredEntry, tokensAfter } = committed;

      await this.notifyCompactionExtension(entryId, fromExtension, recoveredEntry);

      return { status: "completed", result: completedCompaction, tokensAfter };
    } finally {
      if (summaryUsage && !charged) {
        await this.settleDiscardedSummaryUsage(
          summaryUsage,
          appending ? checkpointEntryId : undefined,
        );
      }
    }
  }

  private async settleDiscardedSummaryUsage(
    receipt: CompactionEntryUsage,
    attemptedEntryId: string | undefined,
  ): Promise<void> {
    if (attemptedEntryId) {
      if (this.sessionManager.getEntry(attemptedEntryId)) {
        return;
      }
      const target = this.sessionManager.getSessionTarget();
      const persisted =
        target &&
        (await readActiveTranscriptEntryAnchorAsync({ ...target, entryId: attemptedEntryId }).catch(
          (error: unknown) => {
            log.warn(`discarded compaction summary usage was not settled: ${String(error)}`);
            return "unknown" as const;
          },
        ));
      if (persisted) {
        return;
      }
    }
    await this.appendCompactionAttemptReceipt(receipt);
  }

  private async appendCompactionAttemptReceipt(receipt: CompactionEntryUsage): Promise<void> {
    try {
      await withSessionManagerWrite(this.sessionManager, () =>
        this.sessionManager.appendCustomEntryAsync(COMPACTION_ATTEMPT_CUSTOM_TYPE, receipt),
      );
    } catch (error) {
      log.warn(`compaction attempt receipt was not recorded: ${String(error)}`);
    }
  }

  /** Runs one automatic compaction and reports whether it committed. */
  private async completeAutoCompaction(warm: {
    summary?: WarmCheckpointSummary;
    timeoutMs: number;
    hooksHandled?: boolean;
    precomputed?: PromptCacheIdleCompaction;
  }): Promise<{ result: CompactionResult; tokensAfter: number } | undefined> {
    const settings = this.settingsManager.getCompactionSettings();
    const hooksHandled: { hooksHandled?: true } = warm.hooksHandled ? { hooksHandled: true } : {};

    const itemId = generateSessionEntryId();
    this.emit({ type: "compaction_start", reason: "threshold", itemId, ...hooksHandled });
    const abortController = new AbortController();
    this.autoCompactionAbortController = abortController;

    try {
      const outcome = await this.runCompactionWork({
        itemId,
        mode: "auto",
        requestBudget: this.modelWindowRequestBudget(),
        settings,
        signal: abortController.signal,
        summaryTimeoutMs: warm.timeoutMs,
        ...(warm.summary ? { warmSummary: warm.summary } : {}),
        ...(warm.precomputed ? { precomputed: warm.precomputed } : {}),
      });
      if (outcome.status !== "completed") {
        this.emit({
          type: "compaction_end",
          reason: "threshold",
          itemId,
          outcome,
          ...hooksHandled,
        });
        return undefined;
      }
      this.emitCompletedCompaction("threshold", itemId, outcome, hooksHandled);
      return outcome;
    } catch (error) {
      if (warm.precomputed?.pendingAppend) {
        throw error;
      }
      if (abortController.signal.aborted) {
        this.emit({
          type: "compaction_end",
          reason: "threshold",
          itemId,
          outcome: { status: "aborted" },
          ...hooksHandled,
        });
        return undefined;
      }
      const errorMessage = compactionErrorMessage(error, "compaction failed");
      this.emit({
        type: "compaction_end",
        reason: "threshold",
        itemId,
        ...hooksHandled,
        outcome: { status: "failed", reason: `Auto-compaction failed: ${errorMessage}` },
      });
      return undefined;
    } finally {
      if (this.autoCompactionAbortController === abortController) {
        this.autoCompactionAbortController = undefined;
      }
    }
  }

  /** The next request's budget in the model's catalog window, when the model declares one. */
  private modelWindowRequestBudget(): CompactionRequestBudget | undefined {
    const contextWindow = this.model?.contextWindow;
    return typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0
      ? createCompactionRequestBudget({
          contextWindow,
          reserveTokens: this.settingsManager.getCompactionSettings().reserveTokens,
          systemPrompt: this.agent.state.systemPrompt,
          tools: this.agent.state.tools,
        })
      : undefined;
  }

  get autoCompactionEnabled(): boolean {
    return this.settingsManager.getCompactionEnabled();
  }
}
