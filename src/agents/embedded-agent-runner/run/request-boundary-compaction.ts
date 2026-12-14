import { isToolChoiceCacheNeutral, resolveCompactionThreshold } from "@openclaw/ai/internal/shared";
import { resolveRequestOutputTokens } from "@openclaw/ai/transports";
import { hasRuntimeContextMarker, type Context, type Model } from "@openclaw/llm-core";
import { estimateStringTokenPressure } from "@openclaw/normalization-core/cjk-chars";
import { consumeAgentCoreStream } from "../../../../packages/agent-core/src/runtime-deps.js";
import { captureSessionModelContextView } from "../../../config/sessions/session-model-context-view.js";
import type { ContextEngine } from "../../../context-engine/types.js";
import type { ProviderRuntimeModel } from "../../../plugins/provider-runtime-model.types.js";
import { CONTEXT_OVERFLOW_ERROR_MESSAGE } from "../../../shared/assistant-error-format.js";
import {
  deferBoundaryMaintenanceOnce,
  isEngineCompactionDeclined,
} from "../../context-pressure.js";
import {
  isIdleSummaryDisabled,
  matchesIdleCompactionHistory,
  readsForeignIdleSummary,
  resolveIdleCompactionSource,
} from "../../prompt-cache-idle-compaction.js";
import {
  promptCacheKeepWarmCandidateKey,
  promptCacheKeepWarmState,
  type PromptCacheIdleCompaction,
} from "../../prompt-cache-keep-warm-candidates.js";
import type { StreamFn } from "../../runtime/index.js";
import type { WarmCheckpointSummary } from "../../sessions/agent-session-compaction.js";
import {
  agentSessionRunWarmCompaction,
  agentSessionRecoverPreparedCompaction,
} from "../../sessions/agent-session-types.js";
import type { AgentSession } from "../../sessions/agent-session.js";
import {
  SAFETY_MARGIN,
  createFreshLlmBoundaryTokenEstimator,
  type FixedRequestTokenPressure,
} from "../../sessions/context-token-pressure.js";
import {
  sessionManagerReadTranscriptBranch,
  sessionManagerReadTranscriptEntry,
} from "../../sessions/session-manager-view-types.js";
import { recordSessionModelUsage } from "../../sessions/session-model-usage.js";
import type { runCompactionHooks, runPostCompactionSideEffects } from "../compaction-hooks.js";
import { log } from "../logger.js";
import type { MeasuredRequestContext } from "../prompt-cache-request-observer.js";
import { getProviderPromptState } from "../provider-prompt-state.js";
import {
  estimateProjectedRequestTokenPressure,
  estimateToolSchemaTokenPressure,
  resolveProjectedRequestPressure,
  shouldPreemptivelyCompactBeforePrompt,
} from "./preemptive-compaction.js";
import { RequestBoundaryCompactedSignal } from "./request-boundary-signal.js";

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
    const { estimatedPromptTokens } = estimateProjectedRequestTokenPressure({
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
  engineRequest?: {
    owner: Pick<ContextEngine, "info">;
    compactionRequested: () => boolean;
    onRequested: () => void;
  };
  maxOutputTokens?: number;
  streamStrategy?: string;
  runId?: string;
  isToolBoundarySafe?: () => boolean;
  /**
   * The request history is a switch view of the branch: the warm request lacks history the
   * cut would replace, so only the full-source cold summary may commit.
   */
  projectedHistory?: boolean;
  timeoutMs: number;
  authProfileId?: string;
  assertActive: () => void;
  withTranscriptWrite: <T>(write: () => Promise<T>) => Promise<T>;
  onCompacted: () => void;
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
  model: Model & Pick<ProviderRuntimeModel, "compactionOutputTokens">,
  context: Context,
  options: Parameters<StreamFn>[2],
  requestAnchor?: MeasuredRequestContext,
  fixedTokenPressure?: FixedRequestTokenPressure,
  assembledView?: ReturnType<typeof captureSessionModelContextView>,
  historyMessages?: Context["messages"],
) => Promise<void> {
  let failed = false;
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
    assembledView,
    historyMessages = context.messages,
  ) => {
    if (engineBoundary && params.engineRequest?.owner.info.ownsCompaction) {
      return engineBoundary(streamFn, model, context, options, requestAnchor, fixedTokenPressure);
    }
    if (params.session.isCompacting) {
      return undefined;
    }
    const requestOptions = { ...options, authProfileId: params.authProfileId };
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
    const windowTokens = model.contextWindow ?? params.contextTokenBudget;
    const contextTokens = Math.min(params.contextTokenBudget, windowTokens);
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
    const finishCompaction = async (
      compacted: { result: PromptCacheIdleCompaction["result"]; tokensAfter: number },
      idle?: PromptCacheIdleCompaction,
    ) => {
      if (idle) {
        if (idleKey) {
          promptCacheKeepWarmState.held.discard(idleKey, idle);
        }
        log.info("Idle compaction applied", {
          precomputed: true,
          sessionKey: params.postCompaction?.sessionKey,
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
          compactedCount: historyMessages.length,
          tokensBefore: compacted.result.tokensBefore,
          firstKeptEntryId: compacted.result.firstKeptEntryId,
          summaryLength: compacted.result.summary.length,
          sessionFile: params.session.sessionFile ?? "",
        });
      }
      if (params.runId && !idle) {
        getProviderPromptState(params.runId).persistentReasoning?.recordCompaction(historyMessages);
      }
      params.onCompacted();
      throw new RequestBoundaryCompactedSignal();
    };
    const summaryAnchor =
      requestAnchor && requestAnchor.messageCount <= historyMessages.length
        ? requestAnchor
        : undefined;
    const estimateHistoryTokens = () =>
      historyMessages === context.messages
        ? outgoing.estimatedPromptTokens
        : estimateProjectedRequestTokenPressure({
            model,
            fixedTokenPressure,
            context: { ...context, messages: historyMessages },
            previousRequest: summaryAnchor,
          }).estimatedPromptTokens;
    const compact = async (
      historyTokens: number,
      summary: WarmCheckpointSummary | undefined,
      idle?: PromptCacheIdleCompaction,
    ): Promise<void> => {
      if (params.hookContext) {
        const { runCompactionHooks } = await import("../compaction-hooks.js");
        await runCompactionHooks({
          ...params.hookContext,
          assertActive,
          phase: "before",
          metrics: {
            messageCountOriginal: historyMessages.length,
            messageCountBefore: historyMessages.length,
            tokenCountOriginal: historyTokens,
            tokenCountBefore: historyTokens,
          },
        });
      }
      const compacted = await params.session[agentSessionRunWarmCompaction](summary, {
        timeoutMs: params.timeoutMs,
        hooksHandled: Boolean(params.hookContext),
        ...(idle ? { precomputed: idle } : {}),
      });
      assertActive();
      if (!compacted) {
        return;
      }
      await finishCompaction(compacted, idle);
    };
    const manager = params.session.sessionManager;
    const idle = idleKey
      ? promptCacheKeepWarmState.held.get(idleKey, manager.getSessionTarget())
      : undefined;
    if (idleKey && idle) {
      const requestView = captureSessionModelContextView(manager);
      const isAssembledHistoryCurrent = () =>
        assembledView?.isCurrent(manager, (id) => {
          const entry = manager[sessionManagerReadTranscriptEntry](id);
          return entry?.type === "custom" &&
            (entry.customType === "openclaw.system-prompt" ||
              entry.customType === "openclaw.cache-ttl")
            ? entry.parentId
            : undefined;
        });
      let source: Awaited<ReturnType<typeof resolveIdleCompactionSource>>;
      const matchesHistory = () =>
        matchesIdleCompactionHistory(
          idle,
          source,
          manager,
          manager[sessionManagerReadTranscriptBranch](),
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
            await finishCompaction(recovered, idle);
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
      const otherModel = model.provider !== idle.route.provider || model.id !== idle.route.model;
      const disabled = isIdleSummaryDisabled(params.postCompaction?.config);
      const ineligible =
        otherModel ||
        params.authProfileId !== idle.route.authProfileId ||
        disabled ||
        params.isToolBoundarySafe?.() !== true;
      if (!ineligible && Date.now() > idle.expiresAt && !idle.applicationAttempted) {
        await readSourceAndCheckRequest();
      }
      const stale = ineligible || !matchesHistory();
      if (stale || Date.now() <= idle.expiresAt) {
        checkRequest();
        // Another model's summary stays for its switch view unless settings turned idle
        // summaries off.
        const readable =
          otherModel &&
          !disabled &&
          (await readsForeignIdleSummary(idle, manager, requestOptions.signal));
        assertActive();
        if (!readable) {
          discard();
          log.debug(
            `Discarded the idle summary for ${sessionKey}: ${stale ? "the history or route changed" : "the cache is still warm"}`,
          );
        }
      } else if (promptCacheKeepWarmState.held.get(idleKey, manager.getSessionTarget()) === idle) {
        idle.applicationAttempted = true;
        await compact(estimateHistoryTokens(), undefined, idle);
        await reconcile();
      }
    }
    if (conservativeInputTokens < softTriggerTokens) {
      return undefined;
    }
    const requestedMaxTokens = options?.maxTokens ?? params.maxOutputTokens;
    const usesApiTransport =
      !params.streamStrategy || params.streamStrategy === `boundary-aware:${model.api}`;
    const reservation =
      !requestedMaxTokens && model.compactionOutputTokens !== undefined
        ? model.compactionOutputTokens
        : await resolveRequestOutputTokens(
            model,
            {
              maxTokens: requestedMaxTokens,
              reasoning: options?.reasoning,
              thinkingBudgets: options?.thinkingBudgets,
            },
            usesApiTransport,
          );
    const maxOutputTokens = reservation === null ? windowTokens : (reservation ?? model.maxTokens);
    if (
      !requestAnchor &&
      (params.streamStrategy !== "provider" || model.compactionOutputTokens !== undefined) &&
      typeof reservation === "number" &&
      reservation > 0 &&
      outgoing.estimatedPromptTokens + reservation <= contextTokens &&
      createFreshLlmBoundaryTokenEstimator({ ...context, fixedTokenPressure })({
        messages: [],
        prompt: "",
      }) >= softTriggerTokens
    ) {
      return undefined;
    }
    if (
      !failed &&
      historyMessages.findLast((message) => !hasRuntimeContextMarker(message))?.role ===
        "toolResult" &&
      params.session.agent.state.pendingToolCalls.size === 0 &&
      params.isToolBoundarySafe?.() === true &&
      maxOutputTokens > 0 &&
      conservativeInputTokens + maxOutputTokens <= contextTokens &&
      deferBoundaryMaintenanceOnce(params.runId)
    ) {
      return undefined;
    }
    const overWindow = outgoing.estimatedPromptTokens > windowTokens;
    if (params.session.agent.state.pendingToolCalls.size > 0) {
      return undefined;
    }
    const continueWithoutCompaction = () => {
      if (overWindow) {
        throw new Error(`Auto-compaction failed. ${CONTEXT_OVERFLOW_ERROR_MESSAGE}`);
      }
      return undefined;
    };
    if (failed) {
      return continueWithoutCompaction();
    }
    if (!overWindow && params.isToolBoundarySafe?.() !== true) {
      return undefined;
    }
    const summaryOptions = isToolChoiceCacheNeutral(model.api)
      ? { ...requestOptions, toolChoice: "none" as const }
      : requestOptions;
    const summaryPrefixTokens = estimateHistoryTokens();
    await compact(
      summaryPrefixTokens,
      summaryPrefixTokens > windowTokens || params.projectedHistory
        ? undefined
        : async (instructions, signal, onProgress) => {
            if (
              summaryPrefixTokens +
                Math.ceil(estimateStringTokenPressure(instructions) * SAFETY_MARGIN) +
                maxOutputTokens >
              windowTokens
            ) {
              throw new Error("the request, instruction and output exceed the context window");
            }
            const response = await consumeAgentCoreStream(
              streamFn(
                model,
                {
                  ...context,
                  messages: [
                    ...historyMessages,
                    {
                      role: "user",
                      content: [{ type: "text", text: instructions }],
                      timestamp: Date.now(),
                      cacheCheckpoint: false,
                    },
                  ],
                },
                {
                  ...summaryOptions,
                  signal: requestOptions.signal
                    ? AbortSignal.any([signal, requestOptions.signal])
                    : signal,
                },
                summaryAnchor,
              ),
              undefined,
              onProgress,
            );
            recordSessionModelUsage(params.session.sessionManager, response.usage);
            return response;
          },
    );
    failed = true;
    log.warn("Request-boundary compaction committed nothing; continuing without it");
    return continueWithoutCompaction();
  };
}
