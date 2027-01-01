import { resolveCompletionTokenReservation } from "@openclaw/ai/transports";
import type { SimpleStreamOptions } from "@openclaw/llm-core";
import { redactIdentifier } from "@openclaw/normalization-core/node-crypto";
import { parseCompactionDetails } from "../../../packages/agent-core/src/harness/compaction/compaction-details.js";
import { compactionSummaryMaxTokens } from "../../../packages/agent-core/src/harness/compaction/summary-checkpoint-prompt.js";
import { serializeConversation } from "../../../packages/agent-core/src/harness/compaction/utils.js";
import { buildSessionContext } from "../../../packages/agent-core/src/harness/session/session.js";
import { resolveAgentReasoningOption } from "../../../packages/agent-core/src/reasoning.js";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import { captureSessionModelContextView } from "../../config/sessions/session-model-context-view.js";
import { SqliteTranscriptMutationConflictError } from "../../config/sessions/session-mutation-conflict-error.js";
import { readActiveTranscriptEntryAnchorAsync } from "../../config/sessions/session-transcript-anchor-read.js";
import {
  sameTranscriptEntryAnchor,
  type TranscriptTurnAdmission,
} from "../../config/sessions/transcript-entry-anchor.js";
import { findSessionTranscriptPrefixAnchor } from "../../config/sessions/transcript-store-identity.js";
import { sameSessionTranscriptTargetBinding } from "../../config/sessions/transcript-target-binding.js";
import { withSessionTranscriptWriteAssertion } from "../../config/sessions/transcript-write-context.js";
import { formatErrorMessage } from "../../infra/errors.js";
import type { Model } from "../../llm/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveEffectiveCompactionReserveTokens } from "../agent-compaction-constants.js";
import { buildCoreCompactionInstructions } from "../agent-hooks/compaction-instructions.js";
import { sanitizeCompactionReplayMessages } from "../compaction-replay.js";
import { minPositiveContextTokens } from "../context-cache.js";
import { DEFAULT_CONTEXT_TOKENS } from "../defaults.js";
import {
  compactionDeadlineAt,
  compactWithSafetyTimeout,
} from "../embedded-agent-runner/compaction-safety-timeout.js";
import { checkpointSummaryRequest } from "../embedded-agent-runner/provider-prompt-state.js";
import { readModelServingContextWindow } from "../model-serving-context.js";
import {
  canStartKeptHistory,
  matchesIdleCompactionHistory,
  resolveIdleCompactionAppend,
  resolveIdleCompactionSource,
} from "../prompt-cache-idle-compaction.js";
import {
  promptCacheKeepWarmState,
  type PromptCacheIdleCompaction,
} from "../prompt-cache-keep-warm-candidates.js";
import { estimateContextTokens, type CompactionResult } from "../runtime/index.js";
import { resolveLiveToolResultMaxChars } from "../tool-result-limits.js";
import { COMPACTION_ATTEMPT_CUSTOM_TYPE, type UsageLike } from "../usage.js";
import type { UtilityCheckpointWriter } from "../utility-checkpoint.types.js";
import { AgentSessionInspection } from "./agent-session-inspection.js";
import {
  agentSessionAnnounceCompaction,
  type AnnouncedCompaction,
  agentSessionRecoverPreparedCompaction,
  agentSessionDeferredToolNames,
  agentSessionRunWarmCompaction,
  type AgentSessionConfig,
  type AgentSessionEvent,
} from "./agent-session-types.js";
import { compactionErrorMessage } from "./agent-session-utils.js";
import { formatNoModelSelectedMessage } from "./auth-guidance.js";
import {
  CheckpointFitError,
  CheckpointSummaryError,
  collectCheckpointMessages,
  createColdCheckpointRequest,
  readCheckpointReplyText,
  runCheckpointCompaction,
  withCheckpointRecovery,
  type CheckpointRequest,
} from "./compaction/checkpoint.js";
import { prepareAgentCompactionWork } from "./compaction/preparation.js";
import type {
  CompactionRequestBudget,
  CompactionRequestConstraints,
  CompactionTransportBudget,
} from "./compaction/preparation.types.js";
import {
  createCompactionRequestBudget,
  estimateCompactedRequestTokens,
  readCompactionOutputLimit,
  requiredReplyTokens,
} from "./compaction/request-budget.js";
import { SAFETY_MARGIN, estimateCompactionHistoryTokens } from "./context-token-pressure.js";
import { findUnseenImageMessages } from "./image-omission.js";
import {
  sessionManagerReadCompactionBranch,
  sessionManagerReadInitialContext,
} from "./session-manager-current-turn.js";
import { generateSessionEntryId } from "./session-manager-id.js";
import type { CompactionEntry } from "./session-manager-types.js";
import { sessionManagerReadTranscriptBranch } from "./session-manager-view-types.js";
import { withSessionManagerWrite } from "./session-manager-write-admission.js";
import type { SessionManager } from "./session-manager.js";
import { recordSessionModelUsage } from "./session-model-usage.js";
import type { SettingsManager } from "./settings-manager.js";

