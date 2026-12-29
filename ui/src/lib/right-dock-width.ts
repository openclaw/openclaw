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

export function hasSessionShellDock() {
  return [...openDocks].some(({ prefix }) => prefix === "terminal" || prefix === "assistant");
}

// Browser, Desktop and Link Reader unmount on session routes. Only these
// shell docks can still need the space gained by auto-collapsing navigation.
export function hasSessionRightDock() {
  return chatPanelWidth() > 0 || hasSessionShellDock();
}

type ChatPanelFootprint = {
  width: number;
  fraction: number;
  project: (paneWidth: number) => number;
  key: unknown;
};

export type ChatPanelReservation = {
  readonly width: number;
  readonly fraction: number;
  readonly project: (paneWidth: number) => number;
  readonly key: unknown;
};

const chatPanels = new Map<Element, ChatPanelFootprint>();
const chatPanelListeners = new Set<() => void>();

export function chatPanelWidth() {
  return Math.max(0, ...[...chatPanels.values()].map(({ width }) => width));
}

export function chatPanelAvailableWidth(centerWidth: number) {
  let available = centerWidth;
  for (const { fraction, project } of chatPanels.values()) {
    available = Math.min(available, centerWidth * fraction - project(centerWidth * fraction));
  }
  return available;
}

export function chatPanelCollapseWidth(centerWidth: number, foldedCenterWidth: number) {
  let available: number | null = null;
  for (const { fraction, project } of chatPanels.values()) {
    const openWidth = centerWidth * fraction - project(centerWidth * fraction);
    const foldedWidth = foldedCenterWidth * fraction - project(foldedCenterWidth * fraction);
    if (foldedWidth > openWidth) {
      available = available === null ? openWidth : Math.min(available, openWidth);
    }
  }
  return available;
}

export function reserveChatPanel(chat: Element, reservation: ChatPanelReservation | null) {
  const previous = chatPanels.get(chat);
  if (!reservation || reservation.width <= 0) {
    if (!previous) {
      return;
    }
    chatPanels.delete(chat);
  } else {
    const { width, fraction, project, key } = reservation;
    if (previous?.width === width && previous.fraction === fraction && previous.key === key) {
      return;
    }
    chatPanels.set(chat, { width, fraction, project, key });
  }
  chatPanelListeners.forEach((listener) => listener());
}

export function onChatPanelResize(listener: () => void) {
  chatPanelListeners.add(listener);
  return () => void chatPanelListeners.delete(listener);
}
