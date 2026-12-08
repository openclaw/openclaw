import { t } from "../../i18n/index.ts";
import type {
  WorkboardBoardSummary,
  WorkboardEmptyColumnMode,
  WorkboardStatus,
  WorkboardUiState,
} from "./types.ts";

export function workboardBoardName(board: Pick<WorkboardBoardSummary, "id" | "name">): string {
  const name = board.name?.trim();
  return name || (board.id === "default" ? t("workboard.defaultBoard") : board.id);
}

export function workboardBoardLabel(board: Pick<WorkboardBoardSummary, "id" | "name">): string {
  const explicitName = board.name?.trim();
  return explicitName && explicitName !== board.id
    ? `${explicitName} (${board.id})`
    : workboardBoardName(board);
}

export const formatStatusLabel = (status: WorkboardStatus) => t(`workboard.status.${status}`);

export type WorkboardColumnPresentation = {
  statuses: readonly WorkboardStatus[];
  otherStatuses: readonly WorkboardStatus[];
  label: (status: WorkboardStatus) => string;
  emptyColumnMode: WorkboardEmptyColumnMode;
};

export function workboardColumnPresentation(
  state: Pick<WorkboardUiState, "boards" | "boardFilter" | "statuses" | "emptyColumnMode">,
  boardId: string = state.boardFilter,
): WorkboardColumnPresentation {
  const columns = state.boards.find((board) => board.id === boardId)?.columns;
  const statuses = columns?.visible ?? state.statuses;
  const labels = columns?.labels;
  return {
    statuses,
    otherStatuses: columns ? state.statuses.filter((status) => !statuses.includes(status)) : [],
    label: labels ? (status) => labels[status] ?? formatStatusLabel(status) : formatStatusLabel,
    emptyColumnMode: state.emptyColumnMode ?? columns?.emptyColumnMode ?? "show",
  };
}

export function workboardStatusFilterChoices(
  presentation: Pick<WorkboardColumnPresentation, "statuses" | "otherStatuses">,
  statusFilter: ReadonlySet<WorkboardStatus>,
): readonly WorkboardStatus[] {
  const kept = presentation.otherStatuses.filter((status) => statusFilter.has(status));
  return kept.length ? [...presentation.statuses, ...kept] : presentation.statuses;
}

export function workboardDefaultDraftStatus(
  presentation: Pick<WorkboardColumnPresentation, "statuses">,
): WorkboardStatus {
  return presentation.statuses.includes("todo") ? "todo" : (presentation.statuses[0] ?? "todo");
}

export function workboardColumnAutoCollapses(
  presentation: Pick<WorkboardColumnPresentation, "emptyColumnMode">,
  cardCount: number,
): boolean {
  return presentation.emptyColumnMode === "collapse" && cardCount === 0;
}
