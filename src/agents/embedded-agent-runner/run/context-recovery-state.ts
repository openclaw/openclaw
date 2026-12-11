import type { AgentRunContext } from "../../../infra/agent-run-registry.types.js";
import type { CompactionRequestBudget } from "../../sessions/compaction/preparation.types.js";
import type { EmbeddedAgentMeta } from "../types.js";
import type { EmbeddedContextAccountingEvent } from "./internal-params.js";

export function createEmbeddedRunContextRecoveryState(
  continuation?: AgentRunContext["transcriptContinuation"],
) {
  let settledToolEffects: boolean | undefined = continuation ? true : undefined;
  const state = {
    autoCompactionCount: 0,
    // SAFETY: No budget exists until the active physical attempt supplies prepared foreground facts.
    compactionRequestBudget: undefined as CompactionRequestBudget | undefined,
    lastCompactionTokensAfter: undefined as number | undefined,
    // SAFETY: The snapshot starts absent; typed accounting events supply its later values.
    currentContextSnapshot: undefined as { tokens: number | undefined } | undefined,
    lastContextBudgetStatus: undefined as EmbeddedAgentMeta["contextBudgetStatus"],
    /** One overflow compaction per stretch of failed model calls; a successful call re-arms it. */
    overflowRecoveryAttempted: false,
    /** One rejected-history compaction per run; a successful call does not re-arm it. */
    rejectedHistoryCompactionAttempted: false,
    includeToolFailureInstruction: continuation?.includeToolFailureInstruction === true,
    itemConflictRecoveryAttempted: false,
    degenerateOutputRetryAttempted: false,
    observeToolSettlement(settled: boolean | undefined) {
      if (settled !== undefined) {
        settledToolEffects = settledToolEffects !== false && settled;
      }
      return settledToolEffects === true;
    },
    observeContextAccounting(event: EmbeddedContextAccountingEvent) {
      // Producer order, not terminal usage copies, determines the current context.
      const tokens = event.kind === "compaction" ? event.tokensAfter : event.contextTokens;
      state.currentContextSnapshot = { tokens };
      if (event.kind === "compaction") {
        state.autoCompactionCount += 1;
        state.lastCompactionTokensAfter = tokens;
      } else if (event.kind === "model" && event.successful) {
        state.overflowRecoveryAttempted = false;
        state.degenerateOutputRetryAttempted = false;
      }
    },
    // Retained accounting callbacks must not share the loop's attempt/result closure.
    beginAttempt(signal: AbortSignal | undefined) {
      let acceptsRequestBudget = true;
      const accounting = {
        recordedCompactionCount: 0,
        onCompactionRequestBudget: (budget: CompactionRequestBudget | undefined) => {
          if (!acceptsRequestBudget || signal?.aborted) {
            return;
          }
          state.compactionRequestBudget = budget;
        },
        onContextAccountingEvent: (event: EmbeddedContextAccountingEvent) => {
          if (event.kind === "compaction") {
            accounting.recordedCompactionCount += 1;
          }
          state.observeContextAccounting(event);
        },
        close() {
          acceptsRequestBudget = false;
        },
      };
      state.compactionRequestBudget = undefined;
      return accounting;
    },
  };
  return state;
}

export type EmbeddedRunContextRecoveryState = ReturnType<
  typeof createEmbeddedRunContextRecoveryState
>;
