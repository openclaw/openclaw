import { hasMutableModelPayloadHook } from "@openclaw/ai/internal/model-request-body";
import { isToolChoiceCacheNeutral, resolveCompactionThreshold } from "@openclaw/ai/internal/shared";
import { resolveCompletionTokenReservation } from "@openclaw/ai/transports";
import { hasRuntimeContextMarker, type Context, type Model } from "@openclaw/llm-core";
import { redactIdentifier } from "@openclaw/normalization-core/node-crypto";
import { compactionSummaryMaxTokens } from "../../../../packages/agent-core/src/harness/compaction/summary-checkpoint-prompt.js";
import { IMAGE_OMISSION_CUSTOM_TYPE } from "../../../../packages/agent-core/src/harness/session/image-omission.js";
import { consumeAgentCoreStream } from "../../../../packages/agent-core/src/runtime-deps.js";
import { captureSessionModelContextView } from "../../../config/sessions/session-model-context-view.js";
import { readActiveTranscriptEntryAnchorAsync } from "../../../config/sessions/session-transcript-anchor-read.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../../../config/sessions/transcript-write-context-store.js";
import type { ContextEngine } from "../../../context-engine/types.js";
import { racePromiseWithAbortSignal } from "../../../infra/abort-signal.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { getGlobalHookRunner } from "../../../plugins/hook-runner-global.js";
import type { ProviderPlugin } from "../../../plugins/provider-plugin.types.js";
import { runOutsidePluginRuntimeGenerationScope } from "../../../plugins/runtime/generation-scope.js";
import { getGatewayRestartDrainSignal } from "../../../process/gateway-work-admission.js";
import { CONTEXT_OVERFLOW_ERROR_MESSAGE } from "../../../shared/assistant-error-format.js";
import { runOutsideAsyncWorkScope } from "../../../shared/async-work-scope.js";
import { HISTORY_SUMMARY_FAILED_MESSAGE } from "../../../shared/run-failure-notice.js";
import {
  deferBoundaryMaintenanceOnce,
  isEngineCompactionDeclined,
  claimSwitchSummary,
  endHeldSummaryWait,
  skipsHeldSummary,
} from "../../context-pressure.js";
import { classifyFailoverSignal } from "../../failover/classify.js";
import { isLikelyContextOverflowError } from "../../failover/context-overflow.js";
import type { FailoverError } from "../../failover/error.js";
import type { ModelSwitch } from "../../harness/context-handoff.js";
import { runOutsidePreparedModelRuntimePluginGenerationScope } from "../../prepared-model-runtime-generation-scope.js";
import {
  coversCompactionTrigger,
  isIdleSummaryDisabled,
  matchesIdleCompactionHistory,
  readsForeignIdleSummary,
  resolveEarlySummaryLead,
  resolveIdleCompactionSource,
} from "../../prompt-cache-idle-compaction.js";
import { appliedIdleSummary } from "../../prompt-cache-idle-summary-store.js";
import {
  promptCacheKeepWarmCandidateKey,
  promptCacheKeepWarmState,
  type PromptCacheIdleCompaction,
  type ServedRoute,
} from "../../prompt-cache-keep-warm-candidates.js";
import type { StreamFn } from "../../runtime/index.js";
import type { WarmCheckpointSummary } from "../../sessions/agent-session-compaction.js";
import {
  agentSessionAnnounceCompaction,
  type AnnouncedCompaction,
  agentSessionRunWarmCompaction,
  agentSessionRecoverPreparedCompaction,
} from "../../sessions/agent-session-types.js";
import type { AgentSession } from "../../sessions/agent-session.js";
import {
  CHECKPOINT_BUDGET_TOKENS,
  CheckpointFitError,
} from "../../sessions/compaction/checkpoint.js";
import type { CompactionTransportBudget } from "../../sessions/compaction/preparation.types.js";
import {
  readCompactionOutputLimit,
  requiredReplyTokens,
} from "../../sessions/compaction/request-budget.js";
import {
  SAFETY_MARGIN,
  createFreshLlmBoundaryTokenEstimator,
  estimateVariableRequestTokens,
  type FixedRequestTokenPressure,
} from "../../sessions/context-token-pressure.js";
import { countImageBytes } from "../../sessions/image-omission.js";
import {
  sessionManagerReadTranscriptBranch,
  sessionManagerReadTranscriptEntry,
} from "../../sessions/session-manager-view-types.js";
import { recordSessionModelUsage } from "../../sessions/session-model-usage.js";
import { COMPACTION_ATTEMPT_CUSTOM_TYPE } from "../../usage.js";
import type { UtilityCheckpointWriter } from "../../utility-checkpoint.types.js";
import { resolveReplayCacheLifetimeMs } from "../cache-ttl.js";
import { ACCOUNT_FAILURES, resolveCompactionFailoverError } from "../compact-reasons.js";
import type { runCompactionHooks, runPostCompactionSideEffects } from "../compaction-hooks.js";
import { log } from "../logger.js";
import { takePreparedSummary } from "../prepared-summary.js";
import type { MeasuredRequestContext } from "../prompt-cache-request-observer.js";
import { getProviderPromptState } from "../provider-prompt-state.js";
import type { RejectedPrompt, SummaryHandOff } from "./internal-params.js";
import { runCompactionMemoryCheckpoint } from "./memory-checkpoint.js";
import { fitOverWindowContext } from "./over-window-context.js";
import {
  estimateProjectedRequestTokenPressure,
  estimateToolSchemaTokenPressure,
  resolveProjectedRequestPressure,
  shouldPreemptivelyCompactBeforePrompt,
  type LlmBoundaryTokenPressure,
} from "./preemptive-compaction.js";
import { readAttachedImageBytes } from "./prompt-image-decisions.js";
import { RequestBoundaryCompactedSignal } from "./request-boundary-signal.js";
import { resolveEmbeddedSessionContextLimits } from "./session-context-limits.js";

const MIN_CACHED_SUMMARY_REPLY_TOKENS = 2 * CHECKPOINT_BUDGET_TOKENS;

