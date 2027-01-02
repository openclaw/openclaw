import { gatewayOriginScope } from "@openclaw/gateway-client/browser";
import { asNullableObjectRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionParticipant } from "../../../packages/gateway-protocol/src/schema/session-participant.js";
import type {
  SessionPlacementDiskSpace,
  SessionPlacementMachine,
} from "../../../packages/gateway-protocol/src/schema/session-placement.js";
import type { SessionCatalogPullRequestSummary } from "../../../packages/gateway-protocol/src/schema/sessions-catalog.js";
import type { SessionsPatchParams } from "../../../packages/gateway-protocol/src/schema/sessions-patch.js";
import type { SessionVisibility } from "../../../packages/gateway-protocol/src/schema/sessions-sharing.js";
import type {
  SessionObserverDigest,
  SessionCreatedActor,
  SessionOwner,
} from "../../../packages/gateway-protocol/src/schema/sessions.js";
import type { GatewayBrowserClient, GatewayEventFrame } from "../api/gateway.ts";
import type { GatewaySessionRow, SessionRunStatus } from "../api/types.ts";
import type { SidebarZoneEntry } from "../app-navigation.ts";
import type { ApplicationContext } from "../app/context.ts";
import type { BoardFace } from "../lib/board/settings.ts";
import type { SessionRowAttention } from "../lib/session-attention.ts";
import type { SessionChannelPresentation } from "../lib/session-channel.ts";
import type { SessionWorkContext } from "../lib/session-display.ts";
import type {
  SessionMethodAccess,
  SessionMethodAccessRequest,
} from "../lib/session-method-access.ts";
import {
  normalizeCatalogProjectGrouping,
  type CatalogProjectGrouping,
} from "../lib/sessions/catalog-project-grouping.ts";
import {
  normalizeSidebarSessionsGrouping,
  projectSessionGroupId,
  splitSidebarProjectRows,
  type SidebarSessionSection,
  type SidebarSessionsGrouping,
} from "../lib/sessions/grouping.ts";
import type { SessionCapability } from "../lib/sessions/index.ts";
import { isSessionSnoozed } from "../lib/sessions/session-snooze.ts";
import { getSafeLocalStorage } from "../local-storage.ts";
import {
  NO_SIDEBAR_ROUTE_SELECTION,
  sidebarRouteBelow,
  type SidebarRouteSelection,
} from "./app-sidebar-route-selection.ts";
import type { CloudWorkerStopAction } from "./cloud-worker-stop.ts";

type SidebarAttentionRequest = {
  kind: "question" | "approval";
  id: string;
  preview: string;
  count: number;
  createdAtMs: number;
};

export type SidebarSessionAttention =
  | SessionRowAttention
  | { kind: "question"; requests: readonly SidebarAttentionRequest[] }
  | { kind: "approval"; requests: readonly SidebarAttentionRequest[] };

export const SIDEBAR_SESSION_NO_ATTENTION: SidebarSessionAttention = { kind: "none" };

const SIDEBAR_SESSION_ATTENTION_PRIORITY: Record<SidebarSessionAttention["kind"], number> = {
  question: 3,
  approval: 3,
  agent: 2,
  error: 1,
  none: 0,
};

export function summarizeSidebarSessionAttention(
  values: readonly SidebarSessionAttention[],
): SidebarSessionAttention {
  const pending = values
    .flatMap((attention) =>
      attention.kind === "question" || attention.kind === "approval" ? attention.requests : [],
    )
    .toSorted(
      (a, b) =>
        a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id) || a.kind.localeCompare(b.kind),
    );
  const first = pending[0];
  if (first) {
    return {
      kind: first.kind,
      requests: [
        ...new Map(pending.map((request) => [`${request.kind}:${request.id}`, request])).values(),
      ],
    };
  }
  return (
    values.toSorted(
      (a, b) =>
        SIDEBAR_SESSION_ATTENTION_PRIORITY[b.kind] - SIDEBAR_SESSION_ATTENTION_PRIORITY[a.kind],
    )[0] ?? SIDEBAR_SESSION_NO_ATTENTION
  );
}

