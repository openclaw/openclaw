import { BOARD_GRID_COLUMNS } from "./grid-constants.ts";
import type { BoardWidget } from "./types.ts";

export function pluginPageName([widget, other]: readonly BoardWidget[]): string {
  return !other &&
    widget?.contentKind === "plugin" &&
    widget.presentation === "full-bleed" &&
    widget.sizeW === BOARD_GRID_COLUMNS &&
    !widget.pluginKind?.startsWith("session:")
    ? widget.name
    : "";
}
