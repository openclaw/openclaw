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

export function widgetVisibilityPending(widget: BoardWidget, plugins?: ControlUiPluginCapability) {
  return Boolean(
    plugins?.registryStatus === "pending" &&
    widget.pluginKind &&
    !widget.frameUrl &&
    !/^(session|browser):/u.test(widget.pluginKind) &&
    plugins.isLoading(pluginIdForWidgetKind(widget.pluginKind)),
  );
}

export function subscribeBoardCommands(
  provider: BoardProvider,
  plugins: ControlUiPluginCapability | undefined,
  captureSelection: () => () => boolean,
  handle: (event: BoardCommandEvent) => void,
) {
  const queue: BoardCommandEvent[] = [];
  let waiting: { current: () => boolean; stop: () => void } | undefined;

  function clear() {
    waiting?.stop();
    waiting = undefined;
    queue.length = 0;
  }

  function drain() {
    if (waiting && !waiting.current()) {
      clear();
      return;
    }
    while (queue.length) {
      const { command } = queue[0]!;
      if (plugins?.registryStatus === "pending" && !isNativeMobileHost()) {
        const widgets = visibleBoardSnapshot(provider.snapshot$.value, plugins).widgets.filter(
          (widget) => command.kind !== "focus_tab" || widget.tabId === command.tabId,
        );
        if (widgets.length && widgets.every((widget) => widgetVisibilityPending(widget, plugins))) {
          waiting = {
            current: captureSelection(),
            stop: waiting?.stop ?? plugins.subscribe(drain),
          };
          return;
        }
      }
      handle(queue.shift()!);
    }
    clear();
  }

  const stop = provider.events.subscribe((event) => {
    if (waiting && !waiting.current()) {
      clear();
    }
    queue.push(event);
    if (!waiting) {
      drain();
    }
  });
  return () => {
    stop();
    clear();
  };
}
