import { isNativeMobileHost } from "../../app/native-web-chrome.ts";
import type { ControlUiPluginCapability } from "../../plugins/control-ui-capability.ts";
import { BOARD_GRID_COLUMNS } from "./grid-constants.ts";
import type { BoardSnapshot, BoardWidget } from "./types.ts";

export function isPluginPage([widget, other]: readonly BoardWidget[]): boolean {
  return (
    !other &&
    widget?.contentKind === "plugin" &&
    widget.presentation === "full-bleed" &&
    widget.sizeW === BOARD_GRID_COLUMNS &&
    !/^(session|browser):/u.test(widget.pluginKind ?? "")
  );
}

const filteredBoards = new WeakMap<BoardSnapshot, BoardSnapshot>();

export function visibleBoardSnapshot(snapshot: BoardSnapshot, plugins?: ControlUiPluginCapability) {
  if (!plugins || !snapshot.widgets.some((widget) => widget.pluginKind) || isNativeMobileHost()) {
    return snapshot;
  }
  const hidden = plugins
    .registrations("widgets")
    .filter(({ value }) => value.nativeMobileOnly)
    .map(({ pluginId, value }) => `${pluginId}:${value.id}`);
  if (!hidden.length) {
    return snapshot;
  }
  const widgets = snapshot.widgets.filter(
    (widget) => !widget.pluginKind || !hidden.includes(widget.pluginKind),
  );
  if (widgets.length === snapshot.widgets.length) {
    return snapshot;
  }
  const previous = filteredBoards.get(snapshot);
  if (
    previous?.widgets.length === widgets.length &&
    widgets.every((widget, i) => previous.widgets[i] === widget)
  ) {
    return previous;
  }
  const tabs = snapshot.tabs.filter(
    ({ tabId }) =>
      widgets.some((widget) => widget.tabId === tabId) ||
      !snapshot.widgets.some((widget) => widget.tabId === tabId),
  );
  const visible = { ...snapshot, tabs, widgets };
  filteredBoards.set(snapshot, visible);
  return visible;
}
