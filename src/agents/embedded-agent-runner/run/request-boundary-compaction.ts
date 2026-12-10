import { isToolChoiceCacheNeutral, resolveCompactionThreshold } from "@openclaw/ai/internal/shared";
import { resolveCompletionTokenReservation } from "@openclaw/ai/transports";
import { hasRuntimeContextMarker, type Context, type Model } from "@openclaw/llm-core";
import { estimateStringTokenPressure } from "@openclaw/normalization-core/cjk-chars";
import { consumeAgentCoreStream } from "../../../../packages/agent-core/src/runtime-deps.js";
import { captureSessionModelContextView } from "../../../config/sessions/session-model-context-view.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../../../config/sessions/transcript-write-context-store.js";
import type { ContextEngine } from "../../../context-engine/types.js";
import { CONTEXT_OVERFLOW_ERROR_MESSAGE } from "../../../shared/assistant-error-format.js";
import {
  deferBoundaryMaintenanceOnce,
  isEngineCompactionDeclined,
} from "../../context-pressure.js";
import {
  matchesIdleCompactionHistory,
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
import { SAFETY_MARGIN } from "../../sessions/context-token-pressure.js";
import type { FixedRequestTokenPressure } from "../../sessions/context-token-pressure.js";
import {
  sessionManagerReadTranscriptBranch,
  sessionManagerReadTranscriptEntry,
} from "../../sessions/session-manager-view-types.js";
import { recordSessionModelUsage } from "../../sessions/session-model-usage.js";
import type { runCompactionHooks, runPostCompactionSideEffects } from "../compaction-hooks.js";
import { log } from "../logger.js";
import type { MeasuredRequestContext } from "../prompt-cache-request-observer.js";
import { runCompactionMemoryCheckpoint } from "./memory-checkpoint.js";
import {
  estimateProjectedRequestTokenPressure,
  estimateToolSchemaTokenPressure,
  resolveProjectedRequestPressure,
  shouldPreemptivelyCompactBeforePrompt,
} from "./preemptive-compaction.js";
import { RequestBoundaryCompactedSignal } from "./request-boundary-signal.js";

/**
 * An engine that owns compaction compacts its own history. When its latest tool-loop
 * assembly asked for that, the boundary stops at a settled tool batch before sending the
 * request; run recovery then calls the engine's `compact()` and continues the turn.
 * Every other request is the engine's assembled view. Like the host boundary's own hard
 * limit, a view over the window is refused here as a context overflow, so overflow
 * recovery compacts it through the engine instead of sending it. Reserve pressure is the
 * engine's to act on.
 */
export function createEngineRequestedCompactionBoundary(params: {
  session: AgentSession;
  runId?: string;
  contextTokenBudget: number;
  isToolBoundarySafe?: () => boolean;
  compactionRequested: () => boolean;
  onRequested: () => void;
}) {
  // The request context is the engine's assembled view, which may fold tool results away;
  // settlement is read from the host-owned execution history.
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

/** One attempt-local boundary, called only after the normal prompt projections have settled. */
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
  runId?: string;
  /** Soft fallbacks and text commits may stop only where the tool batch can continue. */
  isToolBoundarySafe?: () => boolean;
  timeoutMs: number;
  authProfileId?: string;
  assertActive: () => void;
  withTranscriptWrite: <T>(write: () => Promise<T>) => Promise<T>;
  /** Called before the signal that ends this attempt after a committed compaction. */
  onCompacted: () => void;
  /** Reply-owner memory checkpoint; runs before a threshold compaction rewrites the context. */
  beforeBoundaryCompaction?: () => Promise<string>;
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
  /** Receives the request's measured anchor only for a request that appends to it. */
  streamFn: (
    ...args: [...Parameters<StreamFn>, extendsRequest?: MeasuredRequestContext]
  ) => ReturnType<StreamFn>,
  model: Model,
  context: Context,
  options: Parameters<StreamFn>[2],
  requestAnchor?: MeasuredRequestContext,
  fixedTokenPressure?: FixedRequestTokenPressure,
  assembledView?: ReturnType<typeof captureSessionModelContextView>,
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
    // Price hard admission from the projected request, not maintenance headroom.
    const outgoing = resolveProjectedRequestPressure({
      ...budget,
      context,
      previousRequest: requestAnchor,
    });
    // Text checkpoint replay can price the current projection directly. Saved
    // usage already included a system prompt.
    const priceTextReplay =
      !requestAnchor &&
      params.session.messages[0]?.role === "compactionSummary" &&
      outgoing.pressureSource === "transcript_estimate";
    const preflight =
      requestAnchor || priceTextReplay
        ? undefined
        : shouldPreemptivelyCompactBeforePrompt({
            ...budget,
            messages: context.messages,
            systemPrompt: context.systemPrompt,
            prompt: "",
            toolSchemaTokens: fixedTokenPressure
              ? Math.ceil(fixedTokenPressure.toolTokens * SAFETY_MARGIN)
              : estimateToolSchemaTokenPressure(context.tools),
          });
    const maintenance = preflight ?? outgoing;
    // The boundary sends the complete window plus its summary request. It starts at
    // the client threshold ratio, capped by the reserve-based prompt budget, so every
    // route compacts at the same occupancy and the summary request keeps headroom.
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
    // A commit ends this attempt so its retry starts from the compacted transcript; the loop
    // still holds the uncompacted context. Returns only when nothing was committed.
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
          compactedCount: context.messages.length,
          tokensBefore: compacted.result.tokensBefore,
          firstKeptEntryId: compacted.result.firstKeptEntryId,
          summaryLength: compacted.result.summary.length,
          sessionFile: params.session.sessionFile ?? "",
        });
      }
      params.onCompacted();
      throw new RequestBoundaryCompactedSignal();
    };
    const compact = async (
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
            messageCountOriginal: context.messages.length,
            messageCountBefore: context.messages.length,
            tokenCountOriginal: outgoing.estimatedPromptTokens,
            tokenCountBefore: outgoing.estimatedPromptTokens,
          },
        });
      }
      // Every summary request, warm or cold, runs under the compaction timeout.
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
    // Keep-warm's idle summary applies once, to the first request after the cache went cold,
    // while the branch still ends at the reply it summarized plus input that arrived since.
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
      const ineligible =
        model.provider !== idle.route.provider ||
        model.id !== idle.route.model ||
        params.authProfileId !== idle.route.authProfileId ||
        params.postCompaction?.config?.agents?.defaults?.compaction?.enabled === false ||
        params.isToolBoundarySafe?.() !== true ||
        params.postCompaction?.config?.agents?.defaults?.promptCacheKeepWarm === false ||
        params.postCompaction?.config?.agents?.defaults?.compaction?.idle === false;
      if (!ineligible && Date.now() > idle.expiresAt && !idle.applicationAttempted) {
        await readSourceAndCheckRequest();
      }
      const stale = ineligible || !matchesHistory();
      if (stale || Date.now() <= idle.expiresAt) {
        checkRequest();
        discard();
        log.debug(
          `Discarded the idle summary for ${sessionKey}: ${stale ? "the history or route changed" : "the cache is still warm"}`,
        );
      } else if (promptCacheKeepWarmState.held.get(idleKey, manager.getSessionTarget()) === idle) {
        idle.applicationAttempted = true;
        await compact(undefined, idle);
        await reconcile();
      }
    }
    if (conservativeInputTokens < softTriggerTokens) {
      return undefined;
    }
    const maxOutputTokens = resolveCompletionTokenReservation(
      model,
      options?.thinkingBudgets
        ? model.maxTokens
        : (options?.maxTokens ?? params.maxOutputTokens ?? model.maxTokens),
      options?.reasoning,
    );
    if (
      !failed &&
      context.messages.findLast((message) => !hasRuntimeContextMarker(message))?.role ===
        "toolResult" &&
      params.session.agent.state.pendingToolCalls.size === 0 &&
      params.isToolBoundarySafe?.() === true &&
      maxOutputTokens > 0 &&
      conservativeInputTokens + maxOutputTokens <= contextTokens &&
      deferBoundaryMaintenanceOnce(params.runId)
    ) {
      return undefined;
    }
    const overWindow =
      outgoing.estimatedPromptTokens > (model.contextWindow ?? params.contextTokenBudget);
    if (params.session.agent.state.pendingToolCalls.size > 0) {
      return undefined;
    }
    // At most one compaction per attempt: a failed one continues while the request still fits.
    // Over the window, overflow recovery classifies this as a failed compaction and surfaces
    // the overflow error once, without compacting or resubmitting the turn again.
    const continueWithoutCompaction = () => {
      if (overWindow) {
        throw new Error(`Auto-compaction failed. ${CONTEXT_OVERFLOW_ERROR_MESSAGE}`);
      }
      return undefined;
    };
    if (failed) {
      return continueWithoutCompaction();
    }
    // Maintenance waits for a settled tool boundary. A request over the window would
    // only fail at the provider, so it compacts cold here; provider-overflow recovery
    // remains for estimates that undercount.
    if (!overWindow && params.isToolBoundarySafe?.() !== true) {
      return undefined;
    }
    // The warm request may differ only outside the cached prefix. Where the protocol keeps
    // `tool_choice` out of its cache key, forbid a tool call the summary would never run.
    const memoryCheckpoint = params.beforeBoundaryCompaction;
    // This attempt still holds the source transcript writer; the detached flush must not
    // inherit it, and the reply owner's guard keeps this to one attempt per turn.
    await runCompactionMemoryCheckpoint({
      ...(memoryCheckpoint
        ? {
            checkpoint: () => runWithoutOwnedSessionTranscriptWrites(() => memoryCheckpoint()),
          }
        : {}),
      label: "threshold",
      assertActive,
    });
    const summaryOptions = isToolChoiceCacheNeutral(model.api)
      ? { ...requestOptions, toolChoice: "none" as const }
      : requestOptions;
    // A request over the window cannot carry the warm summary; the cold variant serves it.
    await compact(
      overWindow
        ? undefined
        : async (instructions, signal, onProgress) => {
            // The provider admits input plus the requested output. A warm request that
            // cannot carry both fails here, and the cold variant serves the summary.
            if (
              outgoing.estimatedPromptTokens +
                Math.ceil(estimateStringTokenPressure(instructions) * SAFETY_MARGIN) +
                maxOutputTokens >
              (model.contextWindow ?? params.contextTokenBudget)
            ) {
              throw new Error("the request, instruction and output exceed the context window");
            }
            // The unchanged request plus one instruction reads the warm prompt cache;
            // the instruction is never replayed, so it takes no cache checkpoint. It
            // appends to this request, so this request's measured anchor prices it.
            const response = await consumeAgentCoreStream(
              streamFn(
                model,
                {
                  ...context,
                  messages: [
                    ...context.messages,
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
                requestAnchor,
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
