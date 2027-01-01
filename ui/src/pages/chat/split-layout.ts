import type { UiCommand } from "@openclaw/gateway-protocol";
import { expectDefined } from "@openclaw/normalization-core";
import {
  normalizeSplitLayoutWeights,
  splitLayoutNumericSuffix,
} from "./split-layout-persistence.ts";
import type {
  ChatSplitColumn,
  ChatSplitEdge,
  ChatSplitLayout,
  ChatSplitPane,
  SplitPaneSource,
} from "./split-layout-types.ts";

export function singlePaneLayout(
  columnId: string,
  paneId: string,
  sessionKey: string,
): ChatSplitLayout {
  return {
    columns: [{ id: columnId, panes: [{ id: paneId, sessionKey }], paneWeights: [1] }],
    columnWeights: [1],
    activePaneId: paneId,
  };
}

const MIN_PAIR_SHARE = 0.15;

export function splitRatio(weights: number[], index: number, context: string): number {
  const before = expectDefined(weights[index], `${context} before divider`);
  const after = expectDefined(weights[index + 1], `${context} after divider`);
  return before / (before + after);
}

const reservedPaneIds = new Set<string>();

/** Keeps a closed pane's id from being handed to a new pane until the returned function runs. */
export function reservePaneId(paneId: string): () => void {
  reservedPaneIds.add(paneId);
  return () => void reservedPaneIds.delete(paneId);
}

function nextSplitId(entries: readonly { id: string }[], prefix: "c" | "p"): string {
  const max = entries.reduce(
    (current, entry) => Math.max(current, splitLayoutNumericSuffix(entry.id, prefix)),
    0,
  );
  return `${prefix}${max + 1}`;
}

export function findPane(
  layout: ChatSplitLayout,
  paneId: string,
): { column: ChatSplitColumn; columnIndex: number; pane: ChatSplitPane; paneIndex: number } | null {
  for (const [columnIndex, column] of layout.columns.entries()) {
    const paneIndex = column.panes.findIndex((pane) => pane.id === paneId);
    const pane = column.panes[paneIndex];
    if (pane) {
      return { column, columnIndex, pane, paneIndex };
    }
  }
  return null;
}

export function panesOf(layout: ChatSplitLayout): ChatSplitPane[] {
  return layout.columns.flatMap((column) => column.panes);
}

export function visiblePanesOf(layout: ChatSplitLayout, narrow: boolean): ChatSplitPane[] {
  if (!narrow) {
    return panesOf(layout);
  }
  const activePane = findPane(layout, layout.activePaneId)?.pane;
  return activePane ? [activePane] : [];
}

export function insertPane(
  layout: ChatSplitLayout,
  targetPaneId: string,
  sessionKey: string,
  edge: ChatSplitEdge,
): ChatSplitLayout {
  const location = findPane(layout, targetPaneId);
  if (!location) {
    return layout;
  }
  const newPaneId = nextSplitId(
    [...panesOf(layout), ...[...reservedPaneIds].map((id) => ({ id }))],
    "p",
  );
  const horizontal = edge === "left" || edge === "right";
  const weights = [...(horizontal ? layout.columnWeights : location.column.paneWeights)];
  const columns = [...layout.columns];
  const index = horizontal ? location.columnIndex : location.paneIndex;
  const sourceWeight = expectDefined(
    weights[index],
    horizontal ? "split column weight for located pane" : "split pane weight for located pane",
  );
  const insertIndex = index + (edge === "right" || edge === "down" ? 1 : 0);
  if (horizontal) {
    columns.splice(insertIndex, 0, {
      id: nextSplitId(layout.columns, "c"),
      panes: [{ id: newPaneId, sessionKey }],
      paneWeights: [1],
    });
  } else {
    const panes = [...location.column.panes];
    panes.splice(insertIndex, 0, { id: newPaneId, sessionKey });
    columns[location.columnIndex] = { ...location.column, panes, paneWeights: weights };
  }
  weights.splice(index, 1, sourceWeight / 2, sourceWeight / 2);
  return {
    ...layout,
    columns,
    columnWeights: horizontal ? weights : layout.columnWeights,
    activePaneId: newPaneId,
  };
}

export function closePane(
  layout: ChatSplitLayout,
  paneId: string,
  keepSinglePaneIds?: ReadonlySet<string>,
  returnWidthTo?: Partial<SplitPaneSource>,
): ChatSplitLayout | undefined {
  const location = findPane(layout, paneId);
  if (!location) {
    return layout;
  }
  const column = {
    ...location.column,
    panes: [...location.column.panes],
    paneWeights: [...location.column.paneWeights],
  };
  const next = {
    ...layout,
    columns: layout.columns.with(location.columnIndex, column),
    columnWeights: [...layout.columnWeights],
  };
  if (next.activePaneId === paneId) {
    next.activePaneId =
      column.panes[location.paneIndex - 1]?.id ??
      next.columns[location.columnIndex - 1]?.panes.at(-1)?.id ??
      next.columns.flatMap((entry) => entry.panes).find((pane) => pane.id !== paneId)?.id ??
      "";
  }
  if (returnWidthTo) {
    const source = findPane(layout, returnWidthTo.paneId ?? "");
    const solo = column.panes.length === 1;
    const weights = solo ? next.columnWeights : column.paneWeights;
    const index = solo ? location.columnIndex : location.paneIndex;
    const sourceIndex = solo
      ? (source?.columnIndex ??
        layout.columns.findIndex((entry) => entry.id === returnWidthTo.columnId))
      : source?.columnIndex === location.columnIndex
        ? source.paneIndex
        : -1;
    const heir = sourceIndex >= 0 ? sourceIndex : index > 0 ? index - 1 : index + 1;
    weights[heir] = (weights[heir] ?? 0) + (weights[index] ?? 0);
  }
  column.panes.splice(location.paneIndex, 1);
  column.paneWeights.splice(location.paneIndex, 1);
  if (column.panes.length === 0) {
    next.columns.splice(location.columnIndex, 1);
    next.columnWeights.splice(location.columnIndex, 1);
  } else {
    column.paneWeights = normalizeSplitLayoutWeights(column.paneWeights);
  }
  const remaining = panesOf(next);
  if (remaining.length <= 1 && !keepSinglePaneIds?.has(remaining[0]?.id ?? "")) {
    return undefined;
  }
  next.columnWeights = normalizeSplitLayoutWeights(next.columnWeights);
  return next;
}