export function createEngineRequestedCompactionBoundary(params: {
  session: AgentSession;
  runId?: string;
  contextTokenBudget: number;
  isToolBoundarySafe?: () => boolean;
  compactionRequested: () => boolean;
  onRequested: () => void;
}) {
  return async (
    _streamFn: unknown,
    model: Model,
    context: Context,
    _options?: unknown,
    requestAnchor?: MeasuredRequestContext,
    fixedTokenPressure?: FixedRequestTokenPressure,
    projectedPressure?: LlmBoundaryTokenPressure,
  ): Promise<void> => {
    if (
      params.compactionRequested() &&
      !isEngineCompactionDeclined(params.runId) &&
      params.session.agent.state.messages.findLast((message) => !hasRuntimeContextMarker(message))
        ?.role === "toolResult" &&
      params.session.agent.state.pendingToolCalls.size === 0 &&
      params.isToolBoundarySafe?.()
    ) {
      params.onRequested();
      throw new RequestBoundaryCompactedSignal();
    }
    const { estimatedPromptTokens } =
      projectedPressure ??
      estimateProjectedRequestTokenPressure({
        context,
        model,
        previousRequest: requestAnchor,
        fixedTokenPressure,
      });
    const window = model.contextWindow ?? params.contextTokenBudget;
    if (estimatedPromptTokens > window) {
      throw new Error(
        `Context overflow: prompt is too long: ${estimatedPromptTokens} tokens > ` +
          `${window} maximum (context engine view refused before sending)`,
      );
    }
  };
}