export function sidebarNarrationPayload(event: GatewayEventFrame): Record<string, unknown> | null {
  switch (event.event) {
    case "chat":
    case "session.narration":
    case "session.observer":
      return asNullableObjectRecord(event.payload);
    case "agent":
    case "session.tool": {
      const payload = asNullableObjectRecord(event.payload);
      return payload?.stream === "tool" ||
        payload?.stream === "item" ||
        payload?.stream === "lifecycle"
        ? payload
        : null;
    }
    default:
      return null;
  }
}

export type SidebarToolActivity = {
  name: string;
  itemId?: string;
  toolCallId?: string;
  text?: string;
};

export type SidebarRecentSession = Readonly<{
  key: string;
  agentId?: string;
  sessionId?: string;
  displayName?: string;
  titlePending?: boolean;
  incognito?: boolean;
  createdActor?: SessionCreatedActor;
  owner?: SessionOwner;
  participants?: SessionParticipant[];
  expandedParticipants?: SessionParticipant[];
  participantCount?: number;
  archivedBy?: SessionCreatedActor;
  label: string;
  userLabel?: string;
  renameValue: string;
  subtitle?: string;
  snapshotSubtitle?: { subtitle?: string; narration?: string; toolName?: string };
  workContext?: SessionWorkContext;
  hasActiveRun: boolean;
  backgroundProcessCount?: number;
  yieldWaitReasons?: GatewaySessionRow["yieldWaitReasons"];
  subagentRunState?: GatewaySessionRow["subagentRunState"];
  isRunVisuallyActive?: boolean;
  gatewayHasActiveRun?: boolean;
  hasActiveSubagentRun?: boolean;
  activeRunIds?: readonly string[];
  modelSelectionLocked: boolean;
  kind?: string;
  pinned: boolean;
  pinnable: boolean;
  hasSidebarParent?: boolean;
  offPageRoot?: boolean;
  /** Parents with links outside the Involving me roster; observed even while collapsed. */
  involvementParentKeys?: readonly string[];
  sidebarRoot?: boolean;
  sidebarParentKey?: string;
  sidebarParentHidden?: boolean;
  snoozedUntil?: number;
  archived?: boolean;
  visibility?: SessionVisibility;
  sharingRole?: GatewaySessionRow["sharingRole"];
  communication?: GatewaySessionRow["communication"];
  effectiveCommunication?: GatewaySessionRow["effectiveCommunication"];
  draftOwnedBySelf?: boolean;
  category?: string;
  icon?: string;
  color?: string;
  channelAvatarUrl?: string;
  boardFace?: BoardFace;
  channel?: string;
  channelSession?: boolean;
  channelPresentation?: SessionChannelPresentation;
  workSession?: boolean;
  worktreeId?: string;
  workspaceKind?: "worktree" | "checkout";
  execNode?: string;
  placementState?: NonNullable<GatewaySessionRow["placement"]>["state"];
  placementProviderId?: string;
  placementProfileId?: string;
  placementMachine?: SessionPlacementMachine;
  diskSpaceStatus?: SessionPlacementDiskSpace["status"];
  workspaceConflictCount?: number;
  cloudWorkerStopAction: CloudWorkerStopAction | null;
  hasAutomation: boolean;
  pullRequest?: SessionCatalogPullRequestSummary;
  snapshot?: import("./sidebar-snapshot-data.ts").SidebarSnapshotSession["state"];
  outboxAttentionCount?: number;
  hasComposerDraft?: boolean;
  unread: boolean;
  hiddenFromInvolvingMe?: boolean;
  lastMessagePreview?: string;
  lastReadAt?: number;
  attention: SidebarSessionAttention;
  ownAttention?: SidebarSessionAttention;
  ownWorkspaceConflictCount?: number;
  unreadChildCount?: number;
  queuedChildCount?: number;
  unreadHiddenRuns?: readonly SidebarRecentSession[];
  subagentSummary?: Pick<
    SidebarRecentSession,
    | "attention"
    | "unreadChildCount"
    | "unreadHiddenRuns"
    | "queuedChildCount"
    | "runningChildCount"
    | "workspaceConflictCount"
  >;
  agentStatusNote?: string;
  observerDigest?: Pick<
    SessionObserverDigest,
    "agentId" | "runId" | "headline" | "health" | "updatedAt" | "revision"
  >;
  parentSessionKey?: string;
  spawnedBy?: string;
  forkSource?: { sessionKey: string; sessionId: string; entryId?: string };
  isSideChat?: boolean;
  status?: SessionRunStatus;
  lastRunError?: string;
  createdAt?: number;
  startedAt?: number;
  updatedAt?: number | null;
  endedAt?: number;
  childSessionKeys: readonly string[];
  hasSidebarMoves?: boolean;
  childLoadParentKeys?: readonly string[];
  children: readonly SidebarRecentSession[];
  isChild: boolean;
  loadingChildren: boolean;
  hasRunningDescendant?: boolean;
  runningChildCount: number;
}>;

