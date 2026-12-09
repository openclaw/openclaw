import { normalizeUniqueTrimmedStringList } from "openclaw/plugin-sdk/string-coerce-runtime";
import { matchesBoardFilter } from "./board-filter.ts";
import type {
  WorkboardCard,
  WorkboardCardDraft,
  WorkboardDependencyState,
  WorkboardMetadata,
  WorkboardStatus,
  WorkboardUiState,
} from "./types.ts";

export function isActiveWorkboardCard(card: WorkboardCard): boolean {
  return !card.metadata?.archivedAt;
}

export function matchesWorkboardArchiveFilter(state: WorkboardUiState, card: WorkboardCard) {
  return (
    state.showArchived ||
    !(state.pendingArchives.get(card.id) ?? Boolean(card.metadata?.archivedAt))
  );
}

// A drop previews placement only. Detail, history and write receipts still read canonical cards.
export function cardsWithPendingDrops(state: WorkboardUiState): WorkboardCard[] {
  if (!state.pendingDrops.size || state.mutationReadiness !== "ready") {
    return state.cards;
  }
  return state.cards
    .map((card) => {
      const placement = state.pendingDrops.get(card.id);
      return placement ? { ...card, ...placement } : card;
    })
    .toSorted((left, right) => left.position - right.position);
}

export function nextWorkboardCardPosition(
  cards: readonly WorkboardCard[],
  card: WorkboardCard,
  status: WorkboardStatus,
): number {
  const boardId = card.metadata?.automation?.boardId?.trim() || "default";
  const positions = cards
    .filter(
      (candidate) =>
        candidate.id !== card.id &&
        candidate.status === status &&
        (candidate.metadata?.automation?.boardId?.trim() || "default") === boardId,
    )
    .map((candidate) => candidate.position);
  // Archived cards still own their persisted positions in the canonical store.
  return Math.max(0, ...positions) + 1000;
}

type WorkboardCardDropMove =
  | { id: string; status: WorkboardStatus; position: number }
  | { id: string; expectedUpdatedAt: number; position: number };

export function planWorkboardCardDrop(
  cards: readonly WorkboardCard[],
  card: WorkboardCard,
  status: WorkboardStatus,
  beforeCardId: string | null,
  boardFilter: WorkboardUiState["boardFilter"],
): WorkboardCardDropMove[] {
  const peers = cards
    .filter(
      (candidate) =>
        candidate.id !== card.id &&
        candidate.status === status &&
        matchesBoardFilter(candidate, boardFilter),
    )
    .toSorted((left, right) => left.position - right.position || left.createdAt - right.createdAt);
  const beforeIndex = peers.findIndex((candidate) => candidate.id === beforeCardId);
  const index = beforeIndex < 0 ? peers.length : beforeIndex;
  const previous = peers[index - 1]?.position ?? -1;
  const next = peers[index]?.position;
  if (
    card.status === status &&
    card.position > previous &&
    (next === undefined || card.position < next)
  ) {
    return [];
  }
  const position =
    next === undefined
      ? Math.max(0, previous) + 1000
      : next - previous > 1
        ? Math.floor((previous + next) / 2)
        : previous + 1000;
  const moves: WorkboardCardDropMove[] = [];
  // Positions are nonnegative integers. Make room from the end when the gap is full.
  let occupied = position;
  for (const peer of peers.slice(index)) {
    if (peer.position > occupied) {
      break;
    }
    occupied += 1000;
    moves.push({ id: peer.id, expectedUpdatedAt: peer.updatedAt, position: occupied });
  }
  return [...moves.toReversed(), { id: card.id, status, position }];
}

export function selectedWorkboardBoardParams(
  state: Pick<WorkboardUiState, "boards" | "boardFilter">,
): { boardId?: string } {
  const boardId = state.boards.find((board) => board.id === state.boardFilter)?.id;
  return boardId ? { boardId } : {};
}

export function setWorkboardCards(state: WorkboardUiState, cards: WorkboardCard[]) {
  state.cards = cards;
  const selectableIds = new Set(cards.filter(isActiveWorkboardCard).map((card) => card.id));
  for (const id of state.selectedCardIds) {
    if (!selectableIds.has(id)) {
      state.selectedCardIds.delete(id);
    }
  }
  if (state.bulkDialog) {
    state.bulkDialog.cardIds = state.bulkDialog.cardIds.filter((id) =>
      state.selectedCardIds.has(id),
    );
    if (!state.bulkDialog.cardIds.length) {
      state.bulkDialog = null;
    }
  }
}

export function replaceCard(state: WorkboardUiState, card: WorkboardCard) {
  const next = state.cards.filter((existing) => existing.id !== card.id);
  next.push(card);
  setWorkboardCards(
    state,
    next.toSorted((left, right) => left.position - right.position),
  );
}

function parentDependencyIds(card: WorkboardCard): string[] {
  return normalizeUniqueTrimmedStringList(
    card.metadata?.links?.filter((link) => link.type === "parent").map((link) => link.targetCardId),
  );
}

// Card writers replace the canonical array; retain its card references for fresh field reads.
const dependencyCardsById = new WeakMap<
  readonly WorkboardCard[],
  ReadonlyMap<string, WorkboardCard>
>();

export function getWorkboardDependencyState(
  card: WorkboardCard,
  cards: readonly WorkboardCard[],
  complete = true,
): WorkboardDependencyState {
  const parentIds = parentDependencyIds(card);
  if (!parentIds.length) {
    return { parents: [], blockedParents: [] };
  }
  let cardsById = dependencyCardsById.get(cards);
  if (!cardsById) {
    cardsById = new Map(cards.map((entry) => [entry.id, entry]));
    dependencyCardsById.set(cards, cardsById);
  }
  const parents = parentIds.map((id) => {
    const parent = cardsById.get(id);
    return {
      id,
      title: parent?.title ?? id,
      status: parent?.status,
      done: parent?.status === "done",
      missing: !parent && complete,
    };
  });
  return {
    parents,
    blockedParents: parents.filter(
      (parent) => !parent.done && (parent.status !== undefined || parent.missing),
    ),
  };
}