export function createRequestBoundaryCompaction(params: {
  session: AgentSession;
  contextTokenBudget: number;
  reserveTokens: number;
  clientHistoryTokens?: number;
  engineRequest?: {
    owner: Pick<ContextEngine, "info">;
    compactionRequested: () => boolean;
    onRequested: () => void;
  };
  maxOutputTokens?: number;
  resolveOutputTokens?: ProviderPlugin["resolveRequestOutputTokens"];
  runId?: string;
  isToolBoundarySafe?: () => boolean;
  imageSessionKey?: string;
  /**
   * The request history is a switch view of the branch: the warm request lacks history the
   * cut would replace, so only the full-source cold summary may commit.
   */
  projectedHistory?: boolean;
  modelSwitch?: ModelSwitch & { previousAvailable: boolean };
  shortenedHistory?: boolean;
  /** No later turn reads this history, so a summary is worth its wait only when the request needs it. */
  discardsHistory?: boolean;
  savesNotesAfterTurn?: boolean;
  promptCacheTtl?: unknown;
  timeoutMs: number;
  turnSignal?: AbortSignal;
  savesNotes?: () => boolean;
  /** Summarizes a cold return that has no prepared summary, without this model. */
  createLateSummaryWriter?: () => Promise<UtilityCheckpointWriter | undefined>;
  authProfileId?: string;
  assertActive: () => void;
  withTranscriptWrite: <T>(write: () => Promise<T>) => Promise<T>;
  onCompacted: () => void;
  onHistoryOmitted?: () => Promise<void>;
  onFallbackRequested?: (failure: FailoverError) => void;
  summaryHandOff?: SummaryHandOff;
  rejectedPrompt?: RejectedPrompt;
  beforeBoundaryCompaction?: (route?: ServedRoute, reuseChatPrompt?: boolean) => Promise<string>;
  holdCompactionReadiness?: () => (() => void) | undefined;
  hookContext?: Pick<
    Parameters<typeof runCompactionHooks>[0],
    | "sessionId"
    | "sessionKey"
    | "sessionAgentId"
    | "workspaceDir"
    | "messageProvider"
    | "hookRunner"
    | "onHookMessages"
  >;
  postCompaction?: Omit<Parameters<typeof runPostCompactionSideEffects>[0], "assertActive">;
}): (
  streamFn: (
    ...args: [...Parameters<StreamFn>, extendsRequest?: MeasuredRequestContext]
  ) => ReturnType<StreamFn>,
  model: Model,
  context: Context,
  options: Parameters<StreamFn>[2],
  requestAnchor?: MeasuredRequestContext,
  fixedTokenPressure?: FixedRequestTokenPressure,
  projectedPressure?: LlmBoundaryTokenPressure,
  assembledView?: ReturnType<typeof captureSessionModelContextView>,
) => Promise<Context | void> {
  const { summaryHandOff, rejectedPrompt } = params;
  let retryingHandOff = summaryHandOff !== undefined && "retrying" in summaryHandOff;
  let handedOffFailure =
    summaryHandOff !== undefined && "failed" in summaryHandOff ? summaryHandOff.failed : undefined;
  let failed = handedOffFailure !== undefined || rejectedPrompt !== undefined;
  let earlySummaryStarted = false;
  let guardSummaryFailed = failed;
  let overWindowSummaryFailed = rejectedPrompt !== undefined;
  let liveHistoryDropped = false;
  let omissionReported = false;
  let pendingSwitch = params.modelSwitch;
  const onFallbackRequested = failed ? undefined : params.onFallbackRequested;
  const engineBoundary =
    params.engineRequest &&
    createEngineRequestedCompactionBoundary({ ...params, ...params.engineRequest });
  return async (
    streamFn,
    model,
    context,
    options,
    requestAnchor,
    fixedTokenPressure,
    projectedPressure,
    assembledView,
  ) => {
    if (engineBoundary && params.engineRequest?.owner.info.ownsCompaction) {
      return engineBoundary(
        streamFn,
        model,
        context,
        options,
        requestAnchor,
        fixedTokenPressure,
        projectedPressure,
      );
    }
    if (params.session.isCompacting) {
      return undefined;
    }
    let releaseReadiness: (() => void) | undefined;
    using readiness = {
      hold() {
        releaseReadiness ??= params.holdCompactionReadiness?.();
      },
      [Symbol.dispose]() {
        releaseReadiness?.();
      },
    };
    const requestOptions = { ...options, authProfileId: params.authProfileId };
    const historyLimits = resolveEmbeddedSessionContextLimits({
      contextTokenBudget: params.contextTokenBudget,
    });
    const storedPressure = params.session.sessionManager.getHistoryGuardPressure(historyLimits);
    const historyGuard = {
      ...storedPressure,
      shouldCompact:
        storedPressure.shouldCompact &&
        !params.session.sessionManager.isHistoryGuardFilledByUnreadImages(historyLimits),
    };
    liveHistoryDropped ||= historyGuard.historyDropped;
    const assertActive = () => {
      requestOptions.signal?.throwIfAborted();
      params.assertActive();
    };
    assertActive();
    const budget = {
      fixedTokenPressure,
      contextTokenBudget: params.contextTokenBudget,
      reserveTokens: params.reserveTokens,
      model,
    };
    const outgoing = resolveProjectedRequestPressure({
      ...budget,
      context,
      previousRequest: requestAnchor,
      projectedPressure,
    });
    const priceTextReplay =
      !requestAnchor &&
      params.session.messages[0]?.role === "compactionSummary" &&
      outgoing.pressureSource === "transcript_estimate";
    const preflight =
      requestAnchor || priceTextReplay
        ? undefined
        : shouldPreemptivelyCompactBeforePrompt({
            ...budget,
            route: model,
            messages: context.messages,
            systemPrompt: context.systemPrompt,
            prompt: "",
            toolSchemaTokens: fixedTokenPressure
              ? Math.ceil(fixedTokenPressure.toolTokens * SAFETY_MARGIN)
              : estimateToolSchemaTokenPressure(context.tools),
          });
    const maintenance = preflight ?? outgoing;
    const contextTokens = Math.min(
      params.contextTokenBudget,
      model.contextWindow ?? params.contextTokenBudget,
    );
    const softTriggerTokens = Math.min(
      outgoing.promptBudgetBeforeReserve,
      Math.max(
        1,
        resolveCompactionThreshold({ contextWindowTokens: contextTokens, reserveTokensFloor: 0 }),
      ),
    );
    const conservativeInputTokens = Math.max(
      outgoing.estimatedPromptTokens,
      priceTextReplay
        ? Math.ceil(outgoing.estimatedPromptTokens * SAFETY_MARGIN)
        : maintenance.estimatedPromptTokens,
    );
    const { agentId, sessionKey } = params.postCompaction ?? {};
    const idleKey =
      agentId && sessionKey ? promptCacheKeepWarmCandidateKey(agentId, sessionKey) : undefined;
    if (
      idleKey &&
      !isIdleSummaryDisabled(params.postCompaction?.config) &&
      params.session.sessionManager.isNearHistoryGuard(historyLimits)
    ) {
      promptCacheKeepWarmState.nearHistoryGuard.add(idleKey);
    } else if (idleKey) {
      promptCacheKeepWarmState.nearHistoryGuard.delete(idleKey);
    }
    const guardDroppedHistory = historyGuard.shouldCompact && historyGuard.historyDropped;
    const continueFromChangedHistory: (active: boolean) => never = (active) => {
      readiness.hold();
      if (params.runId && active) {
        getProviderPromptState(params.runId).persistentReasoning?.recordCompaction(
          context.messages,
        );
      }
      params.onCompacted();
      throw new RequestBoundaryCompactedSignal();
    };
    const { imageSessionKey } = params;
    const imageOmissions =
      !rejectedPrompt &&
      conservativeInputTokens < softTriggerTokens &&
      params.session.agent.state.pendingToolCalls.size === 0 &&
      params.isToolBoundarySafe?.() === true
        ? ((historyGuard.shouldCompact
            ? params.session.sessionManager.planHistoryGuardImageOmissions(historyLimits)
            : undefined) ??
          (imageSessionKey
            ? params.session.sessionManager.planRequestImageOmissions(
                historyLimits,
                context.messages.reduce((bytes, message) => bytes + countImageBytes(message), 0),
                (message) =>
                  message.role === "user" ? readAttachedImageBytes(imageSessionKey, message) : 0,
              )
            : undefined))
        : undefined;
    if (imageOmissions) {
      await params.withTranscriptWrite(() =>
        params.session.sessionManager.appendCustomEntryAsync(IMAGE_OMISSION_CUSTOM_TYPE, {
          omissions: imageOmissions,
        }),
      );
      assertActive();
      log.info("Left earlier images out of the model history instead of compacting", {
        ...(sessionKey ? { sessionKeyHash: redactIdentifier(sessionKey) } : {}),
        messages: imageOmissions.length,
        savedBytes: imageOmissions.reduce((total, { savedBytes }) => total + savedBytes, 0),
      });
      continueFromChangedHistory(true);
    }
    const finishCompaction = async (
      compacted: { result: PromptCacheIdleCompaction["result"]; tokensAfter: number },
      idle: PromptCacheIdleCompaction | undefined,
      active: boolean,
      owesNotes = idle?.notesDue === true,
    ) => {
      if (idleKey && owesNotes) {
        promptCacheKeepWarmState.owedNotes.add(idleKey);
        const held =
          idle ??
          promptCacheKeepWarmState.held.get(
            idleKey,
            params.session.sessionManager.getSessionTarget(),
          );
        if (held) {
          promptCacheKeepWarmState.held.discard(idleKey, held, true);
        }
      }
      if (idle) {
        if (idleKey) {
          promptCacheKeepWarmState.held.discard(idleKey, idle);
        }
        log.info(active ? "Early compaction summary applied" : "Idle compaction applied", {
          precomputed: true,
          ...(sessionKey ? { sessionKeyHash: redactIdentifier(sessionKey) } : {}),
          tokensBefore: compacted.result.tokensBefore,
          tokensAfter: compacted.tokensAfter,
          summaryAgeMs: Date.now() - idle.endedAt,
        });
      }
      if (params.postCompaction) {
        const { runPostCompactionSideEffects } = await import("../compaction-hooks.js");
        await runPostCompactionSideEffects({ ...params.postCompaction, assertActive });
      }
      if (params.hookContext) {
        const { runCompactionHooks } = await import("../compaction-hooks.js");
        await runCompactionHooks({
          ...params.hookContext,
          assertActive,
          phase: "after",
          messageCountAfter: params.session.agent.state.messages.length,
          tokensAfter: compacted.tokensAfter,
          compactedCount: context.messages.length,
          tokensBefore: compacted.result.tokensBefore,
          firstKeptEntryId: compacted.result.firstKeptEntryId,
          summaryLength: compacted.result.summary.length,
          sessionFile: params.session.sessionFile ?? "",
        });
      }
      continueFromChangedHistory(active);
    };
    const readLastReplyAnchor = async () => {
      const target = params.session.sessionManager.getSessionTarget();
      const reply = params.session.sessionManager[sessionManagerReadTranscriptBranch]().findLast(
        (entry) => entry.type === "message" && entry.message.role !== "user",
      );
      if (!target?.storePath || !reply) {
        return undefined;
      }
      const anchor = await readActiveTranscriptEntryAnchorAsync(
        { ...target, entryId: reply.id },
        requestOptions.signal,
      );
      if (!anchor) {
        throw new Error("The last reply is no longer in the active transcript.");
      }
      return anchor;
    };
    const ignoreFailedRead = (error: unknown): undefined => {
      assertActive();
      log.warn(`Compacting without a lookup for memory notes: ${formatErrorMessage(error)}`);
    };
    const readSavedNotes = async (
      source: NonNullable<Awaited<ReturnType<typeof readLastReplyAnchor>>>,
    ) => {
      const { readCycleMemoryFlush, replacesUnsavedMessages } =
        await import("../../../auto-reply/reply/memory-flush-cycle.js");
      const flush = await readCycleMemoryFlush({
        ...source,
        abortSignal: requestOptions.signal,
      }).catch(ignoreFailedRead);
      const through = flush?.through;
      return {
        settled: flush !== undefined && through === undefined,
        cover: ({ firstKeptEntryId }: PromptCacheIdleCompaction["result"]) =>
          through !== undefined &&
          !replacesUnsavedMessages(
            params.session.sessionManager[sessionManagerReadTranscriptBranch](),
            through,
            firstKeptEntryId,
          ),
      };
    };
    const leavesReplyRoom = () =>
      promptTokens + (requiredReplyTokens(window, transport) ?? 0) <=
      Math.min(contextTokens, window);
    const readOwedNotes = async (
      idle: PromptCacheIdleCompaction | undefined,
      replaced: Awaited<ReturnType<typeof readLastReplyAnchor>>,
    ) => {
      if (idle ? !idle.notesDue : !replaced && !params.beforeBoundaryCompaction) {
        return undefined;
      }
      const source =
        params.savesNotesAfterTurn === false
          ? undefined
          : (idle?.source ?? replaced ?? (await readLastReplyAnchor().catch(ignoreFailedRead)));
      if (!source) {
        if (!idle || !(await readSavedNotes(idle.source)).cover(idle.result)) {
          await runBoundaryMemoryCheckpoint();
        }
        return undefined;
      }
      const saved = await readSavedNotes(source);
      if (saved.settled) {
        return undefined;
      }
      const endedAt = Date.now();
      const fits = leavesReplyRoom();
      const lifetimeMs =
        replaced || !fits
          ? undefined
          : resolveReplayCacheLifetimeMs({
              model,
              route: { provider: model.provider, model: model.id },
              history: params.session.messages,
              retention: requestOptions.cacheRetention,
              promptCacheTtl: params.promptCacheTtl,
            });
      return (result: PromptCacheIdleCompaction["result"]) => {
        if (saved.cover(result)) {
          if (idle) {
            delete idle.notesDue;
          }
          return undefined;
        }
        return appliedIdleSummary({
          route: { provider: model.provider, model: model.id },
          expiresAt: endedAt + (lifetimeMs ?? 0),
          endedAt,
          ...idle,
          ...(fits ? {} : { expiresAt: endedAt }),
          source,
          result,
          notesDue: true,
        });
      };
    };
    let startAnnounced = false;
    const compactionReason = historyGuard.shouldCompact ? "history_guard" : "threshold";
    const compact = async (
      summary: WarmCheckpointSummary | undefined,
      source: {
        precomputed?: PromptCacheIdleCompaction;
        writer?: UtilityCheckpointWriter;
        replaced?: Awaited<ReturnType<typeof readLastReplyAnchor>>;
        tokensBefore?: number;
        announced?: AnnouncedCompaction;
        transport?: CompactionTransportBudget;
        onExtensionCancel?: () => void;
      },
    ): Promise<Error | undefined> => {
      readiness.hold();
      const idle = source.precomputed;
      let compactionError: Error | undefined;
      const announce = !startAnnounced && !retryingHandOff;
      startAnnounced = true;
      retryingHandOff = false;
      if (params.hookContext && announce) {
        const { runCompactionHooks } = await import("../compaction-hooks.js");
        await runCompactionHooks({
          ...params.hookContext,
          assertActive,
          phase: "before",
          metrics: {
            messageCountOriginal: context.messages.length,
            messageCountBefore: context.messages.length,
            tokenCountOriginal: outgoing.estimatedPromptTokens,
            tokenCountBefore: outgoing.estimatedPromptTokens,
          },
        });
      }
      const { replaced, ...checkpointSource } = source;
      const readMarker = await readOwedNotes(idle, replaced);
      assertActive();
      let owesNotes = false;
      const compacted = await params.session[agentSessionRunWarmCompaction](summary, {
        timeoutMs: params.timeoutMs,
        hooksHandled: Boolean(params.hookContext),
        reason: compactionReason,
        ...(historyGuard.shouldCompact && !idle
          ? {
              historyGuardLimits:
                params.session.sessionManager.getHistoryGuardLimits(historyLimits),
            }
          : {}),
        onError: (error) => {
          compactionError = error instanceof Error ? error : new Error(formatErrorMessage(error));
        },
        ...checkpointSource,
        owedNotes: (result) => {
          const marker = readMarker?.(result);
          owesNotes = marker !== undefined;
          return marker;
        },
        lastingFacts: readMarker !== undefined && params.savesNotes?.() === true,
      });
      assertActive();
      if (!compacted) {
        return compactionError;
      }
      await finishCompaction(
        compacted,
        idle,
        !idle || source.tokensBefore !== undefined,
        owesNotes,
      );
      return undefined;
    };
    let memoryCheckpointed = false;
    const runBoundaryMemoryCheckpoint = async (route?: ServedRoute): Promise<boolean> => {
      readiness.hold();
      const checkpoint = params.beforeBoundaryCompaction;
      if (!checkpoint || memoryCheckpointed) {
        return false;
      }
      memoryCheckpointed = true;
      const fits = route !== undefined || leavesReplyRoom();
      const outcome = await runCompactionMemoryCheckpoint({
        checkpoint: () => runWithoutOwnedSessionTranscriptWrites(() => checkpoint(route, fits)),
        assertActive,
      });
      return outcome !== "failed" && outcome !== "exhausted";
    };
    const manager = params.session.sessionManager;
    const settleRunningSummary = async (): Promise<AnnouncedCompaction | undefined> => {
      const running = idleKey ? promptCacheKeepWarmState.summaries.get(idleKey) : undefined;
      if (
        running &&
        running.route.provider === model.provider &&
        running.route.model === model.id
      ) {
        if (
          running.sent &&
          (historyGuard.shouldCompact
            ? manager.fitsHistoryGuardFrom(running.sent.firstKeptEntryId, historyLimits)
            : coversCompactionTrigger(running.sent.tokensBefore, softTriggerTokens)) &&
          manager[sessionManagerReadTranscriptEntry](running.sent.throughEntryId) &&
          !isIdleSummaryDisabled(params.postCompaction?.config)
        ) {
          const waitedFrom = Date.now();
          const announced = params.session[agentSessionAnnounceCompaction](
            Boolean(params.hookContext),
            compactionReason,
          );
          let settled = false;
          running.awaited = true;
          try {
            while (running.sent && !settled) {
              settled = await racePromiseWithAbortSignal(
                Promise.race([running.done.then(() => true), running.sent.ended.then(() => false)]),
                requestOptions.signal,
              );
              assertActive();
            }
          } catch (error) {
            announced[Symbol.dispose]();
            throw error;
          }
          // A rewrite can queue behind another chat's summary, so this request writes its own.
          if (!settled) {
            running.cancel();
          }
          log.info("Waited for the early compaction summary", {
            sessionKeyHash: redactIdentifier(sessionKey),
            waitMs: Date.now() - waitedFrom,
          });
          return announced;
        }
        running.cancel();
      }
      return undefined;
    };
    let heldSummaryTried = false;
    let vetoed = false;
    const applyHeldSummary = async (
      active: boolean,
      transport?: CompactionTransportBudget,
      announced?: AnnouncedCompaction,
      previousRoute?: ModelSwitch["previous"],
    ) => {
      const idle = idleKey
        ? promptCacheKeepWarmState.held.get(idleKey, manager.getSessionTarget())
        : undefined;
      if (idleKey && idle && !vetoed) {
        const requestView = captureSessionModelContextView(manager);
        const isAssembledHistoryCurrent = () =>
          assembledView?.isCurrent(manager, (id) => {
            const entry = manager[sessionManagerReadTranscriptEntry](id);
            return entry?.type === "custom" &&
              (entry.customType === "openclaw.system-prompt" ||
                entry.customType === "openclaw.cache-ttl" ||
                entry.customType === COMPACTION_ATTEMPT_CUSTOM_TYPE)
              ? entry.parentId
              : undefined;
          });
        let source: Awaited<ReturnType<typeof resolveIdleCompactionSource>>;
        const matchesHistory = (laterReplies = true) =>
          matchesIdleCompactionHistory(
            idle,
            source,
            manager,
            manager[sessionManagerReadTranscriptBranch](),
            laterReplies,
          );
        const discard = () => {
          promptCacheKeepWarmState.held.discard(idleKey, idle);
        };
        const checkRequest = () => {
          assertActive();
          if (!requestView.isCurrent(manager) || isAssembledHistoryCurrent() === false) {
            if (!matchesHistory()) {
              discard();
            }
            params.onCompacted();
            throw new RequestBoundaryCompactedSignal();
          }
        };
        const readSourceAndCheckRequest = async (justReloaded = false) => {
          const lookup = resolveIdleCompactionSource(idle, manager, requestOptions.signal);
          if (lookup instanceof Promise) {
            source = await lookup;
            checkRequest();
          } else {
            source = lookup;
          }
          if (
            (lookup instanceof Promise || (!justReloaded && !matchesHistory())) &&
            manager.getSessionTarget()
          ) {
            await manager.reloadPersistedTranscriptAsync(requestOptions.signal);
          }
          checkRequest();
        };
        const reconcile = async () => {
          await manager.reloadPersistedTranscriptAsync(requestOptions.signal);
          if (idle.pendingAppend) {
            assertActive();
            const recovered = await params.session[agentSessionRecoverPreparedCompaction](
              idle,
              Boolean(params.hookContext),
              requestOptions.signal,
            );
            assertActive();
            if (recovered) {
              await finishCompaction(recovered, idle, !recovered.idle);
            }
          }
          await readSourceAndCheckRequest(true);
          if (!matchesHistory()) {
            discard();
          }
        };
        if (idle.applicationAttempted) {
          await reconcile();
        }
        const otherModel = previousRoute
          ? previousRoute.provider !== idle.route.provider ||
            previousRoute.model !== idle.route.model
          : model.provider !== idle.route.provider || model.id !== idle.route.model;
        const disabled = isIdleSummaryDisabled(params.postCompaction?.config);
        const guardNeedsNewSummary =
          guardDroppedHistory ||
          (historyGuard.shouldCompact &&
            !manager.fitsHistoryGuardFrom(idle.result.firstKeptEntryId, historyLimits));
        // The summary is plain text: any auth profile on the same model can apply it.
        const ineligible = otherModel || disabled || guardNeedsNewSummary;
        const boundarySafe = params.isToolBoundarySafe?.() === true;
        const covers =
          previousRoute !== undefined ||
          historyGuard.shouldCompact ||
          coversCompactionTrigger(idle.result.tokensBefore, softTriggerTokens);
        const mayApply =
          !ineligible &&
          boundarySafe &&
          (active ? covers : Date.now() > idle.expiresAt && !skipsHeldSummary(params.runId));
        if (mayApply && !idle.applicationAttempted) {
          await readSourceAndCheckRequest();
        } else if (!ineligible) {
          source = await resolveIdleCompactionSource(idle, manager, requestOptions.signal);
          assertActive();
        }
        const stale = ineligible || !matchesHistory();
        const applies = mayApply && !stale && (active || matchesHistory(false));
        if (!applies) {
          checkRequest();
          // Another model's summary stays for its switch view unless settings turned idle
          // summaries off.
          const readable =
            otherModel &&
            !disabled &&
            (await readsForeignIdleSummary(idle, manager, requestOptions.signal));
          assertActive();
          if (!readable && stale) {
            discard();
            const reason = guardNeedsNewSummary
              ? "history guard requires compaction"
              : "the history or route changed";
            log.info(`Discarded the idle summary for ${redactIdentifier(sessionKey)}: ${reason}`);
          }
        } else if (
          promptCacheKeepWarmState.held.get(idleKey, manager.getSessionTarget()) === idle
        ) {
          if (
            idle.notesDue &&
            previousRoute &&
            !(await readSavedNotes(idle.source)).cover(idle.result) &&
            (await runBoundaryMemoryCheckpoint(
              params.modelSwitch?.previousAvailable ? previousRoute : undefined,
            ))
          ) {
            delete idle.notesDue;
          }
          heldSummaryTried = true;
          const unapplied = await compact(undefined, {
            precomputed: idle,
            transport,
            announced,
            onExtensionCancel: () => {
              vetoed = true;
            },
            ...(active ? { tokensBefore: outgoing.estimatedPromptTokens } : {}),
          });
          log.info(
            `Prepared summary not applied for ${redactIdentifier(sessionKey)}: ${unapplied?.message ?? "nothing was committed"}`,
          );
          if (unapplied instanceof CheckpointFitError) {
            discard();
          } else if (!unapplied || idle.applicationAttempted) {
            await reconcile();
          }
        }
      }
    };
    const limit = await params.resolveOutputTokens?.(model, {
      maxTokens: options?.maxTokens ?? params.maxOutputTokens,
      reasoning: options?.reasoning,
      thinkingBudgets: options?.thinkingBudgets,
      hasTools: Boolean(context.tools?.length),
      responseFormat: options?.responseFormat,
    });
    assertActive();
    const transport = readCompactionOutputLimit(limit);
    const {
      contextWindow,
      replyTokens: transportOutputTokens,
      omitsResponseFormat,
      additionalInputTokens,
    } = transport;
    const window = Math.min(
      model.contextWindow ?? params.contextTokenBudget,
      contextWindow ?? Number.POSITIVE_INFINITY,
      rejectedPrompt?.contextWindow ?? Number.POSITIVE_INFINITY,
    );
    // Provider usage covers the fixed input, including hosted tools. Only an
    // estimate from local messages still needs their declaration added here.
    const unmeasuredInput =
      outgoing.pressureSource === "provider_context_usage" ? 0 : additionalInputTokens;
    const promptTokens = Math.max(
      outgoing.estimatedPromptTokens + unmeasuredInput,
      rejectedPrompt?.tokens ?? 0,
    );
    // A hook can replace the cap before transmission. Do not reject a possible
    // retry or assume a proxy will clamp the resulting, unverified request.
    const summaryOutputMutable = getGlobalHookRunner()?.hasHooks("before_model_request");
    const mutable = hasMutableModelPayloadHook(options?.onPayload) || summaryOutputMutable;
    const transportBudget =
      contextWindow === undefined && transportOutputTokens === undefined && !additionalInputTokens
        ? undefined
        : {
            contextWindow: window,
            replyTokens: mutable ? undefined : transportOutputTokens,
            outputClamp: transport.outputClamp,
            additionalInputTokens,
            summaryOutputMutable,
            resolveOutputTokens: params.resolveOutputTokens,
          };
    const switched = pendingSwitch;
    pendingSwitch = undefined;
    const summaryOwner = manager.getSessionTarget();
    if (
      switched &&
      agentId &&
      sessionKey &&
      summaryOwner?.storePath &&
      !historyGuard.shouldCompact &&
      params.isToolBoundarySafe?.() === true &&
      conservativeInputTokens >= softTriggerTokens
    ) {
      let announced: AnnouncedCompaction | undefined;
      try {
        if (switched.previousAvailable && claimSwitchSummary(params.runId)) {
          await takePreparedSummary(
            {
              candidate: { agentId, sessionKey, storePath: summaryOwner.storePath },
              route: { provider: switched.previous.provider, model: switched.previous.model },
              signal: requestOptions.signal ?? new AbortController().signal,
              timeoutMs: params.timeoutMs,
              onProgress: () => {
                announced ??= params.session[agentSessionAnnounceCompaction](
                  Boolean(params.hookContext),
                );
              },
            },
            {
              authProfileId: switched.previous.authProfileId,
              previous: switched.previous,
              openForUsage: async () => manager,
            },
          );
          assertActive();
        }
        await applyHeldSummary(true, transportBudget, announced, switched.previous);
      } finally {
        announced?.[Symbol.dispose]();
      }
    }
    await applyHeldSummary(false, transportBudget);
    // The history was left whole for a held summary. Whatever kept it from applying, sending that
    // history would pay for all of it again, so the request is rebuilt as a bounded view. A summary
    // that is still valid stays held for a later compaction.
    if (endHeldSummaryWait(params.runId)) {
      if (
        !vetoed &&
        !(
          heldSummaryTried &&
          idleKey &&
          promptCacheKeepWarmState.held.get(idleKey, manager.getSessionTarget())
        ) &&
        params.session.agent.state.pendingToolCalls.size === 0 &&
        params.isToolBoundarySafe?.() === true
      ) {
        let failure: unknown;
        const prepareLateSummary = async () => {
          const writer = await params.createLateSummaryWriter?.();
          return writer && { writer, replaced: await readLastReplyAnchor() };
        };
        const late = await prepareLateSummary().catch((error: unknown) => {
          failure = error;
          return undefined;
        });
        assertActive();
        if (late) {
          failure = await compact(undefined, { ...late, transport: transportBudget });
        }
        if (late || failure) {
          log.warn(
            `The utility model did not summarize a cold return for ${redactIdentifier(sessionKey)}: ${failure ? formatErrorMessage(failure) : "nothing was committed"}`,
          );
        }
      }
      log.info(
        `Rebuilding a cold return without its idle summary for ${redactIdentifier(sessionKey)}`,
      );
      params.onCompacted();
      throw new RequestBoundaryCompactedSignal();
    }
    const overWindow = promptTokens > window;
    const afterToolResult =
      context.messages.findLast((message) => !hasRuntimeContextMarker(message))?.role ===
      "toolResult";
    const omitted = afterToolResult ? (params.clientHistoryTokens ?? 0) : 0;
    const retryInputTokens =
      conservativeInputTokens +
      (maintenance.pressureSource === "transcript_estimate"
        ? Math.ceil(omitted * SAFETY_MARGIN)
        : omitted);
    if (!historyGuard.shouldCompact && !overWindow && retryInputTokens < softTriggerTokens) {
      const storePath = manager.getSessionTarget()?.storePath;
      if (
        !earlySummaryStarted &&
        !params.discardsHistory &&
        afterToolResult &&
        params.isToolBoundarySafe?.() === true &&
        agentId &&
        sessionKey &&
        idleKey &&
        storePath &&
        (promptCacheKeepWarmState.nearHistoryGuard.has(idleKey) ||
          retryInputTokens >= softTriggerTokens - resolveEarlySummaryLead(contextTokens))
      ) {
        const signals = [getGatewayRestartDrainSignal(), params.turnSignal];
        runWithoutOwnedSessionTranscriptWrites(() =>
          runOutsidePreparedModelRuntimePluginGenerationScope(() =>
            runOutsidePluginRuntimeGenerationScope(() =>
              runOutsideAsyncWorkScope(async () => {
                const { startEarlySummary } = await import("../../prompt-cache-keep-warm.js");
                await startEarlySummary(
                  { agentId, sessionKey, storePath },
                  AbortSignal.any(signals.filter((signal) => signal !== undefined)),
                  undefined,
                  {
                    promptTokens: retryInputTokens,
                    contextWindow: contextTokens,
                    onStarted: () => {
                      earlySummaryStarted = true;
                    },
                  },
                );
              }),
            ),
          ),
        ).catch((error: unknown) => {
          log.warn(`Early compaction summary failed: ${formatErrorMessage(error)}`);
        });
      }
      return undefined;
    }
    if (
      !historyGuard.shouldCompact &&
      !afterToolResult &&
      !requestAnchor &&
      transportOutputTokens !== undefined &&
      (!options?.responseFormat || omitsResponseFormat) &&
      !mutable &&
      createFreshLlmBoundaryTokenEstimator({ ...context, fixedTokenPressure })({
        messages: [],
        prompt: "",
      }) >= softTriggerTokens
    ) {
      if (promptTokens + transportOutputTokens <= Math.min(contextTokens, window)) {
        return undefined;
      }
    }
    const maxOutputTokens = resolveCompletionTokenReservation(
      model,
      options?.thinkingBudgets
        ? model.maxTokens
        : (options?.maxTokens ?? params.maxOutputTokens ?? model.maxTokens),
      options?.reasoning,
    );
    if (
      !historyGuard.shouldCompact &&
      !failed &&
      !overWindow &&
      afterToolResult &&
      params.session.agent.state.pendingToolCalls.size === 0 &&
      params.isToolBoundarySafe?.() === true &&
      maxOutputTokens > 0 &&
      retryInputTokens + unmeasuredInput + maxOutputTokens <= Math.min(contextTokens, window) &&
      deferBoundaryMaintenanceOnce(params.runId)
    ) {
      return undefined;
    }
    if (params.session.agent.state.pendingToolCalls.size > 0) {
      return undefined;
    }
    const summaryOutputTokens = mutable
      ? maxOutputTokens
      : transport.outputClamp
        ? (requiredReplyTokens(window, transport) ?? maxOutputTokens)
        : Math.max(maxOutputTokens, transportOutputTokens ?? 0);
    if (
      params.discardsHistory &&
      !historyGuard.shouldCompact &&
      retryInputTokens < outgoing.promptBudgetBeforeReserve &&
      retryInputTokens + unmeasuredInput + summaryOutputTokens <= window
    ) {
      return undefined;
    }
    const resolveSmallerSummaryReply = async (room: number): Promise<number | undefined> => {
      if (mutable || options?.thinkingBudgets) {
        return undefined;
      }
      const configuredReply =
        options?.maxTokens ?? params.maxOutputTokens ?? Number.POSITIVE_INFINITY;
      const cap = Math.min(
        configuredReply,
        compactionSummaryMaxTokens(model, params.reserveTokens, window),
      );
      const thinkingTokens = resolveCompletionTokenReservation(model, 0, options?.reasoning);
      for (const allowance of new Set([room, room - thinkingTokens])) {
        const maxTokens = Math.min(cap, Math.floor(allowance));
        if (maxTokens < Math.min(configuredReply, MIN_CACHED_SUMMARY_REPLY_TOKENS)) {
          return undefined;
        }
        const reply = readCompactionOutputLimit(
          await params.resolveOutputTokens?.(model, {
            maxTokens,
            reasoning: options?.reasoning,
            hasTools: Boolean(context.tools?.length),
            responseFormat: options?.responseFormat,
          }),
        );
        assertActive();
        if (reply.replyUnverified) {
          return undefined;
        }
        const wireTokens =
          requiredReplyTokens(window, reply) ??
          resolveCompletionTokenReservation(model, maxTokens, options?.reasoning);
        if (wireTokens <= room) {
          return maxTokens;
        }
      }
      return undefined;
    };
    const reportOmission = async () => {
      if (!omissionReported) {
        omissionReported = true;
        await params.onHistoryOmitted?.();
        assertActive();
      }
    };
    const continueWithoutCompaction = async (
      compactionError?: Error,
    ): Promise<Context | undefined> => {
      if (!overWindow) {
        if (liveHistoryDropped) {
          await reportOmission();
        }
        return undefined;
      }
      const failure = compactionError && resolveCompactionFailoverError(compactionError, model);
      if (failure && ACCOUNT_FAILURES.has(failure.reason)) {
        throw compactionError;
      }
      const fixedTokens =
        createFreshLlmBoundaryTokenEstimator({
          ...context,
          fixedTokenPressure,
          safetyMargin: 1,
        })({ messages: [], prompt: "" }) + additionalInputTokens;
      const fit = (tokens: number) =>
        fitOverWindowContext({
          context,
          promptTokens: tokens,
          inputTokenLimit: window - summaryOutputTokens,
          fixedTokens,
        });
      const fitted = fit(promptTokens) ?? (rejectedPrompt ? fit(window) : undefined);
      if (!fitted) {
        throw (
          compactionError ??
          new Error(
            historyGuard.shouldCompact
              ? HISTORY_SUMMARY_FAILED_MESSAGE
              : `Auto-compaction failed. ${CONTEXT_OVERFLOW_ERROR_MESSAGE}`,
          )
        );
      }
      log.warn("Sending this request with earlier history shortened to fit the context window");
      await reportOmission();
      return fitted;
    };
    const boundarySafe = params.isToolBoundarySafe?.() === true;
    const priorFailure = handedOffFailure;
    handedOffFailure = undefined;
    if (priorFailure) {
      overWindowSummaryFailed = overWindow;
      return continueWithoutCompaction(priorFailure);
    }
    const requiredSummaryFailed = overWindow ? overWindowSummaryFailed : guardSummaryFailed;
    if (failed && (requiredSummaryFailed || !historyGuard.shouldCompact || !boundarySafe)) {
      return continueWithoutCompaction();
    }
    if (!overWindow && !boundarySafe) {
      return undefined;
    }
    const mayUseHeldSummary = boundarySafe && !guardDroppedHistory && !heldSummaryTried;
    using announced = mayUseHeldSummary ? await settleRunningSummary() : undefined;
    if (mayUseHeldSummary) {
      await applyHeldSummary(true, transportBudget, announced);
    }
    if (vetoed) {
      failed = true;
      return continueWithoutCompaction();
    }
    const liveHistoryIncomplete =
      params.projectedHistory ||
      liveHistoryDropped ||
      (historyGuard.shouldCompact && params.shortenedHistory);
    // The warm request may differ only outside the cached prefix. Where the protocol keeps
    // `tool_choice` out of its cache key, forbid a tool call the summary would never run.
    const summaryOptions = isToolChoiceCacheNeutral(model.api)
      ? { ...requestOptions, toolChoice: "none" as const }
      : requestOptions;
    const compactionError = await compact(
      overWindow || liveHistoryIncomplete
        ? undefined
        : async (instructions, signal, onProgress) => {
            const instruction = {
              role: "user",
              content: [{ type: "text", text: instructions }],
              timestamp: Date.now(),
              cacheCheckpoint: false,
            } satisfies Context["messages"][number];
            const replyRoom =
              window - promptTokens - estimateVariableRequestTokens([instruction], "");
            const maxTokens =
              summaryOutputTokens > replyRoom
                ? await resolveSmallerSummaryReply(replyRoom)
                : undefined;
            if (summaryOutputTokens > replyRoom && maxTokens === undefined) {
              log.info("Cached summary does not fit; summarizing from saved history instead");
              throw new Error("the request, instruction and output exceed the context window");
            }
            const response = await consumeAgentCoreStream(
              streamFn(
                model,
                {
                  ...context,
                  messages: [...context.messages, instruction],
                },
                {
                  ...summaryOptions,
                  ...(maxTokens === undefined ? {} : { maxTokens }),
                  signal: requestOptions.signal
                    ? AbortSignal.any([signal, requestOptions.signal])
                    : signal,
                },
                requestAnchor,
              ),
              undefined,
              onProgress,
            );
            recordSessionModelUsage(params.session.sessionManager, response.usage);
            return response;
          },
      { transport: transportBudget, announced },
    );
    const fallbackFailure =
      onFallbackRequested && compactionError
        ? resolveCompactionFailoverError(compactionError, model)
        : undefined;
    if (
      onFallbackRequested &&
      fallbackFailure &&
      fallbackFailure.reason !== "timeout" &&
      fallbackFailure.reason !== "context_overflow"
    ) {
      onFallbackRequested(fallbackFailure);
      log.warn(
        "Request-boundary compaction failed; trying another account or the configured fallback models",
      );
      throw new RequestBoundaryCompactedSignal();
    }
    const alreadyFailed = failed;
    failed = true;
    guardSummaryFailed ||= historyGuard.shouldCompact;
    overWindowSummaryFailed ||= overWindow;
    log.warn(
      overWindow
        ? "Request-boundary compaction committed nothing; the request exceeds the context window"
        : "Request-boundary compaction committed nothing; continuing without it",
    );
    const failure = compactionError && formatErrorMessage(compactionError);
    const failureKind =
      failure && classifyFailoverSignal({ message: failure, provider: model.provider })?.kind;
    if (
      alreadyFailed &&
      failure &&
      (failureKind ? failureKind === "context_overflow" : isLikelyContextOverflowError(failure))
    ) {
      log.warn(`Required summary was refused as too long: ${failure}`);
      return continueWithoutCompaction();
    }
    return continueWithoutCompaction(compactionError);
  };
}