export type SidebarSessionHovercardRow = Pick<
  SidebarRecentSession,
  | "boardFace"
  | "createdActor"
  | "createdAt"
  | "channelAvatarUrl"
  | "channelPresentation"
  | "color"
  | "endedAt"
  | "hasAutomation"
  | "hasActiveRun"
  | "gatewayHasActiveRun"
  | "hasActiveSubagentRun"
  | "lastRunError"
  | "label"
  | "expandedParticipants"
  | "participantCount"
  | "participants"
  | "placementProviderId"
  | "placementProfileId"
  | "placementMachine"
  | "status"
  | "startedAt"
  | "updatedAt"
  | "workContext"
> &
  Partial<Pick<SidebarRecentSession, "attention">>;

export function childShowsParentWorking(
  child: Pick<
    SidebarRecentSession,
    "isRunVisuallyActive" | "hasActiveRun" | "backgroundProcessCount" | "subagentRunState"
  >,
): boolean {
  return (
    (child.isRunVisuallyActive ?? child.hasActiveRun) ||
    (child.subagentRunState === "paused" && (child.backgroundProcessCount ?? 0) > 0)
  );
}

export function summarizeTeamSessionSlots(
  rows: readonly SidebarRecentSession[],
  includeChildren: boolean,
) {
  const attention = summarizeSidebarSessionAttention(
    rows.flatMap((row) =>
      includeChildren
        ? [row.attention]
        : [
            row.ownAttention ?? row.attention,
            ...(row.subagentSummary ? [row.subagentSummary.attention] : []),
          ],
    ),
  );
  let active = 0;
  let queued = 0;
  let unread = 0;
  let failed = false;
  for (const row of rows) {
    const children = includeChildren ? row : row.subagentSummary;
    const visuallyActive = row.isRunVisuallyActive ?? row.hasActiveRun;
    active += Number(childShowsParentWorking(row)) + (children?.runningChildCount ?? 0);
    queued += Number(visuallyActive && row.status === "queued") + (children?.queuedChildCount ?? 0);
    unread += Number(row.unread) + (children?.unreadChildCount ?? 0);
    failed ||= row.status === "failed" || row.status === "timeout";
  }
  return { attention, active, queued, unread, failed };
}

export const enum RowVisibilityReason {
  Any = 0,
  ActiveRun = 1,
  Attention = 2,
}

export function rowDemandsVisibility(
  row: SidebarRecentSession,
  reason: RowVisibilityReason = RowVisibilityReason.Any,
  route: SidebarRouteSelection = NO_SIDEBAR_ROUTE_SELECTION,
) {
  return reason === RowVisibilityReason.ActiveRun
    ? row.hasActiveRun || row.runningChildCount > 0
    : reason === RowVisibilityReason.Attention
      ? row.attention.kind !== "none"
      : route.highlightedKey === row.key ||
        sidebarRouteBelow(row, route) ||
        (row.yieldWaitReasons?.length ?? 0) > 0 ||
        row.hasActiveRun ||
        row.runningChildCount > 0 ||
        (row.workspaceConflictCount ?? 0) > 0 ||
        row.unread ||
        (row.unreadChildCount ?? 0) > 0 ||
        row.attention.kind !== "none";
}