export type WarmCheckpointSummary = CheckpointRequest;

const log = createSubsystemLogger("agents/session");

export type BilledReply = {
  usage: UsageLike;
  provider: string;
  model: string;
  timestamp: number;
};

/**
 * Records what each summary reply cost. A reply that ended early has incomplete token counts, so
 * only its charge is kept, as a partial one unless the provider stated the total. A record that
 * cannot be written does not stop the others.
 */
export async function recordBilledReplies(
  manager: Pick<SessionManager, "appendCustomEntryAsync">,
  billed: readonly BilledReply[],
): Promise<void> {
  for (const reply of billed) {
    const { usage } = reply;
    await manager
      .appendCustomEntryAsync(COMPACTION_ATTEMPT_CUSTOM_TYPE, {
        ...reply,
        usage:
          usage.usageReport?.state !== "unavailable"
            ? usage
            : {
                cost:
                  usage.cost?.totalOrigin === "provider-billed"
                    ? usage.cost
                    : { ...usage.cost, status: "partial" },
              },
      })
      .catch((error: unknown) =>
        log.warn(`Compaction summary usage was not recorded: ${formatErrorMessage(error)}`),
      );
  }
}

function checkpointContextWindow(model: Model, requestWindow?: number) {
  return minPositiveContextTokens(
    requestWindow,
    model.contextWindow,
    model.contextTokens,
    readModelServingContextWindow(model),
  );
}

const unselectedCheckpoint = {
  status: "skipped",
  reason: "The stored checkpoint is outside the selected branch view",
} as const;

type CompactionReason = "manual" | "threshold" | "history_guard";
type AutomaticCompactionOptions = CompactionRequestConstraints & {
  transport?: CompactionTransportBudget;
  onSummaryReady?: () => void;
  precomputed?: PromptCacheIdleCompaction;
  itemId?: string;
};
type CompactionWorkOutcome =
  | { status: "completed"; result: CompactionResult; tokensAfter: number }
  | { status: "aborted" }
  | { status: "skipped"; reason: string };
type SettledCompactionWorkOutcome = Exclude<CompactionWorkOutcome, { status: "aborted" }>;
type CompactionWorkOptions = {
  itemId: string;
  settings: ReturnType<SettingsManager["getCompactionSettings"]>;
  signal: AbortSignal;
  customInstructions?: string;
  mode: "manual" | "auto";
  requestState?: "unresolved";
  requestBudget?: CompactionRequestBudget;
  requestFromEntryId?: string;
  admission?: TranscriptTurnAdmission;
  pendingUserEntryId?: string;
  minimumTail?: true;
  onSummaryReady?: () => void;
  onCheckpointFits?: () => void;
  onExtensionCancel?: () => void;
  warmSummary?: WarmCheckpointSummary;
  writer?: UtilityCheckpointWriter;
  transport?: CompactionTransportBudget;
  precomputed?: PromptCacheIdleCompaction;
  /** Current size when a prepared summary is applied at the trigger, not on an idle return. */
  tokensBefore?: number;
  summaryTimeoutMs?: number;
};

/** @internal */
export const agentSessionAutomaticCompaction: unique symbol = Symbol.for(
  "openclaw.agent-session.automatic-compaction",
);

