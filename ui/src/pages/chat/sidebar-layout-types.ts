export type SidebarSlotId =
  | "browser"
  | "link-reader"
  | "companion"
  | "context"
  | "conversation"
  | "dashboard"
  | "desktop"
  | "detail"
  | "discussion"
  | "portal"
  | "processes"
  | "subagents"
  | "terminal"
  | "workspace"
  | `plugin:${string}/${string}`;
export type SidebarPanel = {
  id: string;
  slot: SidebarSlotId;
  environmentId?: string;
  portalId?: string;
};
export type SidebarDock = "bottom" | "left" | "right";
export type SidebarColumn = {
  id: string;
  side: "right";
  panels: SidebarPanel[];
  activePanelId: string;
  height: number;
  width: number;
  browserWidthPending?: true;
};
export type SidebarLayout = {
  columns: SidebarColumn[];
  newTab?: { id: string; index: number; returnPanelId?: string };
  mainPanelId?: string;
  dock?: SidebarDock;
  stackedFrom?: SidebarDock;
  stackedMainPanelId?: string;
  open?: boolean;
  expanded?: boolean;
  dashboardPresentationOverride?: "split" | "expanded" | null;
  expandedSide?: boolean;
  resourceAutoOpenDismissed?: boolean;
};
