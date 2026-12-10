import type { CompactionRequestBudget } from "../../sessions/compaction/preparation.types.js";
import {
  restoreEmbeddedRunTimeoutAbandonment,
  type EmbeddedRunTimeoutRecoveryMarker,
} from "../runs.js";
import type { EmbeddedAgentMeta } from "../types.js";
import type { EmbeddedContextAccountingEvent } from "./internal-params.js";

export function createEmbeddedRunContextRecoveryState(initialSettledToolEffects?: boolean) {
  let settledToolEffects = initialSettledToolEffects;
  let timeoutRecoveryMarker: EmbeddedRunTimeoutRecoveryMarker | undefined;
  const state = {
    autoCompactionCount: 0,
    // SAFETY: No budget exists until the active physical attempt supplies prepared foreground facts.
    compactionRequestBudget: undefined as CompactionRequestBudget | undefined,
    lastCompactionTokensAfter: undefined as number | undefined,
    // SAFETY: The snapshot starts absent; typed accounting events supply its later values.
    currentContextSnapshot: undefined as { tokens: number | undefined } | undefined,
    lastContextBudgetStatus: undefined as EmbeddedAgentMeta["contextBudgetStatus"],
    overflowCompactionAttempts: 0,
    timeoutCompactionAttempts: 0,
    toolResultTruncationAttempted: false,
    itemConflictRecoveryAttempted: false,
    degenerateOutputRetryAttempted: false,
    rejectedHistoryCompactionAttempted: false,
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
        state.overflowCompactionAttempts = 0;
        state.toolResultTruncationAttempted = false;
        state.degenerateOutputRetryAttempted = false;
      }
    },
    retainTimeoutRecoveryMarker(marker: EmbeddedRunTimeoutRecoveryMarker) {
      timeoutRecoveryMarker = marker;
    },
    restoreTimeoutRecoveryAbandonment() {
      const marker = timeoutRecoveryMarker;
      timeoutRecoveryMarker = undefined;
      return marker ? restoreEmbeddedRunTimeoutAbandonment(marker) : false;
    },
    // Retained accounting callbacks must not share the loop's attempt/result closure.
    beginAttempt(
      signal: AbortSignal | undefined,
      onBudget: ((budget: CompactionRequestBudget | undefined) => void) | undefined,
    ) {
      let acceptsRequestBudget = true;
      const accounting = {
        recordedCompactionCount: 0,
        onCompactionRequestBudget: (budget: CompactionRequestBudget | undefined) => {
          if (!acceptsRequestBudget || signal?.aborted) {
            return;
          }
          state.compactionRequestBudget = budget;
          onBudget?.(budget);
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
      onBudget?.(undefined);
      return accounting;
    },
  };
  return state;
}

export type EmbeddedRunContextRecoveryState = ReturnType<
  typeof createEmbeddedRunContextRecoveryState
>;