export const agentSessionSetContextReplacementHook: unique symbol = Symbol.for(
  "openclaw.agent-session.set-context-replacement-hook",
);

export abstract class AgentSessionCompaction extends AgentSessionInspection {
  declare [agentSessionDeferredToolNames]?: () => ReadonlySet<string> | undefined;
  private onContextReplaced?: (
    tokensAfter: number,
    tokensBefore: number,
    details?: unknown,
  ) => void;
  private assertContextReplacementActive?: () => void;
  private readonly callableToolNames?: ReadonlySet<string>;
  private readonly rejectedCompactionRequests?: AgentSessionConfig["rejectedCompactionRequests"];

  constructor(config: AgentSessionConfig) {
    super(config);
    this.callableToolNames = config.callableToolNames;
    this.rejectedCompactionRequests = config.rejectedCompactionRequests;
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
    const {
      itemId = generateSessionEntryId(),
      precomputed,
      ...requestConstraints
    } = constraints ?? {};
    this.emit({ type: "compaction_start", reason: "manual", itemId });

    try {
      let outcome: CompactionWorkOutcome;
      try {
        const work: CompactionWorkOptions = {
          itemId,
          customInstructions,
          mode: "manual",
          requestState,
          ...requestConstraints,
          settings: this.settingsManager.getCompactionSettings(),
          signal: abortController.signal,
        };
        outcome =
          (precomputed && (await this.commitPrecomputed(work, precomputed))) ??
          (await this.runCompactionWork(work));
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
    messages = buildSessionContext(this.sessionManager[sessionManagerReadTranscriptBranch]())
      .messages,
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
    // The committed entry includes the recovery guidance chosen at append time.
    // A later reconciliation may run under a different tool policy.
    const result = { ...idle.result, summary: entry.summary, tokensBefore: entry.tokensBefore };
    const tokensAfter = this.publishCompactionContext(
      result,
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
    const outcome = { status: "completed" as const, result, tokensAfter };
    this.emitCompletedCompaction(
      "threshold",
      pending.itemId,
      outcome,
      hooksHandled ? { hooksHandled: true } : {},
    );
    return { ...outcome, idle: entry["__openclaw"]?.idle === true };
  }

  private emitCompletedCompaction(
    reason: CompactionReason,
    itemId: string,
    outcome: Extract<CompactionWorkOutcome, { status: "completed" }>,
    hooksHandled: { hooksHandled?: true } = {},
  ): void {
    const details = parseCompactionDetails(outcome.result.details);
    if (details?.qualityDegraded) {
      const cause = details.historyDropped
        ? "history not in view"
        : details.summaryRefused
          ? "summarizer refused"
          : "summary quality";
      const sessionId = this.sessionManager.getSessionId();
      const sessionKey = redactIdentifier(this.sessionManager.getSessionTarget()?.sessionKey);
      log.warn(
        `Compaction checkpoint degraded: sessionId=${sessionId} sessionKey=${sessionKey} reason=${cause}`,
      );
    }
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
        ...(details?.historyDropped ? { historyDropped: true } : {}),
      },
    });
  }

  abortCompaction(): void {
    this.compactionAbortController?.abort();
    this.autoCompactionAbortController?.abort();
  }

  /** Resolves to undefined when the summary was not written and an ordinary one must replace it. */
  private async commitPrecomputed(
    work: CompactionWorkOptions,
    precomputed: PromptCacheIdleCompaction,
  ): Promise<CompactionWorkOutcome | undefined> {
    let cancelled = false;
    const isFinal = () =>
      cancelled || work.signal.aborted || precomputed.applicationAttempted === true;
    try {
      const outcome = await this.runCompactionWork({
        ...work,
        precomputed,
        onExtensionCancel: () => {
          cancelled = true;
        },
        // The budget under which the summary's own cut was chosen, so unchanged settings agree.
        requestBudget: work.requestBudget ?? this.modelWindowRequestBudget(),
        tokensBefore: estimateContextTokens(this.agent.state.messages).tokens,
      });
      return outcome.status === "completed" || isFinal() ? outcome : undefined;
    } catch (error) {
      if (isFinal()) {
        throw error;
      }
      log.info(`Prepared summary not applied: ${formatErrorMessage(error)}`);
      return undefined;
    }
  }

