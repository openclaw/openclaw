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

export type ChatPanelReservation = {
  readonly paneWidth: (centerWidth: number) => number;
  readonly paneKey: string;
  readonly conversationWidth: (paneWidth: number) => number | null;
  readonly key: unknown;
};

const chatPanels = new Map<Element, ChatPanelReservation>();
const chatPanelListeners = new Set<() => void>();
let restoredChatFold = false;

export function reserveRestoredPanel(folded: boolean) {
  restoredChatFold = folded;
}

export function retireRestoredPanel() {
  if (restoredChatFold) {
    restoredChatFold = false;
    chatPanelListeners.forEach((listener) => listener());
  }
}

export function hasChatPanel() {
  return chatPanels.size > 0 || restoredChatFold;
}

export function chatPanelCollapseWidth(centerWidth: number, foldedCenterWidth: number) {
  let available: number | null = chatPanels.size === 0 && restoredChatFold ? 0 : null;
  let narrowestOpen = Infinity;
  let narrowestFolded = Infinity;
  for (const { paneWidth, conversationWidth } of chatPanels.values()) {
    const open = conversationWidth(paneWidth(centerWidth));
    const folded = conversationWidth(paneWidth(foldedCenterWidth));
    if (open === null || folded === null) {
      continue;
    }
    narrowestOpen = Math.min(narrowestOpen, open);
    narrowestFolded = Math.min(narrowestFolded, folded);
    if (folded > open) {
      available = available === null ? open : Math.min(available, open);
    }
  }
  return narrowestFolded < narrowestOpen ? null : available;
}

export function reserveChatPanel(chat: Element, reservation: ChatPanelReservation | null) {
  const previous = chatPanels.get(chat);
  if (!reservation) {
    if (!previous) {
      return;
    }
    chatPanels.delete(chat);
  } else {
    if (previous?.paneKey === reservation.paneKey && previous.key === reservation.key) {
      return;
    }
    restoredChatFold = false;
    chatPanels.set(chat, reservation);
  }
  chatPanelListeners.forEach((listener) => listener());
}

export function onChatPanelResize(listener: () => void) {
  chatPanelListeners.add(listener);
  return () => void chatPanelListeners.delete(listener);
}
