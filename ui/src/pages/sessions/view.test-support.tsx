import { createSignal } from "solid-js";
import type { SessionsListResult } from "../../api/types.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import type { SessionsProps } from "./view-types.ts";
import { SessionsView } from "./view.tsx";

export function buildResult(
  session: SessionsListResult["sessions"][number],
  defaults?: Partial<SessionsListResult["defaults"]>,
): SessionsListResult {
  return {
    ts: Date.now(),
    path: "(multiple)",
    count: 1,
    defaults: { modelProvider: null, model: null, contextTokens: null, ...defaults },
    sessions: [session],
  };
}

export function buildMultiResult(sessions: SessionsListResult["sessions"]): SessionsListResult {
  return {
    ts: Date.now(),
    path: "(multiple)",
    count: sessions.length,
    defaults: { modelProvider: null, model: null, contextTokens: null },
    sessions,
  };
}

export function buildProps(result: SessionsListResult): SessionsProps {
  return {
    loading: false,
    roster: null,
    personalSidebarEntries: [],
    gatewayTimedPins: false,
    refreshing: false,
    preparingArchivedDelete: false,
    refreshDisabled: false,
    agentId: "main",
    viewerProfileId: "profile-ada",
    allAgentsScope: true,
    mainKey: "main",
    result,
    error: null,
    activeMinutes: "",
    limit: "120",
    includeGlobal: false,
    includeUnknown: false,
    statusFilter: "active",
    basePath: "",
    searchQuery: "",
    deviceFilter: null,
    deviceOptions: [],
    onFiltersOpen: () => undefined,
    groupFilter: null,
    ownerFilter: null,
    ownerOptions: [],
    transcriptSearchAvailable: true,
    transcriptSearchQuery: "",
    transcriptSearch: null,
    agentIdentityById: {},
    agents: [],
    sortColumn: "updated",
    sortDir: "desc",
    groupBy: "none",
    personGroupingAvailable: true,
    categoryCatalog: [],
    visibleRows: 50,
    selectedKeys: new Set<string>(),
    sessionMenu: null,
    onFiltersChange: () => undefined,
    onClearFilters: () => undefined,
    onSearchChange: () => undefined,
    onTranscriptSearchChange: () => undefined,
    onTranscriptSearch: () => undefined,
    onClearTranscriptSearch: () => undefined,
    onNavigateToChat: () => undefined,
    onNavigateToMessage: () => undefined,
    onSortChange: () => undefined,
    onGroupByChange: () => undefined,
    onAssignCategory: async () => undefined,
    onRequestNewCategory: () => undefined,
    onShowMore: () => undefined,
    onRefresh: () => undefined,
    onStatusFilterChange: () => undefined,
    onDeleteAllArchived: () => undefined,
    onToggleSelect: () => undefined,
    onSelectPage: () => undefined,
    onDeselectPage: () => undefined,
    onDeselectAll: () => undefined,
    onDeleteSelected: () => undefined,
    onArchive: async () => undefined,
    onArchiveSelected: async () => undefined,
    onRestoreSelected: async () => undefined,
    onOpenSessionMenu: () => undefined,
  };
}

const sessionViews = new Map<
  HTMLElement,
  { update: (props: SessionsProps) => void; dispose: () => void }
>();

export function renderSessionsView(initial: SessionsProps, container: HTMLElement) {
  const existing = sessionViews.get(container);
  if (existing) {
    existing.update(initial);
  } else {
    const [props, setProps] = createSignal(initial);
    const { unmount: dispose } = mountSolid(() => <SessionsView {...props()} />, { container });
    sessionViews.set(container, { update: (next) => setProps(next), dispose });
  }
  flush();
}

export function disposeSessionViews() {
  for (const view of sessionViews.values()) {
    view.dispose();
  }
  sessionViews.clear();
}
