import type { AgentsListResult, SessionsListResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import type { DashboardsDisplay } from "../../app/settings-contract.ts";
import type { DashboardReturnFilters, DashboardReturnRequest } from "./gallery-return.ts";

export type DashboardGalleryFilters = DashboardsDisplay & DashboardReturnFilters;

export type DashboardGalleryHandlers = {
  onFilterChange: (filter: Partial<DashboardGalleryFilters>) => void;
  onNavigate?: ApplicationContext["navigate"];
  onOpenEntry?: (key: string, link: HTMLAnchorElement) => (() => void) | undefined;
  onReturnComplete?: (
    entry: DashboardReturnRequest | undefined,
    outcome: "restored" | "blocked" | "unavailable",
  ) => void;
  /** Whether the dashboard is pinned to the sidebar rail; reactive. */
  isPinned?: (sessionKey: string) => boolean;
  onTogglePin?: (sessionKey: string) => void;
};

export type DashboardsRouteData = {
  result: SessionsListResult | null;
  error: string | null;
  basePath: string;
  fallbackAgentId: string;
  /** The agent roster, for agent authors' names. */
  agents: AgentsListResult["agents"];
  mainKey: string;
  globalScope: boolean;
};
