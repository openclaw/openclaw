import { resetDraftState } from "../../lib/workboard/card-state.ts";
import type { WorkboardCard, WorkboardUiState } from "../../lib/workboard/types.ts";
import { matchesAgentScope } from "./agent-filter.ts";
import { matchesBoardFilter } from "./board-filter.ts";
import { openCardDetails } from "./view-card-details.tsx";

export function reconcileCardOverlays(
  state: WorkboardUiState,
  visible: (card: WorkboardCard) => boolean,
) {
  const remainsVisible = (id: string) =>
    state.cards.some((card) => card.id === id && visible(card));
  if (state.detailCardId && !remainsVisible(state.detailCardId)) {
    state.detailCardId = null;
    state.detailCommentBody = "";
  }
  // Preserve submitted input for retry if the pending save fails.
  if (!state.draftSaving && state.editingCardId && !remainsVisible(state.editingCardId)) {
    resetDraftState(state);
  }
}

export function openLinkedCardDetails(
  state: WorkboardUiState,
  cardId: string,
  defaultAgentId: string | null,
  scope: string | null,
) {
  const card = state.cards.find((entry) => entry.id === cardId);
  if (
    card &&
    !card.metadata?.archivedAt &&
    matchesBoardFilter(card, state.boardFilter) &&
    matchesAgentScope(card, defaultAgentId, scope)
  ) {
    openCardDetails(state, card);
    return true;
  }
  return false;
}
