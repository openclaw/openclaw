import { BOARD_GRID_COLUMNS } from "./grid-constants.ts";
import type { BoardWidget } from "./types.ts";

export function pluginPageWidget(widgets: readonly BoardWidget[]): BoardWidget | undefined {
  const [widget] = widgets;
  return widgets.length === 1 &&
    widget?.contentKind === "plugin" &&
    widget.presentation === "full-bleed" &&
    widget.sizeW === BOARD_GRID_COLUMNS &&
    !widget.pluginKind?.startsWith("session:")
    ? widget
    : undefined;
}
