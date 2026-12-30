import type {
  SidebarDock,
  SidebarLayout,
  SidebarPanel,
  SidebarSlotId,
} from "./sidebar-layout-types.ts";

export const SIDEBAR_MIN_WIDTH_PX = 260;
export const SIDEBAR_MIN_HEIGHT_PX = 220;
const SIDEBAR_MAX_WIDTH_PX = 1_200;
const SIDEBAR_MAX_HEIGHT_PX = 800;
const SIDEBAR_MAIN_MIN_WIDTH_PX = 312;
export const SIDEBAR_NARROW_BREAKPOINT_PX = 680;
const SIDEBAR_DIVIDER_WIDTH_PX = 12;
const SIDEBAR_STACKED_MAIN_MIN_HEIGHT_PX = 200;
const SIDEBAR_STACKED_HEADER_HEIGHT_PX = 44;
const SIDEBAR_STACKED_NATIVE_HEADER_HEIGHT_PX = 52;
const SIDEBAR_STACKED_MAX_HEIGHT_RATIO = 0.6;

export function clampWidth(width: number): number {
  return Math.min(SIDEBAR_MAX_WIDTH_PX, Math.max(SIDEBAR_MIN_WIDTH_PX, width));
}

export function clampHeight(height: number): number {
  return Math.min(SIDEBAR_MAX_HEIGHT_PX, Math.max(SIDEBAR_MIN_HEIGHT_PX, height));
}

export function sidebarDock(layout: SidebarLayout): SidebarDock {
  return layout.dock === "bottom" || layout.dock === "left" ? layout.dock : "right";
}

export function sidebarMainPanel(layout: SidebarLayout): SidebarPanel | undefined {
  return layout.columns[0]?.panels.find((panel) => panel.id === layout.mainPanelId);
}

export function sidebarSidePanels(layout: SidebarLayout): SidebarPanel[] {
  return layout.columns[0]?.panels.filter((panel) => panel.id !== layout.mainPanelId) ?? [];
}

export function sidebarActivePanel(layout: SidebarLayout): SidebarPanel | undefined {
  return sidebarSidePanels(layout).find((panel) => panel.id === layout.columns[0]?.activePanelId);
}

export function isSidebarSlotVisible(layout: SidebarLayout, slot: SidebarSlotId): boolean {
  if (layout.expanded && layout.expandedSide) {
    return layout.open === true && sidebarActivePanel(layout)?.slot === slot;
  }
  if ((sidebarMainPanel(layout)?.slot ?? "conversation") === slot) {
    return true;
  }
  return layout.open === true && !layout.expanded && sidebarActivePanel(layout)?.slot === slot;
}

export function fitSidebarLayout(
  layout: SidebarLayout,
  availableWidth: number,
): SidebarLayout | null {
  if (!Number.isFinite(availableWidth) || availableWidth <= 0) {
    return layout;
  }
  const column = layout.columns[0];
  if (!column) {
    return layout;
  }
  if (sidebarDock(layout) === "bottom") {
    const height = clampHeight(column.height);
    return layout.columns.length === 1 && height === column.height
      ? layout
      : { ...layout, columns: [{ ...column, height }] };
  }
  const maxColumnWidth = Math.max(
    SIDEBAR_MIN_WIDTH_PX,
    Math.min(SIDEBAR_MAX_WIDTH_PX, availableWidth * 0.6),
  );
  const budget = Math.max(0, availableWidth - SIDEBAR_MAIN_MIN_WIDTH_PX - SIDEBAR_DIVIDER_WIDTH_PX);
  if (SIDEBAR_MIN_WIDTH_PX > budget) {
    return null;
  }
  const width = Math.min(maxColumnWidth, budget, clampWidth(column.width));
  return layout.columns.length === 1 && width === column.width
    ? layout
    : { ...layout, columns: [{ ...column, width }] };
}

function stackedHeaderHeight(): number {
  const root = typeof document === "undefined" ? null : document.documentElement;
  if (
    !root?.classList.contains("openclaw-native-macos") &&
    !root?.classList.contains("openclaw-native-desktop")
  ) {
    return SIDEBAR_STACKED_HEADER_HEIGHT_PX;
  }
  return (
    Number.parseFloat(
      getComputedStyle(root).getPropertyValue("--openclaw-native-titlebar-height"),
    ) || SIDEBAR_STACKED_NATIVE_HEADER_HEIGHT_PX
  );
}

function stackedBodiesHeight(paneHeight: number): number {
  return paneHeight - 2 * stackedHeaderHeight() - SIDEBAR_DIVIDER_WIDTH_PX;
}

export function stackedPanelHeightLimit(paneHeight: number): number {
  const bodies = stackedBodiesHeight(paneHeight);
  return Math.min(
    bodies * SIDEBAR_STACKED_MAX_HEIGHT_RATIO,
    bodies - SIDEBAR_STACKED_MAIN_MIN_HEIGHT_PX,
  );
}