const SIDEBAR_VISIBLE_CHILD_SESSION_LIMIT = 4;
export function visibleSessionChildren(params: {
  session: SidebarRecentSession;
  fullyShown: boolean;
  /** Read only for children past the limit, so short child lists do not depend on it. */
  route: () => SidebarRouteSelection;
}): readonly SidebarRecentSession[] {
  return params.fullyShown
    ? params.session.children
    : params.session.children.filter(
        (child, index) =>
          index < SIDEBAR_VISIBLE_CHILD_SESSION_LIMIT ||
          rowDemandsVisibility(child, RowVisibilityReason.Any, params.route()),
      );
}

export type SidebarSessionMenuState = {
  session: SidebarRecentSession;
  x: number;
  y: number;
};

export type SidebarSessionGroupMenuState = {
  group: string;
  x: number;
  y: number;
};

export type SidebarSessionSortMode = (typeof SIDEBAR_SESSION_SORT_OPTIONS)[number]["mode"];
export const DEFAULT_SIDEBAR_SESSION_SORT_MODE: SidebarSessionSortMode = "updated";
export type SidebarSessionStatusFilter = (typeof SIDEBAR_SESSION_STATUS_OPTIONS)[number];
export type SidebarEmptyGroupsMode = "filtering" | "always" | "never";
export type SidebarSessionOwnerFilter = {
  ownerId: string | null;
  involvingMe: boolean;
};
export type SidebarSessionsScrollState = "none" | "top" | "middle" | "bottom";

export type SidebarSectionDropTarget = {
  sectionId: string;
  position: "before" | "after";
};

export type SidebarSessionMutationScope = {
  epoch: number;
  allowDeferred?: boolean;
  context: ApplicationContext;
  gateway: ApplicationContext["gateway"];
  sessions: SessionCapability;
  client: GatewayBrowserClient;
  selectedAgentId: string;
  signal?: AbortSignal;
};

export type SidebarSessionMutationResult = "completed" | "failed" | "stale";

export type SidebarCatalogSessionMutationScope = SidebarSessionMutationScope & {
  catalogGeneration: number;
};

export type SidebarSessionPatch = Pick<
  SessionsPatchParams,
  | "expectedSidebarRoot"
  | "expectedSidebarParentKey"
  | "expectedCategory"
  | "expectedArchived"
  | "archived"
  | "pinned"
  | "sidebarRoot"
  | "sidebarParentKey"
  | "reportsToParent"
  | "snoozedUntil"
  | "unread"
  | "label"
  | "icon"
  | "color"
  | "category"
  | "communication"
>;

export const SIDEBAR_SESSION_PAGE_SIZE = 15;

/** A section without a header ignores a saved collapse, because nothing on it could undo that. */
export function isSidebarSectionCollapsed(
  section: { id: string; renderHeader: boolean },
  collapsedSections: ReadonlySet<string>,
): boolean {
  return (
    (section.renderHeader || section.id.startsWith("agent:")) && collapsedSections.has(section.id)
  );
}

/** The rows of an open section in the order drawn, without those in a closed project subgroup. */
export function visibleSectionRows(
  { project, rows }: Pick<SidebarSessionSection<SidebarRecentSession>, "project" | "rows">,
  collapsedSections: ReadonlySet<string>,
  nestProjectGroups: boolean | undefined,
): SidebarRecentSession[] {
  if (!nestProjectGroups || !project) {
    return rows;
  }
  const { direct, groups } = splitSidebarProjectRows(rows);
  return [
    ...direct,
    ...groups.flatMap(([category, members]) =>
      collapsedSections.has(projectSessionGroupId(project.path, category)) ? [] : members,
    ),
  ];
}

export function sidebarSessionPagination(grouping: SidebarSessionsGrouping, sectionId: string) {
  return {
    initialLimit: grouping === "none" && sectionId === "ungrouped" ? 30 : SIDEBAR_SESSION_PAGE_SIZE,
    key:
      sectionId.startsWith("agent:") || sectionId.startsWith("catalog")
        ? sectionId
        : `${grouping}:${sectionId}`,
  };
}

