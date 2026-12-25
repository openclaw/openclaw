import type { CompactionRequestBudget } from "../../sessions/compaction/preparation.types.js";
import type { EmbeddedAgentMeta } from "../types.js";
import type {
  EmbeddedContextAccountingEvent,
  ReadOverflowSystemPrompt,
} from "./internal-params.js";
import type { EmbeddedRunOverflowRecoveryOutcome } from "./overflow-context-recovery.js";

// Capture only these scalars, never the model's headers or the request history.
// A fallback or a live switch must build its own prompt.
export function captureOverflowSystemPrompt(
  { provider, id, api, baseUrl }: Parameters<ReadOverflowSystemPrompt>[0],
  authProfileId: string | undefined,
  systemPrompt: string | undefined,
): ReadOverflowSystemPrompt | undefined {
  if (systemPrompt === undefined) {
    return undefined;
  }
  return (candidate, profileId) =>
    candidate.provider === provider &&
    candidate.id === id &&
    candidate.api === api &&
    candidate.baseUrl === baseUrl &&
    profileId === authProfileId
      ? systemPrompt
      : undefined;
}

export function createEmbeddedRunContextRecoveryState(initialSettledToolEffects?: boolean) {
  let settledToolEffects = initialSettledToolEffects;
  const state = {
    autoCompactionCount: 0,
    // SAFETY: No budget exists until the active physical attempt supplies prepared foreground facts.
    compactionRequestBudget: undefined as CompactionRequestBudget | undefined,
    // SAFETY: Only the active attempt's budget callback can supply its route-checked reader.
    readOverflowSystemPrompt: undefined as ReadOverflowSystemPrompt | undefined,
    lastCompactionTokensAfter: undefined as number | undefined,
    // SAFETY: The snapshot starts absent; typed accounting events supply its later values.
    currentContextSnapshot: undefined as { tokens: number | undefined } | undefined,
    lastContextBudgetStatus: undefined as EmbeddedAgentMeta["contextBudgetStatus"],
    overflowRecoveryAttempted: false,
    // SAFETY: Set only until the retry without a reply limit succeeds; reported if it is rejected.
    failureBeforeRetry: undefined as EmbeddedRunOverflowRecoveryOutcome | undefined,
    rejectedHistoryCompactionAttempted: false,
    requestTooLargeRecoveryAttempted: false,
    itemConflictRecoveryAttempted: false,
    degenerateOutputRetryAttempted: false,
    repetitiveOutputContinueAttempted: false,
    observeToolSettlement(settled: boolean | undefined) {
      if (settled !== undefined) {
        settledToolEffects = settledToolEffects !== false && settled;
      }
      return settledToolEffects === true;
    },
    observeContextAccounting(event: EmbeddedContextAccountingEvent) {
      const tokens = event.kind === "compaction" ? event.tokensAfter : event.contextTokens;
      state.currentContextSnapshot = { tokens };
      if (event.kind === "compaction") {
        state.autoCompactionCount += 1;
        state.lastCompactionTokensAfter = tokens;
      } else if (event.kind === "model" && event.successful) {
        state.overflowRecoveryAttempted = false;
        state.failureBeforeRetry = undefined;
        state.requestTooLargeRecoveryAttempted = false;
        state.degenerateOutputRetryAttempted = false;
      }
    },
    beginAttempt(signal: AbortSignal | undefined) {
      let acceptsRequestBudget = true;
      const accounting = {
        recordedCompactionCount: 0,
        onCompactionRequestBudget: (
          budget: CompactionRequestBudget | undefined,
          readOverflowSystemPrompt?: ReadOverflowSystemPrompt,
        ) => {
          if (!acceptsRequestBudget || signal?.aborted) {
            return;
          }
          state.compactionRequestBudget = budget;
          state.readOverflowSystemPrompt = readOverflowSystemPrompt;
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
      state.readOverflowSystemPrompt = undefined;
      return accounting;
    },
  };
  return state;
}

export type EmbeddedRunContextRecoveryState = ReturnType<
  typeof createEmbeddedRunContextRecoveryState
>;
