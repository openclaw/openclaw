import type { CompactionRequestBudget } from "../../sessions/compaction/preparation.types.js";
import type { EmbeddedAgentMeta } from "../types.js";
import type {
  EmbeddedContextAccountingEvent,
  ReadOverflowSystemPrompt,
  RejectedPrompt,
  SummaryFallback,
  SummaryHandOff,
} from "./internal-params.js";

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
  let summaryHandOff: SummaryHandOff | undefined;
  let summaryFallbackSpent = false;
  let rejectedPrompt: RejectedPrompt | undefined;
  const state = {
    autoCompactionCount: 0,
    // SAFETY: No budget exists until the active physical attempt supplies prepared foreground facts.
    compactionRequestBudget: undefined as CompactionRequestBudget | undefined,
    // SAFETY: Only the active attempt's budget callback can supply its route-checked reader.
    readOverflowSystemPrompt: undefined as ReadOverflowSystemPrompt | undefined,
    lastCompactionTokensAfter: undefined as number | undefined,
    get rejectedPrompt() {
      return rejectedPrompt;
    },
    set rejectedPrompt(rejected: RejectedPrompt | undefined) {
      rejectedPrompt = rejected;
    },
    // SAFETY: The snapshot starts absent; typed accounting events supply its later values.
    currentContextSnapshot: undefined as { tokens: number | undefined } | undefined,
    lastContextBudgetStatus: undefined as EmbeddedAgentMeta["contextBudgetStatus"],
    overflowRecoveryAttempted: false,
    rejectedHistoryCompactionAttempted: false,
    requestTooLargeRecoveryAttempted: false,
    itemConflictRecoveryAttempted: false,
    degenerateOutputRetryAttempted: false,
    repetitiveOutputContinueAttempted: false,
    handOffSummary(next: SummaryHandOff | undefined, fallbacksFailed = false) {
      summaryHandOff = next;
      summaryFallbackSpent ||= fallbacksFailed;
    },
    takeSummaryFallback(): SummaryFallback | undefined {
      const handOff = summaryHandOff;
      summaryHandOff = undefined;
      if (handOff) {
        return { handOff };
      }
      return summaryFallbackSpent ? undefined : {};
    },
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
        rejectedPrompt = undefined;
      } else if (event.kind === "model" && event.successful) {
        state.overflowRecoveryAttempted = false;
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