export function sidebarSessionMetaId(key: string): string {
  return `sidebar-session-meta-${encodeURIComponent(key)}`;
}

export function sidebarSessionStateId(key: string): string {
  return `sidebar-session-state-${encodeURIComponent(key)}`;
}

const SIDEBAR_SESSION_GROUPING_STORAGE_KEY = "openclaw:sidebar:sessions:grouping";
const SIDEBAR_SESSION_PROJECT_GROUPS_STORAGE_KEY = "openclaw:sidebar:sessions:project-groups";
const SIDEBAR_SESSION_CATALOG_GROUPING_STORAGE_KEY = "openclaw:sidebar:sessions:catalog-grouping";
const SIDEBAR_SESSION_SHOW_PREVIEW_STORAGE_KEY = "openclaw:sidebar:sessions:show-preview";
const SIDEBAR_SESSION_SHOW_CRON_STORAGE_KEY = "openclaw:sidebar:sessions:show-cron";
const SIDEBAR_SESSION_SHOW_SYSTEM_STORAGE_KEY = "openclaw:sidebar:sessions:show-system";
const SIDEBAR_SESSION_STATUS_FILTER_STORAGE_KEY = "openclaw:sidebar:sessions:status-filter";
const SIDEBAR_SESSION_SORT_MODE_STORAGE_KEY = "openclaw:sidebar:sessions:sort-mode";
const SIDEBAR_SESSION_COLLAPSED_SECTIONS_STORAGE_KEY =
  "openclaw:sidebar:sessions:collapsed-sections";
const SIDEBAR_HIDDEN_SESSION_CATALOGS_STORAGE_KEY = "openclaw:sidebar:sessions:hidden-catalogs";
const SIDEBAR_SESSION_OWNER_FILTER_STORAGE_PREFIX =
  "openclaw.control.sidebarSessionOwnerFilter.v1:";
export const SIDEBAR_HIDDEN_SESSION_CATALOGS_CHANGED_EVENT =
  "openclaw:sidebar-hidden-catalogs-changed";

export function loadStoredSidebarSessionsGrouping(): SidebarSessionsGrouping {
  return normalizeSidebarSessionsGrouping(
    getSafeLocalStorage()?.getItem(SIDEBAR_SESSION_GROUPING_STORAGE_KEY),
  );
}

export function loadStoredSidebarProjectGroups(): boolean {
  return getSafeLocalStorage()?.getItem(SIDEBAR_SESSION_PROJECT_GROUPS_STORAGE_KEY) === "true";
}

export function loadStoredSidebarCatalogGrouping(): CatalogProjectGrouping {
  return normalizeCatalogProjectGrouping(
    getSafeLocalStorage()?.getItem(SIDEBAR_SESSION_CATALOG_GROUPING_STORAGE_KEY),
  );
}

export function loadStoredSidebarSessionsShowCron(): boolean {
  return getSafeLocalStorage()?.getItem(SIDEBAR_SESSION_SHOW_CRON_STORAGE_KEY) === "true";
}

export function loadStoredSidebarSessionsShowPreview(): boolean {
  return getSafeLocalStorage()?.getItem(SIDEBAR_SESSION_SHOW_PREVIEW_STORAGE_KEY) === "true";
}

export function loadStoredSidebarSessionsShowSystem(): boolean {
  return getSafeLocalStorage()?.getItem(SIDEBAR_SESSION_SHOW_SYSTEM_STORAGE_KEY) === "true";
}

export function loadStoredSidebarSessionStatusFilter(): SidebarSessionStatusFilter {
  const stored = getSafeLocalStorage()?.getItem(SIDEBAR_SESSION_STATUS_FILTER_STORAGE_KEY);
  return stored === "snoozed" || stored === "archived" || stored === "all" ? stored : "active";
}

function sidebarSessionOwnerFilterStorageKey(gatewayUrl: string, selfUserId: string): string {
  return `${SIDEBAR_SESSION_OWNER_FILTER_STORAGE_PREFIX}${gatewayOriginScope(gatewayUrl)}:${encodeURIComponent(selfUserId)}`;
}

