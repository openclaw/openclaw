import { browserPanelLayout } from "../components/dock-panel-layout.ts";

export const MIN_PAGE_WIDTH = 480;
let sidebarWidth = 0;

type RightDock = {
  prefix: string;
  minimum: number;
  preferred: number;
  limit: number;
  update: (widthChanged: boolean) => void;
};

const openDocks = new Set<RightDock>();
let pendingBrowserWidth = 0;

// Reserve every dock's minimum first. An existing dock keeps its preferred
// width if possible and gets it back when a neighboring dock closes.
function fitDocks(changed?: RightDock) {
  let available = window.innerWidth - sidebarWidth - MIN_PAGE_WIDTH;
  if (pendingBrowserWidth) {
    available -= browserPanelLayout.minWidth;
  }
  for (const dock of openDocks) {
    available -= dock.minimum;
  }
  for (const dock of openDocks) {
    const limit = dock.minimum + Math.max(0, available);
    available -= Math.min(dock.preferred, limit) - dock.minimum;
    if (dock.limit !== limit) {
      const previous = dock.limit;
      dock.limit = limit;
      if (dock !== changed) {
        dock.update(Math.min(previous, limit) < dock.preferred);
      }
    }
  }
  if (pendingBrowserWidth) {
    const limit = browserPanelLayout.minWidth + Math.max(0, available);
    document.documentElement.style.setProperty(
      "--oc-browser-reserve-right",
      Math.min(pendingBrowserWidth, limit) + "px",
    );
  }
}

export function rightDockWidthWithBrowser(browserWidth: number) {
  let total = browserWidth;
  for (const dock of openDocks) {
    if (dock.prefix !== "browser") {
      total += dock.preferred;
    }
  }
  return total;
}

export function setShellSidebarWidth(width: number, browserWidth = 0) {
  const pending =
    browserWidth && ![...openDocks].some((dock) => dock.prefix === "browser") ? browserWidth : 0;
  if (width !== sidebarWidth || pending !== pendingBrowserWidth || pending > 0) {
    if (pendingBrowserWidth && !pending) {
      document.documentElement.style.removeProperty("--oc-browser-reserve-right");
    }
    pendingBrowserWidth = pending;
    sidebarWidth = width;
    fitDocks();
  }
}

export function rightDockResizeKeepsPeers(dock: RightDock, preferred: number) {
  if (!openDocks.has(dock)) {
    return true;
  }
  if (pendingBrowserWidth) {
    return false;
  }
  let available = window.innerWidth - sidebarWidth - MIN_PAGE_WIDTH;
  for (const open of openDocks) {
    available -= open.minimum;
  }
  for (const open of openDocks) {
    const limit = open.minimum + Math.max(0, available);
    const width = Math.min(open === dock ? preferred : open.preferred, limit);
    if (open !== dock && width !== Math.min(open.preferred, open.limit)) {
      return false;
    }
    available -= width - open.minimum;
  }
  return true;
}

export function reserveRightDock(dock: RightDock, visible: boolean) {
  if (visible) {
    if (dock.prefix === "browser") {
      pendingBrowserWidth = 0;
    }
    openDocks.add(dock);
  } else if (openDocks.delete(dock)) {
    dock.limit = Infinity;
  } else {
    return;
  }
  fitDocks(dock);
}

// Browser, Desktop and Link Reader unmount on session routes. Only these
// shell docks can still need the space gained by auto-collapsing navigation.
export function hasSessionRightDock() {
  return (
    chatPanelWidth() > 0 ||
    [...openDocks].some(({ prefix }) => prefix === "terminal" || prefix === "assistant")
  );
}

// A panel inside a chat takes its width from the page, so the page's own width
// does not show it to the shell. Each open chat reports it here instead.
const chatPanels = new Map<Element, number>();
const chatPanelListeners = new Set<() => void>();

// Split chats can be stacked, so adding their panels up would count the same width twice.
export function chatPanelWidth() {
  return Math.max(0, ...chatPanels.values());
}

export function reserveChatPanel(chat: Element, width: number) {
  if ((chatPanels.get(chat) ?? 0) === width) {
    return;
  }
  if (width > 0) {
    chatPanels.set(chat, width);
  } else {
    chatPanels.delete(chat);
  }
  chatPanelListeners.forEach((listener) => listener());
}

export function onChatPanelResize(listener: () => void) {
  chatPanelListeners.add(listener);
  return () => void chatPanelListeners.delete(listener);
}
