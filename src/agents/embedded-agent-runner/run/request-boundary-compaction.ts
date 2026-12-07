import { isToolChoiceCacheNeutral, resolveCompactionThreshold } from "@openclaw/ai/internal/shared";
import { resolveCompletionTokenReservation } from "@openclaw/ai/transports";
import { hasRuntimeContextMarker, type Context, type Model } from "@openclaw/llm-core";
import { estimateStringTokenPressure } from "@openclaw/normalization-core/cjk-chars";
import { consumeAgentCoreStream } from "../../../../packages/agent-core/src/runtime-deps.js";
import { CONTEXT_OVERFLOW_ERROR_MESSAGE } from "../../../shared/assistant-error-format.js";
import {
  deferBoundaryMaintenanceOnce,
  isEngineCompactionDeclined,
} from "../../context-pressure.js";
import type { StreamFn } from "../../runtime/index.js";
import { agentSessionRunWarmCompaction } from "../../sessions/agent-session-types.js";
import type { AgentSession } from "../../sessions/agent-session.js";
import { SAFETY_MARGIN } from "../../sessions/context-token-pressure.js";
import type { FixedRequestTokenPressure } from "../../sessions/context-token-pressure.js";
import { recordSessionModelUsage } from "../../sessions/session-model-usage.js";
import type { runCompactionHooks, runPostCompactionSideEffects } from "../compaction-hooks.js";
import { log } from "../logger.js";
import type { MeasuredRequestContext } from "../prompt-cache-request-observer.js";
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
 * Every other request is the engine's assembled view: one the provider cannot accept
 * (input plus requested output over the window) is refused here as a context overflow,
 * so overflow recovery compacts it through the engine instead of sending it. Reserve
 * pressure alone is the engine's to act on.
 */
export function createEngineRequestedCompactionBoundary(params: {
  session: AgentSession;
  runId: string;
  contextTokenBudget: number;
  maxOutputTokens?: number;
  isToolBoundarySafe: () => boolean;
  compactionRequested: () => boolean;
  onRequested: () => void;
}) {
  // The request context is the engine's assembled view, which may fold tool results away;
  // settlement is read from the host-owned execution history.
  return async (
    _streamFn: unknown,
    model: Model,
    context: Context,
    options?: Parameters<StreamFn>[2],
    requestAnchor?: MeasuredRequestContext,
    fixedTokenPressure?: FixedRequestTokenPressure,
  ): Promise<void> => {
    if (
      params.compactionRequested() &&
      !isEngineCompactionDeclined(params.runId) &&
      params.session.agent.state.messages.findLast((message) => !hasRuntimeContextMarker(message))
        ?.role === "toolResult" &&
      params.session.agent.state.pendingToolCalls.size === 0 &&
      params.isToolBoundarySafe()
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
    const maxInputTokens =
      (model.contextWindow ?? params.contextTokenBudget) -
      resolveCompletionTokenReservation(
        model,
        options?.thinkingBudgets
          ? model.maxTokens
          : (options?.maxTokens ?? params.maxOutputTokens ?? model.maxTokens),
        options?.reasoning,
      );
    if (estimatedPromptTokens > maxInputTokens) {
      throw new Error(
        `Context overflow: prompt is too long: ${estimatedPromptTokens} tokens > ` +
          `${Math.max(0, maxInputTokens)} maximum (context engine view refused before sending)`,
      );
    }
  };
}

/**
 * The boundary compacts with a warm text summary: the session's next request plus one
 * summarize instruction. Context engines and memory-flush runs keep their own owners.
 */
export function requestBoundaryOwnsCompaction(params: {
  compactionEnabled: boolean;
  contextEngineOwnsCompaction?: boolean;
  operation?: string;
  trigger?: string;
}): boolean {
  return (
    params.compactionEnabled &&
    !params.contextEngineOwnsCompaction &&
    params.operation !== "settled-tool-finalization" &&
    params.trigger !== "memory"
  );
}

/** One attempt-local boundary, called only after the normal prompt projections have settled. */
export function createRequestBoundaryCompaction(params: {
  session: AgentSession;
  contextTokenBudget: number;
  reserveTokens: number;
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
) => Promise<void> {
  let failed = false;
  return async (streamFn, model, context, options, requestAnchor, fixedTokenPressure) => {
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
    // A commit ends this attempt so its retry starts from the compacted transcript.
    // Maintenance waits for a settled tool boundary. A request over the window would
    // only fail at the provider, so it compacts cold here; provider-overflow recovery
    // remains for estimates that undercount.
    if (!overWindow && params.isToolBoundarySafe?.() !== true) {
      return undefined;
    }
    const hooks =
      params.hookContext || params.postCompaction
        ? await import("../compaction-hooks.js")
        : undefined;
    if (params.hookContext) {
      await hooks!.runCompactionHooks({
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
    // The warm request may differ only outside the cached prefix. Where the protocol keeps
    // `tool_choice` out of its cache key, forbid a tool call the summary would never run.
    const summaryOptions = isToolChoiceCacheNeutral(model.api)
      ? { ...requestOptions, toolChoice: "none" as const }
      : requestOptions;
    // A request over the window cannot carry the warm summary; the cold variant serves it.
    // Every summary request, warm or cold, runs under the compaction timeout.
    const compacted = await params.session[agentSessionRunWarmCompaction](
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
      { timeoutMs: params.timeoutMs, hooksHandled: Boolean(params.hookContext) },
    );
    assertActive();
    if (!compacted) {
      failed = true;
      log.warn("Request-boundary compaction committed nothing; continuing without it");
      return continueWithoutCompaction();
    }
    if (params.postCompaction) {
      await hooks!.runPostCompactionSideEffects({ ...params.postCompaction, assertActive });
    }
    if (params.hookContext) {
      await hooks!.runCompactionHooks({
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
    // The loop still holds the uncompacted context. Stop at this settled boundary;
    // the run continues from the compacted transcript without compacting again.
    params.onCompacted();
    throw new RequestBoundaryCompactedSignal();
  };
}
