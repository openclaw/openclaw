import { isNativeMobileHost } from "../../app/native-web-chrome.ts";
import type { ControlUiPluginCapability } from "../../plugins/control-ui-capability.ts";
import { BOARD_GRID_COLUMNS } from "./grid-constants.ts";
import type { BoardCommandEvent, BoardProvider } from "./provider.ts";
import type { BoardSnapshot, BoardWidget } from "./types.ts";
import { pluginIdForWidgetKind } from "./widgets/index.ts";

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

export function subscribeBoardCommands(
  provider: BoardProvider,
  plugins: ControlUiPluginCapability | undefined,
  captureSelection: () => () => boolean,
  handle: (event: BoardCommandEvent) => void,
) {
  let pending: (() => void) | undefined;
  let presentation: BoardCommandEvent | undefined;
  const stop = provider.events.subscribe((event) => {
    const command = event.command;
    if (pending && command.kind === "set_chat_dock") {
      presentation = event;
      return;
    }
    pending?.();
    pending = undefined;
    presentation = undefined;
    if (plugins?.registryStatus === "pending" && !isNativeMobileHost()) {
      const loading = () => {
        const widgets = visibleBoardSnapshot(provider.snapshot$.value, plugins).widgets.filter(
          (widget) => command.kind !== "focus_tab" || widget.tabId === command.tabId,
        );
        return (
          widgets.length > 0 &&
          widgets.every(
            ({ pluginKind, frameUrl }) =>
              pluginKind &&
              !frameUrl &&
              !/^(session|browser):/u.test(pluginKind) &&
              plugins.isLoading(pluginIdForWidgetKind(pluginKind)),
          )
        );
      };
      if (loading()) {
        const current = captureSelection();
        pending = plugins.subscribe(() => {
          if (loading()) {
            return;
          }
          pending?.();
          pending = undefined;
          if (current()) {
            handle(event);
            if (presentation) {
              handle(presentation);
            }
          }
          presentation = undefined;
        });
        return;
      }
    }
    handle(event);
  });
  return () => {
    stop();
    pending?.();
  };
}
