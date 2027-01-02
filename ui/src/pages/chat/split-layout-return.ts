import { expectDefined } from "@openclaw/normalization-core";
import { normalizeSplitLayoutWeights } from "./split-layout-persistence.ts";
import type { ChatSplitLayout } from "./split-layout-types.ts";
import { findPane, setActivePane } from "./split-layout.ts";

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