  private async runCompactionWork(options: CompactionWorkOptions): Promise<CompactionWorkOutcome> {
    const billed: BilledReply[] = [];
    try {
      return await this.summarizeAndCommit(options, billed);
    } finally {
      await recordBilledReplies(this.sessionManager, billed);
    }
  }

  private async summarizeAndCommit(
    options: CompactionWorkOptions,
    billed: BilledReply[],
  ): Promise<CompactionWorkOutcome> {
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

    const auth = await this.getCompactionRequestAuth(model);

    // Extension handlers may edit the event's entries, so only they need a writable branch.
    const hasCompactHandlers = this.currentExtensionRunner.hasHandlers("session_before_compact");
    const selected =
      options.mode === "auto" && !hasCompactHandlers
        ? await this.sessionManager[sessionManagerReadCompactionBranch](
            resolveLiveToolResultMaxChars({
              contextWindowTokens:
                options.requestBudget?.contextWindow ??
                model.contextWindow ??
                DEFAULT_CONTEXT_TOKENS,
            }),
            options.signal,
          )
        : undefined;
    const pathEntries =
      selected ??
      (hasCompactHandlers
        ? this.sessionManager.getBranch()
        : this.sessionManager[sessionManagerReadTranscriptBranch]());
    const { admission } = options;
    let pendingUserEntryId = options.pendingUserEntryId;
    const sourceView = admission && captureSessionModelContextView(this.sessionManager);
    if (admission) {
      const manager = this.sessionManager;
      const index = findSessionTranscriptPrefixAnchor(admission, {
        sessionId: manager.getSessionId(),
        version: manager.getTranscriptSnapshotVersion(),
        branch: pathEntries,
      });
      const entry = pathEntries[index];
      const target = manager.getSessionTarget();
      const current =
        target &&
        (await readActiveTranscriptEntryAnchorAsync(
          { ...target, entryId: admission.entryId },
          options.signal,
        ));
      if (
        !sameTranscriptEntryAnchor(admission, current) ||
        entry?.type !== "message" ||
        entry.message.role !== "user" ||
        ("excludeFromContext" in entry.message && entry.message.excludeFromContext) ||
        pathEntries.slice(index + 1).some((item) => item.type === "reset")
      ) {
        throw new Error("The admitted request is not on the selected transcript.");
      }
      if (
        options.settings.keepRecentTokens > 0 &&
        pathEntries.findLastIndex((item) => item.type === "compaction") > index
      ) {
        pendingUserEntryId = undefined;
      }
    }
    const entryByMessage = new Map<AgentMessage, { id: string }>();
    const prepared = prepareAgentCompactionWork(
      pathEntries,
      { ...options, pendingUserEntryId },
      (entry, message) => entryByMessage.set(message, entry),
    );
    if (prepared.status === "skipped") {
      return prepared;
    }
    const { requestBudget, pendingEntryIndex, requestTokenLimit, preparation, projectReplacement } =
      prepared;
    if (admission && options.precomputed) {
      const { source, result } = options.precomputed;
      const through = pathEntries.findIndex((entry) => entry.id === source.entryId);
      const consumed = parseCompactionDetails(result.details)?.consumedBeforeEntryId;
      if (
        through < 0 ||
        (through >= pendingEntryIndex &&
          (result.firstKeptEntryId !== preparation.firstKeptEntryId ||
            (consumed &&
              (!preparation.details?.consumedBeforeEntryId ||
                !pathEntries
                  .slice(pendingEntryIndex, through + 1)
                  .some((entry) => entry.id === consumed)))))
      ) {
        throw new CheckpointFitError(
          "The prepared summary does not match the current request boundary.",
        );
      }
    }
    if (options.mode === "manual" && options.precomputed) {
      const { firstKeptEntryId: savedId } = options.precomputed.result;
      const savedCut = pathEntries.findIndex((entry) => entry.id === savedId);
      const currentCut = pathEntries.findIndex(
        (entry) => entry.id === preparation.firstKeptEntryId,
      );
      if (
        pathEntries.slice(Math.max(0, currentCut), Math.max(0, savedCut)).some(canStartKeptHistory)
      ) {
        throw new Error(
          "The prepared summary keeps less recent history than the current settings.",
        );
      }
    }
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
    let compactionResult: CompactionResult | undefined;
    let fromExtension = false;
    if (hasCompactHandlers) {
      const extensionResult = await this.currentExtensionRunner.emit({
        type: "session_before_compact",
        preparation,
        branchEntries: pathEntries,
        customInstructions: options.customInstructions,
        signal: options.signal,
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
        options.onExtensionCancel?.();
        return { status: "aborted" };
      }
      if (extensionResult?.compaction) {
        compactionResult = extensionResult.compaction;
        fromExtension = true;
      }
    }

    const { writer } = options;
    const recoveryTools = () =>
      this.callableToolNames ?? new Set(this.agent.state.tools.map((tool) => tool.name));
    compactionResult ??= options.precomputed?.result;
    if (!compactionResult) {
      const { systemPrompt, tools } = this.agent.state;
      const fixedTokens = createCompactionRequestBudget({
        contextWindow: 0,
        reserveTokens: 0,
        systemPrompt,
        tools,
      }).fixedTokens;
      const knownWindow = requestBudget?.replacementOnly
        ? minPositiveContextTokens(
            checkpointContextWindow(model) ?? requestBudget.contextWindow,
            options.transport?.contextWindow,
          )
        : checkpointContextWindow(model, requestBudget?.contextWindow);
      const servingWindow = knownWindow ?? Number.POSITIVE_INFINITY;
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
              // The measured prompt already included the route's hosted tools.
              // Otherwise the scale charges them again on the rebuilt request.
              (options.transport?.additionalInputTokens ?? 0) +
              estimateCompactionHistoryTokens(sessionMessages.slice(0, lastUsageIndex + 1)))
          : 1;
      const reserveTokens =
        options.mode === "auto" && requestBudget
          ? requestBudget.reserveTokens
          : options.settings.reserveTokens;
      const summaryMaxTokens = compactionSummaryMaxTokens(model, reserveTokens);
      const coldOptions: SimpleStreamOptions = {
        apiKey: auth.apiKey,
        headers: auth.headers,
        maxTokens: summaryMaxTokens,
      };
      if (model.reasoning && compactionThinkingLevel) {
        coldOptions.reasoning = resolveAgentReasoningOption(model, compactionThinkingLevel);
      }
      // Price the rebuilt request only on a cache miss. A fixed proxy override can
      // outlive the smaller summary cap. Keep the same history cut across retries.
      let coldRequest: CheckpointRequest | undefined;
      const cold: CheckpointRequest = async (instruction, signal, onProgress) => {
        if (!coldRequest) {
          const resolveRequestLimits = async (maxTokens: number) => {
            const transport = readCompactionOutputLimit(
              await options.transport?.resolveOutputTokens?.(model, {
                maxTokens,
                reasoning: coldOptions.reasoning,
                hasTools: Boolean(tools?.length),
              }),
            );
            signal.throwIfAborted();
            const window = Math.min(
              servingWindow,
              transport.contextWindow ?? Number.POSITIVE_INFINITY,
            );
            const reservedTokens = Math.max(
              reserveTokens,
              resolveCompletionTokenReservation(model, maxTokens, coldOptions.reasoning),
              // A rebuilt request runs the final model hook, but does not inherit
              // the foreground call's onPayload callback.
              options.transport?.summaryOutputMutable
                ? 0
                : (requiredReplyTokens(window, transport) ?? 0),
            );
            const inputTokenLimit = window - reservedTokens;
            const requestFixedTokens = fixedTokens + transport.additionalInputTokens;
            return {
              inputTokenLimit,
              fixedTokens: requestFixedTokens,
              promptTokens: Math.floor(
                (inputTokenLimit / Math.max(1, sameRouteMeasuredScale) - requestFixedTokens) /
                  SAFETY_MARGIN,
              ),
            };
          };
          const requestLimits = await resolveRequestLimits(summaryMaxTokens);
          const largerMaxTokens = compactionSummaryMaxTokens(model, reserveTokens, knownWindow);
          coldRequest = createColdCheckpointRequest({
            pathEntries,
            model,
            streamFn: this.agent.streamFn,
            convertToLlm: (messages) => this.agent.convertToLlm(messages),
            systemPrompt,
            tools,
            options: coldOptions,
            rejectedRequests: this.rejectedCompactionRequests,
            getDeferredToolNames: this[agentSessionDeferredToolNames],
            ...requestLimits,
            ...(largerMaxTokens > summaryMaxTokens
              ? {
                  largerReply: {
                    maxTokens: largerMaxTokens,
                    promptTokens: (await resolveRequestLimits(largerMaxTokens)).promptTokens,
                  },
                }
              : {}),
            onResponse: (response) => recordSessionModelUsage(this.sessionManager, response.usage),
          });
        }
        return coldRequest(instruction, signal, onProgress);
      };
      compactionResult = await runCheckpointCompaction({
        preparation,
        source: {
          messages: collectCheckpointMessages(pathEntries, preparation, (message) =>
            entryByMessage.get(message),
          ),
          previousSummary: preparation.previousSummary,
          historyDropped:
            !selected &&
            this.sessionManager.startsAfterOmittedHistory() &&
            !pathEntries.some((entry) => entry.type === "compaction"),
          unseenImageMessages: findUnseenImageMessages(pathEntries, preparation.firstKeptEntryId),
        },
        toolNames: recoveryTools(),
        additionalInstructions: buildCoreCompactionInstructions(
          options.customInstructions,
          preparation.latestUnresolvedUserRequest,
        ),
        ...(warmSummary ? { warm: warmSummary } : {}),
        optional: writer !== undefined,
        lastingFacts: writer?.lastingFacts,
        cold: bound(
          writer
            ? writer.createRequest(async (toolResultMaxChars) =>
                serializeConversation(
                  await this.agent.convertToLlm([
                    ...preparation.messagesToSummarize,
                    ...preparation.turnPrefixMessages,
                  ]),
                  toolResultMaxChars,
                ),
              )
            : cold,
        ),
        signal: options.signal,
        recordUsage: (usage) =>
          billed.push({
            usage,
            provider: writer?.route.provider ?? model.provider,
            model: writer?.route.model ?? model.id,
            timestamp: Date.now(),
          }),
      });
    }
    options.onSummaryReady?.();

    if (options.signal.aborted) {
      return { status: "aborted" };
    }

    // Keep the held checkpoint immutable for retries and other model views.
    // Its source identity still guards the write even if we add guidance.
    const preparedIdle =
      compactionResult === options.precomputed?.result ? options.precomputed : undefined;
    const fits = (result: CompactionResult) =>
      !requestBudget ||
      requestTokenLimit === undefined ||
      estimateCompactedRequestTokens(projectReplacement(result, result.summary), requestBudget) <=
        requestTokenLimit;
    const completedCompaction = preparedIdle
      ? withCheckpointRecovery(compactionResult, recoveryTools(), fits)
      : compactionResult;

    const { firstKeptEntryId } = completedCompaction;
    const firstKeptIndex = pathEntries.findIndex((entry) => entry.id === firstKeptEntryId);
    if (preparedIdle && firstKeptIndex < 0) {
      throw new Error("The idle summary's kept history is no longer on the current branch.");
    }
    if (pendingEntryIndex >= 0 && (firstKeptIndex < 0 || firstKeptIndex > pendingEntryIndex)) {
      throw new Error("Compaction must retain the unprocessed pending user request.");
    }
    if (fromExtension && firstKeptIndex < 0) {
      throw new Error("Compaction must retain an entry on the current session branch.");
    }
    if (completedCompaction === compactionResult && !fits(completedCompaction)) {
      throw new CheckpointFitError(
        "The finalized compaction exceeds the foreground request budget. Reduce the request or select a larger context window.",
      );
    }

    options.onCheckpointFits?.();
    const reported =
      options.tokensBefore === undefined
        ? completedCompaction
        : { ...completedCompaction, tokensBefore: options.tokensBefore };
    const idleTarget = preparedIdle ? this.sessionManager.getSessionTarget() : undefined;
    const idleSource = preparedIdle
      ? await resolveIdleCompactionSource(preparedIdle, this.sessionManager, options.signal)
      : undefined;
    const committed = await withSessionManagerWrite(this.sessionManager, async () => {
      const currentController = isManual
        ? this.compactionAbortController
        : this.autoCompactionAbortController;
      if (options.signal.aborted || currentController?.signal !== options.signal) {
        return undefined;
      }
      assertContextReplacementActive?.();
      if (sourceView && !sourceView.isCurrent(this.sessionManager)) {
        throw new Error("The transcript changed while summarizing the active request.");
      }
      if (
        preparedIdle &&
        (preparedIdle.result !== compactionResult ||
          !sameSessionTranscriptTargetBinding(idleTarget, this.sessionManager.getSessionTarget()) ||
          !matchesIdleCompactionHistory(
            preparedIdle,
            idleSource,
            this.sessionManager,
            this.sessionManager[sessionManagerReadTranscriptBranch](),
            true,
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
      const append = () =>
        this.sessionManager.appendCompactionAsync(
          completedCompaction.summary,
          completedCompaction.firstKeptEntryId,
          reported.tokensBefore,
          completedCompaction.details,
          fromExtension,
          {
            itemId: options.itemId,
            ...((preparedIdle && options.tokensBefore === undefined) || options.writer
              ? { idle: true as const }
              : {}),
          },
          tokensAfter,
          preparedIdle || options.writer ? options.itemId : undefined,
          admission && preparation.details?.consumedBeforeEntryId ? true : undefined,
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
        entryId = await (target
          ? withSessionTranscriptWriteAssertion(target, assertCommitCurrent, append)
          : append());
        if (preparedIdle) {
          promptCacheKeepWarmState.held.settleAppend(preparedIdle);
        }
      } catch (error) {
        if (!preparedIdle && !options.writer) {
          throw error;
        }
        if (error instanceof SqliteTranscriptMutationConflictError) {
          if (preparedIdle) {
            promptCacheKeepWarmState.held.settleAppend(preparedIdle);
          }
          throw error;
        }
        await this.sessionManager.reloadPersistedTranscriptAsync(options.signal);
        assertCommitCurrent();
        const checkpoint = preparedIdle
          ? await this.reconcilePreparedAppend(preparedIdle, assertCommitCurrent, options.signal)
          : this.sessionManager
              .getBranch()
              .find(
                (entry): entry is CompactionEntry =>
                  entry.type === "compaction" && entry.id === options.itemId,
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
          reported,
          estimateTokensAfter,
          onContextReplaced,
          recovered?.messages ??
            (selected
              ? (
                  await this.sessionManager[sessionManagerReadInitialContext]({
                    modelToolMaxChars: resolveLiveToolResultMaxChars({
                      contextWindowTokens:
                        options.requestBudget?.contextWindow ??
                        model.contextWindow ??
                        DEFAULT_CONTEXT_TOKENS,
                    }),
                  })
                ).messages
              : undefined),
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

    return { status: "completed", result: reported, tokensAfter };
  }

  [agentSessionAnnounceCompaction](
    hooksHandled: boolean,
    reason: "threshold" | "history_guard" = "threshold",
  ): AnnouncedCompaction {
    const itemId = generateSessionEntryId();
    const event = {
      reason,
      itemId,
      ...(hooksHandled ? { hooksHandled } : {}),
    } as const;
    this.emit({ type: "compaction_start", ...event });
    const announced: AnnouncedCompaction = {
      itemId,
      open: true,
      [Symbol.dispose]: () => {
        if (announced.open) {
          announced.open = false;
          this.emit({ type: "compaction_end", ...event, outcome: { status: "aborted" } });
        }
      },
    };
    return announced;
  }

  async [agentSessionRunWarmCompaction](
    summary: WarmCheckpointSummary | undefined,
    options: {
      timeoutMs: number;
      transport?: CompactionTransportBudget;
      reason?: "threshold" | "history_guard";
      admission?: TranscriptTurnAdmission;
      hooksHandled?: boolean;
      precomputed?: PromptCacheIdleCompaction;
      writer?: UtilityCheckpointWriter;
      tokensBefore?: number;
      announced?: AnnouncedCompaction;
      onError?: (error: unknown) => void;
      onExtensionCancel?: () => void;
    },
  ): Promise<{ result: CompactionResult; tokensAfter: number } | undefined> {
    const settings = this.settingsManager.getCompactionSettings(options.admission ? 0 : undefined);
    const reason = options.reason ?? "threshold";
    const hooksHandled: { hooksHandled?: true } = options.hooksHandled
      ? { hooksHandled: true }
      : {};

    const announced = options.announced?.open ? options.announced : undefined;
    const itemId = announced?.itemId ?? generateSessionEntryId();
    let started = false;
    const start = () => {
      started = true;
      if (announced) {
        announced.open = false;
        return;
      }
      this.emit({ type: "compaction_start", reason, itemId, ...hooksHandled });
    };
    const end = (outcome: Extract<AgentSessionEvent, { type: "compaction_end" }>["outcome"]) => {
      if (started) {
        this.emit({ type: "compaction_end", reason, itemId, outcome, ...hooksHandled });
      }
    };
    // A prepared summary that does not fit is replaced by an ordinary compaction, which announces itself.
    if (!options.precomputed) {
      start();
    }
    const abortController = new AbortController();
    this.autoCompactionAbortController = abortController;

    try {
      const outcome = await this.runCompactionWork({
        itemId,
        mode: "auto",
        admission: options.admission,
        pendingUserEntryId: options.admission?.entryId,
        requestBudget: this.modelWindowRequestBudget(options.transport),
        transport: options.transport,
        settings,
        signal: abortController.signal,
        summaryTimeoutMs: options.timeoutMs,
        onExtensionCancel: options.onExtensionCancel,
        ...(summary ? { warmSummary: summary } : {}),
        ...(options.writer ? { writer: options.writer } : {}),
        ...(options.precomputed
          ? { precomputed: options.precomputed, onCheckpointFits: start }
          : {}),
        ...(options.tokensBefore === undefined ? {} : { tokensBefore: options.tokensBefore }),
      });
      if (outcome.status !== "completed") {
        end(outcome);
        return undefined;
      }
      this.emitCompletedCompaction(reason, itemId, outcome, hooksHandled);
      return outcome;
    } catch (error) {
      if (options.precomputed?.pendingAppend) {
        throw error;
      }
      if (abortController.signal.aborted) {
        end({ status: "aborted" });
        return undefined;
      }
      const errorMessage = compactionErrorMessage(error, "compaction failed");
      end({ status: "failed", reason: `Auto-compaction failed: ${errorMessage}` });
      if (!(error instanceof CheckpointSummaryError) || error.hasRequestFailure) {
        options.onError?.(error);
      }
      return undefined;
    } finally {
      if (this.autoCompactionAbortController === abortController) {
        this.autoCompactionAbortController = undefined;
      }
    }
  }

  private modelWindowRequestBudget(
    transport?: CompactionTransportBudget,
  ): CompactionRequestBudget | undefined {
    const modelWindow = this.model && checkpointContextWindow(this.model);
    const contextWindow = Math.min(
      modelWindow ?? Number.POSITIVE_INFINITY,
      transport?.contextWindow ?? Number.POSITIVE_INFINITY,
    );
    if (!Number.isFinite(contextWindow)) {
      return undefined;
    }
    const reserveTokens = this.settingsManager.getCompactionReserveTokens();
    return createCompactionRequestBudget({
      contextWindow,
      outputClamp: transport?.outputClamp,
      additionalInputTokens: transport?.additionalInputTokens,
      replyTokens: transport?.replyTokens,
      reserveTokens:
        transport === undefined
          ? reserveTokens
          : resolveEffectiveCompactionReserveTokens({
              contextTokenBudget: contextWindow,
              reserveTokens,
            }),
      systemPrompt: this.agent.state.systemPrompt,
      tools: this.agent.state.tools,
    });
  }

  get autoCompactionEnabled(): boolean {
    return this.settingsManager.getCompactionEnabled();
  }
}