export function loadStoredSidebarSessionOwnerFilter(
  gatewayUrl: string,
  selfUserId: string,
  options: { guest?: boolean } = {},
): SidebarSessionOwnerFilter {
  const fallback = options.guest
    ? { ownerId: null, involvingMe: true }
    : { ownerId: null, involvingMe: false };
  try {
    const stored = getSafeLocalStorage()?.getItem(
      sidebarSessionOwnerFilterStorageKey(gatewayUrl, selfUserId),
    );
    if (stored === null || stored === undefined) {
      return fallback;
    }
    const ownerId = stored?.startsWith("owner:") ? stored.slice("owner:".length).trim() : "";
    return {
      ownerId: stored === "involving-me" ? null : ownerId || null,
      involvingMe: stored === "involving-me",
    };
  } catch {
    return fallback;
  }
}

export function loadStoredSidebarSessionSortMode(): SidebarSessionSortMode {
  const stored = getSafeLocalStorage()?.getItem(SIDEBAR_SESSION_SORT_MODE_STORAGE_KEY);
  return stored === "created" || stored === "updated" || stored === "people"
    ? stored
    : DEFAULT_SIDEBAR_SESSION_SORT_MODE;
}

function loadStoredSidebarStringSet(
  key: string,
  fallback: readonly string[] = [],
): ReadonlySet<string> {
  try {
    const raw = getSafeLocalStorage()?.getItem(key);
    if (raw == null) {
      return new Set(fallback);
    }
    const parsed: unknown = JSON.parse(raw);
    return new Set(
      Array.isArray(parsed)
        ? parsed.flatMap((value) => (typeof value === "string" && value ? [value] : []))
        : [],
    );
  } catch {
    return new Set(fallback);
  }
}

export function loadStoredCollapsedSessionSections(): ReadonlySet<string> {
  return loadStoredSidebarStringSet(SIDEBAR_SESSION_COLLAPSED_SECTIONS_STORAGE_KEY, ["work"]);
}

export function loadStoredHiddenSessionCatalogIds(): ReadonlySet<string> {
  return loadStoredSidebarStringSet(SIDEBAR_HIDDEN_SESSION_CATALOGS_STORAGE_KEY);
}

function storeSidebarSessionPreference(key: string, value: string): void {
  try {
    getSafeLocalStorage()?.setItem(key, value);
  } catch {}
}

export function storeSidebarSessionsGrouping(grouping: SidebarSessionsGrouping) {
  storeSidebarSessionPreference(SIDEBAR_SESSION_GROUPING_STORAGE_KEY, grouping);
}

export function storeSidebarProjectGroups(enabled: boolean) {
  storeSidebarSessionPreference(SIDEBAR_SESSION_PROJECT_GROUPS_STORAGE_KEY, String(enabled));
}

export function storeSidebarCatalogGrouping(value: CatalogProjectGrouping) {
  getSafeLocalStorage()?.setItem(SIDEBAR_SESSION_CATALOG_GROUPING_STORAGE_KEY, value);
}

export function storeSidebarSessionsShowCron(show: boolean) {
  storeSidebarSessionPreference(SIDEBAR_SESSION_SHOW_CRON_STORAGE_KEY, String(show));
}

export function storeSidebarSessionsShowPreview(show: boolean) {
  storeSidebarSessionPreference(SIDEBAR_SESSION_SHOW_PREVIEW_STORAGE_KEY, String(show));
}

export function storeSidebarSessionsShowSystem(show: boolean) {
  storeSidebarSessionPreference(SIDEBAR_SESSION_SHOW_SYSTEM_STORAGE_KEY, String(show));
}

export function storeSidebarSessionStatusFilter(value: SidebarSessionStatusFilter) {
  storeSidebarSessionPreference(SIDEBAR_SESSION_STATUS_FILTER_STORAGE_KEY, value);
}

