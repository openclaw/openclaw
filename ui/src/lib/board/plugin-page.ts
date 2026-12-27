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
    plugins.isLoading(pluginIdForWidgetKind(widget.pluginKind)) &&
    !plugins
      .registrations("widgets")
      .some(({ pluginId, value }) => `${pluginId}:${value.id}` === widget.pluginKind),
  );
}

export function subscribeBoardCommands(
  provider: BoardProvider,
  plugins: ControlUiPluginCapability | undefined,
  captureSelection: () => () => boolean,
  handle: (event: BoardCommandEvent) => void,
  dockTabId?: () => string,
) {
  const focus: BoardCommandEvent[] = [];
  let dock: BoardCommandEvent | undefined;
  let appliedDock: BoardCommandEvent | undefined;
  let waiting:
    | { current: () => boolean; stopPlugins: () => void; stopBoard: () => void }
    | undefined;

  function clear() {
    waiting?.stopPlugins();
    waiting?.stopBoard();
    waiting = undefined;
    focus.length = 0;
    dock = undefined;
    appliedDock = undefined;
  }

  function drain(incoming?: BoardCommandEvent) {
    if (waiting && !waiting.current()) {
      clear();
      if (!incoming) {
        return;
      }
    }
    if (incoming?.command.kind === "focus_tab") {
      focus.push(incoming);
    } else if (incoming) {
      dock = incoming;
    }
    const board = visibleBoardSnapshot(provider.snapshot$.value, plugins);
    const ready = (tabId: string) => {
      if (plugins?.registryStatus !== "pending" || isNativeMobileHost()) {
        return true;
      }
      const widgets = board.widgets.filter((widget) => widget.tabId === tabId);
      return !widgets.length || widgets.some((widget) => !widgetVisibilityPending(widget, plugins));
    };

    for (let i = focus.length - 1; i >= 0; i--) {
      const event = focus[i]!;
      const { command } = event;
      if (command.kind !== "focus_tab" || !board.tabs.some((tab) => tab.tabId === command.tabId)) {
        focus.splice(i, 1);
      } else if (ready(command.tabId)) {
        focus.splice(0, i + 1);
        handle(event);
        appliedDock = undefined;
        break;
      }
    }
    const target = dock && dockTabId?.();
    if (dock && dock !== appliedDock && target && ready(target)) {
      handle(dock);
      appliedDock = dock;
    }
    if (plugins && (focus.length || (target && dock !== appliedDock))) {
      waiting = {
        current: captureSelection(),
        stopPlugins: waiting?.stopPlugins ?? plugins.subscribe(() => drain()),
        stopBoard: waiting?.stopBoard ?? provider.snapshot$.subscribe(() => drain()),
      };
      return;
    }
    clear();
  }

  const stop = provider.events.subscribe(drain);
  return () => {
    stop();
    clear();
  };
}
