import { BOARD_GRID_COLUMNS } from "./grid-constants.ts";
import type { BoardWidget } from "./types.ts";

export function isPluginPage([widget, other]: readonly BoardWidget[]): boolean {
  return (
    !other &&
    widget?.contentKind === "plugin" &&
    widget.presentation === "full-bleed" &&
    widget.sizeW === BOARD_GRID_COLUMNS &&
    !/^(session|browser):/u.test(widget.pluginKind ?? "")
  );
}