function stackedBodiesFit(savedHeight: number, paneHeight: number): boolean {
  const bodies = stackedBodiesHeight(paneHeight);
  const panel = Math.min(clampHeight(savedHeight), bodies * SIDEBAR_STACKED_MAX_HEIGHT_RATIO);
  return panel >= SIDEBAR_MIN_HEIGHT_PX && bodies - panel >= SIDEBAR_STACKED_MAIN_MIN_HEIGHT_PX;
}

export function stackSidebarLayout(
  layout: SidebarLayout,
  paneWidth: number,
  preferredWidth?: number,
  paneHeight = Number.POSITIVE_INFINITY,
): SidebarLayout {
  const column = layout.columns[0];
  const dock = sidebarDock(layout);
  const conversationInMain = (sidebarMainPanel(layout)?.slot ?? "conversation") === "conversation";
  if (
    !column ||
    layout.expanded ||
    dock === "bottom" ||
    !stackedBodiesFit(column.height, paneHeight) ||
    !Number.isFinite(paneWidth) ||
    paneWidth <= 0 ||
    (!conversationInMain && sidebarActivePanel(layout)?.slot !== "conversation")
  ) {
    return layout;
  }
  const savedWidth = preferredWidth ?? column.width;
  const width = (fitSidebarLayout(layout, paneWidth) ?? layout).columns[0]!.width;
  const besideWidth = paneWidth - SIDEBAR_DIVIDER_WIDTH_PX;
  const squeezed = conversationInMain
    ? besideWidth - width < SIDEBAR_MAIN_MIN_WIDTH_PX
    : savedWidth >= SIDEBAR_MAIN_MIN_WIDTH_PX &&
      Math.min(width, besideWidth) < SIDEBAR_MAIN_MIN_WIDTH_PX;
  if (!squeezed) {
    return layout;
  }
  const stacked: SidebarLayout = { ...layout, dock: "bottom", stackedFrom: dock };
  const conversation = column.panels.find((panel) => panel.slot === "conversation");
  return conversationInMain || !conversation
    ? stacked
    : {
        ...stacked,
        stackedMainPanelId: layout.mainPanelId,
        mainPanelId: conversation.id,
        columns: [{ ...column, activePanelId: layout.mainPanelId! }],
      };
}

export function unstackSidebarLayout(presented: SidebarLayout): SidebarLayout {
  const { stackedFrom, stackedMainPanelId, ...layout } = presented;
  if (!stackedFrom) {
    return presented;
  }
  if (!stackedMainPanelId) {
    return { ...layout, dock: stackedFrom };
  }
  return {
    ...layout,
    dock: stackedFrom,
    mainPanelId: stackedMainPanelId,
    columns: [{ ...layout.columns[0]!, activePanelId: layout.mainPanelId! }],
  };
}

export function initializeBrowserSidebarWidth(
  layout: SidebarLayout,
  availableWidth: number,
  chatWidth: number,
): SidebarLayout {
  const column = layout.columns[0];
  if (
    !column?.browserWidthPending ||
    !layout.open ||
    layout.expanded ||
    sidebarDock(layout) === "bottom" ||
    (sidebarMainPanel(layout)?.slot ?? "conversation") !== "conversation" ||
    sidebarActivePanel(layout)?.slot !== "browser" ||
    !Number.isFinite(availableWidth) ||
    availableWidth < SIDEBAR_NARROW_BREAKPOINT_PX ||
    !Number.isFinite(chatWidth) ||
    chatWidth <= 0
  ) {
    return layout;
  }
  const nextColumn = { ...column };
  const contentWidth = availableWidth - SIDEBAR_DIVIDER_WIDTH_PX;
  nextColumn.width = Math.max(column.width, contentWidth - Math.min(chatWidth, contentWidth / 2));
  delete nextColumn.browserWidthPending;
  return fitSidebarLayout({ ...layout, columns: [nextColumn] }, availableWidth) ?? layout;
}

export function sidebarConversationProjection(
  presented: SidebarLayout,
  presentation: "desktop" | "mobile" | undefined,
  paneHeight?: number,
): ((paneWidth: number) => number | null) | null {
  const layout = unstackSidebarLayout(presented);
  const conversationInMain = (sidebarMainPanel(layout)?.slot ?? "conversation") === "conversation";
  if (
    presentation === "mobile" ||
    layout.open !== true ||
    layout.expanded === true ||
    sidebarDock(layout) === "bottom" ||
    (!conversationInMain && sidebarActivePanel(layout)?.slot !== "conversation")
  ) {
    return null;
  }
  return (paneWidth) => {
    if (presentation !== "desktop" && paneWidth < SIDEBAR_NARROW_BREAKPOINT_PX) {
      return null;
    }
    if (
      presentation === "desktop" &&
      stackSidebarLayout(layout, paneWidth, undefined, paneHeight).stackedFrom
    ) {
      return paneWidth;
    }
    const column = (fitSidebarLayout(layout, paneWidth) ?? layout).columns[0];
    if (!column) {
      return paneWidth;
    }
    return conversationInMain
      ? Math.max(0, paneWidth - column.width - SIDEBAR_DIVIDER_WIDTH_PX)
      : Math.min(paneWidth, column.width);
  };
}