export function storeSidebarSessionOwnerFilter(
  gatewayUrl: string,
  selfUserId: string,
  filter: SidebarSessionOwnerFilter,
): void {
  try {
    const storage = getSafeLocalStorage();
    const key = sidebarSessionOwnerFilterStorageKey(gatewayUrl, selfUserId);
    const value = filter.involvingMe
      ? "involving-me"
      : filter.ownerId
        ? `owner:${filter.ownerId}`
        : "all";
    storage?.setItem(key, value);
  } catch {}
}

export function resolveSidebarSessionSortMode(
  mode: SidebarSessionSortMode,
  keepPeople: boolean,
): SidebarSessionSortMode {
  return mode === "people" && !keepPeople ? "created" : mode;
}

export function storeSidebarSessionSortMode(
  mode: SidebarSessionSortMode,
  peopleCapability: boolean | undefined,
): SidebarSessionSortMode {
  const resolved = resolveSidebarSessionSortMode(mode, peopleCapability !== false);
  storeSidebarSessionPreference(SIDEBAR_SESSION_SORT_MODE_STORAGE_KEY, resolved);
  return resolved;
}

export function storeCollapsedSessionSections(sections: ReadonlySet<string>) {
  storeSidebarSessionPreference(
    SIDEBAR_SESSION_COLLAPSED_SECTIONS_STORAGE_KEY,
    JSON.stringify([...sections]),
  );
}

function storeHiddenSessionCatalogIds(ids: ReadonlySet<string>) {
  getSafeLocalStorage()?.setItem(
    SIDEBAR_HIDDEN_SESSION_CATALOGS_STORAGE_KEY,
    JSON.stringify([...ids]),
  );
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(SIDEBAR_HIDDEN_SESSION_CATALOGS_CHANGED_EVENT));
  }
}

export function setStoredSessionCatalogHidden(catalogId: string, hidden: boolean) {
  const next = new Set(loadStoredHiddenSessionCatalogIds());
  if (hidden) {
    next.add(catalogId);
  } else {
    next.delete(catalogId);
  }
  storeHiddenSessionCatalogIds(next);
}

export const SIDEBAR_SESSION_SORT_OPTIONS = [
  { mode: "created", labelKey: "chat.sidebar.sortCreated" },
  { mode: "updated", labelKey: "chat.sidebar.sortUpdated" },
  { mode: "people", labelKey: "sessionsView.owners" },
] as const;

export const SIDEBAR_SESSION_STATUS_OPTIONS = ["active", "snoozed", "archived", "all"] as const;

export function sessionCatalogHostKey(catalogId: string, hostId: string): string {
  return `${catalogId}\u0000${hostId}`;
}

export type SidebarSavedPinTime = (
  row: Pick<GatewaySessionRow, "key" | "snoozedUntil">,
) => number | undefined;

function isVisibleSavedPin(row: SidebarRecentSession, now: number): boolean {
  const pinnable = row.snapshot ? row.snapshot.pinnable !== false : row.pinnable;
  return pinnable && row.archived !== true && !isSessionSnoozed(row, now);
}

export function canWriteSidebarGroups(host: {
  readSessionMutationAccess(request: SessionMethodAccessRequest): SessionMethodAccess;
}): boolean {
  return host.readSessionMutationAccess({
    method: "sessions.groups.put",
    requiredScope: "operator.write",
  }).allowed;
}

export function isListedInPinnedSection(
  row: SidebarRecentSession,
  pinnedKeys: ReadonlySet<string>,
  now: number,
): boolean {
  return pinnedKeys.has(row.key) && isVisibleSavedPin(row, now);
}

export type SidebarPinZone = {
  entries: readonly SidebarZoneEntry[];
  sessionRows: ReadonlyMap<string, SidebarRecentSession>;
};

export function sidebarPinnedSessionRows(
  zone: SidebarPinZone,
  archiveVisibility?: ApplicationContext["sessions"]["archiveVisibility"],
  now = Date.now(),
): SidebarRecentSession[] {
  return zone.entries.flatMap((entry) => {
    const row =
      entry.type === "session" && !entry.rail ? zone.sessionRows.get(entry.key) : undefined;
    return row && isVisibleSavedPin(row, now) && !archiveVisibility?.(row.key) ? [row] : [];
  });
}