function rejoinWeights(before: number[], current: number[], index: number): number[] {
  const share = expectDefined(
    normalizeSplitLayoutWeights(before)[index],
    "weight of the returning split entry",
  );
  return normalizeSplitLayoutWeights(current)
    .map((weight) => weight * (1 - share))
    .toSpliced(index, 0, share);
}

/** Returns a closed pane to where it was in `before`, keeping every later change to the others. */
export function returnPane(
  before: ChatSplitLayout,
  current: ChatSplitLayout | undefined,
  paneId: string,
): ChatSplitLayout | undefined {
  if (!current) {
    return setActivePane(before, paneId);
  }
  const location = findPane(before, paneId);
  if (!location) {
    return undefined;
  }
  const { column, columnIndex, pane, paneIndex } = location;
  if (column.panes.length === 1) {
    return current.columns.length === before.columns.length - 1
      ? {
          columns: current.columns.toSpliced(columnIndex, 0, column),
          columnWeights: rejoinWeights(before.columnWeights, current.columnWeights, columnIndex),
          activePaneId: paneId,
        }
      : undefined;
  }
  const home = current.columns[columnIndex];
  return home?.id === column.id && home.panes.length === column.panes.length - 1
    ? {
        ...current,
        columns: current.columns.with(columnIndex, {
          ...home,
          panes: home.panes.toSpliced(paneIndex, 0, pane),
          paneWeights: rejoinWeights(column.paneWeights, home.paneWeights, paneIndex),
        }),
        activePaneId: paneId,
      }
    : undefined;
}

export function setPaneSession(
  layout: ChatSplitLayout,
  paneId: string,
  sessionKey: string,
): ChatSplitLayout {
  const location = findPane(layout, paneId);
  if (!location || location.pane.sessionKey === sessionKey) {
    return layout;
  }
  const column = {
    ...location.column,
    panes: location.column.panes.with(location.paneIndex, { ...location.pane, sessionKey }),
  };
  return { ...layout, columns: layout.columns.with(location.columnIndex, column) };
}

export function setActivePane(layout: ChatSplitLayout, paneId: string): ChatSplitLayout {
  return layout.activePaneId === paneId || !findPane(layout, paneId)
    ? layout
    : { ...layout, activePaneId: paneId };
}

type UiSplitLayoutCommand = Extract<UiCommand, { kind: "split" | "focus" }>;

export function applyUiCommandToSplitLayout(
  layout: ChatSplitLayout,
  command: UiSplitLayoutCommand,
  sourceSessionKey?: string,
): ChatSplitLayout {
  if (command.kind === "split") {
    const sourcePane = sourceSessionKey
      ? panesOf(layout).find((entry) => entry.sessionKey === sourceSessionKey)
      : undefined;
    if (sourceSessionKey && !sourcePane) {
      return layout;
    }
    return insertPane(
      layout,
      sourcePane?.id ?? layout.activePaneId,
      command.sessionKey,
      command.direction,
    );
  }
  const pane = panesOf(layout).find((entry) => entry.sessionKey === command.sessionKey);
  if (!pane) {
    return layout;
  }
  return setActivePane(layout, pane.id);
}

function resizePair(weights: number[], boundaryIndex: number, pairRatio: number): number[] {
  const before = weights[boundaryIndex];
  const after = weights[boundaryIndex + 1];
  if (before === undefined || after === undefined) {
    return weights;
  }
  const pairSum = before + after;
  const ratio = Math.max(MIN_PAIR_SHARE, Math.min(1 - MIN_PAIR_SHARE, pairRatio));
  const nextBefore = pairSum * ratio;
  const nextAfter = pairSum * (1 - ratio);
  if (Object.is(before, nextBefore) && Object.is(after, nextAfter)) {
    return weights;
  }
  const next = [...weights];
  next[boundaryIndex] = nextBefore;
  next[boundaryIndex + 1] = nextAfter;
  return next;
}

export function resizeColumns(
  layout: ChatSplitLayout,
  boundaryIndex: number,
  pairRatio: number,
): ChatSplitLayout {
  const columnWeights = resizePair(layout.columnWeights, boundaryIndex, pairRatio);
  return columnWeights === layout.columnWeights ? layout : { ...layout, columnWeights };
}

export function resizePanes(
  layout: ChatSplitLayout,
  columnId: string,
  boundaryIndex: number,
  pairRatio: number,
): ChatSplitLayout {
  const columnIndex = layout.columns.findIndex((entry) => entry.id === columnId);
  const column = layout.columns[columnIndex];
  if (!column) {
    return layout;
  }
  const paneWeights = resizePair(column.paneWeights, boundaryIndex, pairRatio);
  return paneWeights === column.paneWeights
    ? layout
    : { ...layout, columns: layout.columns.with(columnIndex, { ...column, paneWeights }) };
}