export function removeCardAndReferences(
  cards: readonly WorkboardCard[],
  cardId: string,
): WorkboardCard[] {
  const nextCards: WorkboardCard[] = [];
  for (const card of cards) {
    if (card.id === cardId) {
      continue;
    }
    const links = card.metadata?.links;
    if (!links?.some((link) => link.targetCardId === cardId)) {
      nextCards.push(card);
      continue;
    }
    const nextLinks = links.filter((link) => link.targetCardId !== cardId);
    const metadata: WorkboardMetadata = { ...card.metadata, links: nextLinks };
    if (nextLinks.length === 0) {
      delete metadata.links;
    }
    nextCards.push(
      Object.keys(metadata).length ? { ...card, metadata } : { ...card, metadata: undefined },
    );
  }
  return nextCards;
}

export const WORKBOARD_DRAFT_DEFAULTS = {
  draftOpen: false,
  draftDiscardOpen: false,
  editingCardId: null,
  editingCardBase: null,
  draftTitle: "",
  draftNotes: "",
  draftStatus: "todo",
  draftPriority: "normal",
  draftLabels: [],
  draftAgentId: "",
  draftSessionKey: "",
  draftTemplateId: "",
  draftCommentBody: "",
} satisfies Partial<WorkboardUiState>;

export function resetDraftState(state: WorkboardUiState) {
  const resolveStaleEdit = state.loaded && state.mutationReadiness === "stale_edit_draft";
  Object.assign(state, WORKBOARD_DRAFT_DEFAULTS);
  if (resolveStaleEdit) {
    state.mutationReadiness = "ready";
  }
}

/**
 * Writes a spoken draft into the open New card form. Only fields the answer carries
 * replace the operator's values; absent fields leave them.
 */
export function applyWorkboardCardDraft(
  state: WorkboardUiState,
  draft: WorkboardCardDraft,
  defaultAgentId: string,
) {
  if (draft.title) {
    state.draftTitle = draft.title;
  }
  if (draft.notes) {
    state.draftNotes = draft.notes;
  }
  if (draft.status) {
    state.draftStatus = draft.status;
  }
  if (draft.priority) {
    state.draftPriority = draft.priority;
  }
  if (draft.labels?.length) {
    state.draftLabels = [...draft.labels];
  }
  if (draft.agentId) {
    // The form spells the default agent as "", like openCreateModal.
    state.draftAgentId = draft.agentId === defaultAgentId ? "" : draft.agentId;
  }
}

export function normalizeDraftLabels(value: string): string[] {
  return normalizeUniqueTrimmedStringList(value.split(",")).slice(0, 12);
}

export function draftPayload(state: WorkboardUiState) {
  return {
    title: state.draftTitle,
    notes: state.draftNotes,
    status: state.draftStatus,
    priority: state.draftPriority,
    labels: normalizeUniqueTrimmedStringList(state.draftLabels).slice(0, 12),
    agentId: state.draftAgentId,
    sessionKey: state.draftSessionKey,
    ...(state.draftTemplateId ? { templateId: state.draftTemplateId } : {}),
  };
}

function cardDraftPayload(card: WorkboardCard) {
  return {
    title: card.title,
    notes: card.notes ?? "",
    status: card.status,
    priority: card.priority,
    labels: card.labels,
    agentId: card.agentId ?? "",
    sessionKey: workboardCardSessionKey(card) ?? "",
    templateId: card.metadata?.templateId ?? ("" as const),
  };
}

export function changedDraftPayload(state: WorkboardUiState): Record<string, unknown> {
  const base = state.editingCardBase;
  if (!base) {
    return {};
  }
  const draft: Record<string, unknown> = {
    ...draftPayload(state),
    templateId: state.draftTemplateId,
  };
  const previous: Record<string, unknown> = cardDraftPayload(base);
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(draft)) {
    if (JSON.stringify(draft[key]) !== JSON.stringify(previous[key])) {
      patch[key] = key === "templateId" && draft[key] === "" ? null : draft[key];
    }
  }
  return patch;
}

export function rebaseWorkboardDraft(state: WorkboardUiState, current: WorkboardCard): void {
  const changed = new Set(Object.keys(changedDraftPayload(state)));
  const next = cardDraftPayload(current);
  if (!changed.has("title")) {
    state.draftTitle = next.title;
  }
  if (!changed.has("notes")) {
    state.draftNotes = next.notes;
  }
  if (!changed.has("status")) {
    state.draftStatus = next.status;
  }
  if (!changed.has("priority")) {
    state.draftPriority = next.priority;
  }
  if (!changed.has("labels")) {
    state.draftLabels = [...next.labels];
  }
  if (!changed.has("agentId")) {
    state.draftAgentId = next.agentId;
  }
  if (!changed.has("sessionKey")) {
    state.draftSessionKey = next.sessionKey;
  }
  if (!changed.has("templateId")) {
    state.draftTemplateId = next.templateId;
  }
  state.editingCardBase = current;
}

export function workboardCardSessionKey(card: WorkboardCard): string | undefined {
  return card.sessionKey ?? card.execution?.sessionKey;
}

export function workboardCardRunId(card: WorkboardCard): string | undefined {
  return card.runId ?? card.execution?.runId;
}
