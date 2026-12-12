import { asNonNegativeFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { ControlUiNavigationItem } from "../../../src/plugin-sdk/control-ui.js";
import { isIncognitoSessionKey } from "../../../src/shared/incognito-session-key.js";
import type { GatewayControlUiPluginTab } from "../api/gateway.ts";
import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import {
  sidebarEntriesByKey,
  parseSidebarEntry,
  serializeSidebarEntry,
  SIDEBAR_NAV_ROUTES,
} from "../app-navigation.ts";
import { pluginTabKey } from "../app-route-paths.ts";
import type { ApplicationContext } from "../app/context.ts";
import { i18n } from "../i18n/index.ts";
import { shouldHandleNavigationClick } from "../lib/navigation-click.ts";
import { resolveSessionChannelPresentation } from "../lib/session-channel.ts";
import {
  isSessionTitlePending,
  resolveChannelSessionInfo,
  resolveSessionDisplayName,
  resolveSessionWorkContext,
  resolveSessionWorkSubtitle,
} from "../lib/session-display.ts";
import { resolveSessionRenameValue } from "../lib/session-rename.ts";
import { isSessionRunStateActive } from "../lib/session-run-state.ts";
import {
  compareSessionRowsByActivity,
  type filterVisibleSessionRows,
  resolveSessionNavigation,
  sessionMatchesVisibleSessionScope,
} from "../lib/sessions/navigation.ts";
import {
  buildAgentMainSessionKey,
  createUiSessionRowMatcher,
  isUiGlobalSessionKey,
  isAcpSessionKey,
  isSubagentSessionKey,
  isPinnableUiSessionRow,
  isUiGlobalScopeConfigured,
  readSessionDefaults,
  resolveUiConfiguredMainKey,
  resolveUiDefaultAgentId,
  resolveUiSessionRowAgentId,
  resolveUiSessionNavigationParentKey,
} from "../lib/sessions/session-key.ts";
import type { ControlUiRegistration } from "../plugins/control-ui-capability.ts";
import { sidebarPluginTabs } from "./app-sidebar-nav-menus.tsx";
import {
  SIDEBAR_SESSION_NO_ATTENTION,
  type SidebarRecentSession,
  type SidebarSessionSortMode,
  type SidebarSessionStatusFilter,
} from "./app-sidebar-session-types.ts";
import { resolveCloudWorkerStopAction } from "./cloud-worker-stop.ts";
import type { SidebarSessionRowProjection } from "./sidebar-projection-cache.ts";
import {
  restoreSnapshotSession,
  type SidebarPluginTab,
  type SidebarSnapshotModel,
} from "./sidebar-snapshot-model.ts";

type SessionRow = SessionsListResult["sessions"][number];

type SidebarSessionSortOptions = {
  sortMode: SidebarSessionSortMode;
  owners: SessionsListResult["owners"];
  createdOrder: ReadonlyMap<string, number>;
};

export function createSidebarSessionRowsComparator(
  readOptions: () => SidebarSessionSortOptions,
): (a: SessionRow, b: SessionRow) => number {
  let options: SidebarSessionSortOptions | undefined;
  let ownerLabels: Map<string, string | undefined> | undefined;
  return (a, b) => {
    // An unset agent selection can resolve through navigation itself. Empty
    // and single-row projections must not ask for sort facts before sorting.
    const input = (options ??= readOptions());
    if (input.sortMode !== "people") {
      return input.sortMode === "updated"
        ? compareSessionRowsByActivity(a, b)
        : compareSidebarSessionRowsByCreatedAt(a, b, input.createdOrder);
    }
    const ownerA = a.owner?.actor;
    const ownerB = b.owner?.actor;
    const idA = ownerA?.id?.trim() ?? "";
    const idB = ownerB?.id?.trim() ?? "";
    if (idA !== idB) {
      if (!ownerLabels) {
        ownerLabels = new Map();
        for (const owner of input.owners ?? []) {
          if (!ownerLabels.has(owner.id)) {
            ownerLabels.set(owner.id, owner.label?.trim());
          }
        }
      }
      const labelA = ownerLabels.get(idA) || ownerA?.label?.trim() || idA;
      const labelB = ownerLabels.get(idB) || ownerB?.label?.trim() || idB;
      const byOwner = labelA.localeCompare(labelB) || idA.localeCompare(idB);
      if (byOwner !== 0) {
        return byOwner;
      }
    }
    return compareSidebarSessionRowsByCreatedAt(a, b, input.createdOrder);
  };
}

function compareSidebarSessionRowsByCreatedAt(
  a: SessionRow,
  b: SessionRow,
  createdOrder: ReadonlyMap<string, number>,
): number {
  const createdAtA = asNonNegativeFiniteNumber(a.createdAt) ?? null;
  const createdAtB = asNonNegativeFiniteNumber(b.createdAt) ?? null;
  if (createdAtA !== null || createdAtB !== null) {
    if (createdAtA === null) {
      return 1;
    }
    if (createdAtB === null) {
      return -1;
    }
    const byCreatedAt = createdAtB - createdAtA;
    if (byCreatedAt !== 0) {
      return byCreatedAt;
    }
  }
  const byObservedOrder =
    (createdOrder.get(a.key) ?? Number.MAX_SAFE_INTEGER) -
    (createdOrder.get(b.key) ?? Number.MAX_SAFE_INTEGER);
  return byObservedOrder || a.key.localeCompare(b.key);
}

export type SidebarSessionNavigationState = {
  routeSessionKey: string;
  selectedAgentId: string;
  activeRowKey: string | null;
  visibleSessionRows: GatewaySessionRow[];
  routeOnlyRow?: GatewaySessionRow;
  highlightCurrentSession: boolean;
  selectionForSession: (
    row: Pick<SidebarRecentSession, "key" | "agentId" | "incognito">,
  ) => Pick<SidebarRecentSession, "active" | "visuallyActive" | "hasComposerDraft">;
  toSidebarSession: (row: SessionRow, isChild?: boolean) => SidebarRecentSession;
};

export function buildSidebarSessionNavigationState(input: {
  context: ApplicationContext | undefined;
  routeSessionKey: string;
  sessionsResult: SessionsListResult | null;
  activeSession?: GatewaySessionRow | null;
  sessionsAgentId: string | null;
  showCron: boolean;
  showSystem: boolean;
  statusFilter: SidebarSessionStatusFilter;
  compareSessions: (a: SessionRow, b: SessionRow) => number;
  projectRows?: Parameters<typeof resolveSessionNavigation>[0]["projectRows"];
  highlightCurrentSession: boolean;
  rowProjection: SidebarSessionRowProjection;
  loadingChildSessionKeys: ReadonlySet<string>;
  outboxAttentionCountForSessionKey: (sessionKey: string) => number;
  hasSessionDraft: (sessionKey: string) => boolean;
  resolveAttention: (row: GatewaySessionRow) => SidebarRecentSession["attention"];
  resolveAgentStatusNote: (row: GatewaySessionRow) => string | undefined;
}): SidebarSessionNavigationState {
  const { context } = input;
  const sessionDefaults = {
    agentsList: context?.agents.state.agentsList,
    hello: context?.gateway.snapshot.hello,
    assistantAgentId:
      context?.agentSelection.state.selectedId ?? context?.gateway.snapshot.assistantAgentId,
  };
  const defaultAgentId = resolveUiDefaultAgentId(sessionDefaults);
  const navigation = resolveSessionNavigation({
    ...sessionDefaults,
    result: input.sessionsResult,
    activeSession: input.activeSession,
    resultAgentId: input.sessionsAgentId,
    sessionKey: input.routeSessionKey,
    showCron: input.showCron,
    showSystem: input.showSystem,
    archivedFilter: input.statusFilter,
    compareSessions: input.compareSessions,
    projectRows: input.projectRows,
  });
  const matchesSession = createUiSessionRowMatcher(sessionDefaults, navigation.currentSessionKey);
  const selectionForSession: SidebarSessionNavigationState["selectionForSession"] = (row) => ({
    active: row.key === navigation.activeRowKey,
    visuallyActive: input.highlightCurrentSession && row.key === navigation.currentSessionKey,
    hasComposerDraft:
      row.incognito !== true &&
      input.hasSessionDraft(row.key) &&
      (!input.highlightCurrentSession ||
        !matchesSession(
          row.key,
          row.agentId ?? (isUiGlobalSessionKey(row.key) ? input.sessionsAgentId : undefined),
        )),
  });
  const toSidebarSession = (row: SessionRow, isChild = false): SidebarRecentSession => {
    const { active, visuallyActive, hasComposerDraft } = selectionForSession(row);
    const selfUserId = context?.gateway.snapshot.selfUser?.id;
    const isRunVisuallyActive =
      row.archived !== true &&
      (context ? context.sessions.isRunVisuallyActive(row) : isSessionRunStateActive(row));
    const workSession =
      Boolean(row.worktree || row.repository || row.execNode) ||
      context?.sessions.isPreparedWorkSession(row.key) === true;
    const pullRequest = context?.sessions.pullRequestSummary(row.key);
    const outboxAttentionCount = input.outboxAttentionCountForSessionKey(row.key);
    const agentStatusNote = input.resolveAgentStatusNote(row);
    const loadingChildren = input.loadingChildSessionKeys.has(row.key);
    return input.rowProjection.read(
      row,
      isChild,
      [
        context,
        defaultAgentId,
        selfUserId,
        i18n.getLocale(),
        active,
        visuallyActive,
        isRunVisuallyActive,
        workSession,
        pullRequest,
        outboxAttentionCount,
        hasComposerDraft,
        input.resolveAttention,
        agentStatusNote,
        loadingChildren,
      ],
      () => {
        const channelInfo = resolveChannelSessionInfo(row.key, row.channel);
        return {
          key: row.key,
          agentId: resolveUiSessionRowAgentId(row, defaultAgentId),
          sessionId: row.sessionId,
          displayName: row.displayName,
          titlePending: isSessionTitlePending(row.key, row),
          incognito: row.incognito === true || isIncognitoSessionKey(row.key),
          createdActor: row.createdActor,
          owner: row.owner,
          participants: row.participants,
          expandedParticipants: row.expandedParticipants,
          participantCount: row.participantCount,
          archivedBy: row.archivedBy,
          label: resolveSessionDisplayName(row.key, row),
          userLabel: row.label,
          renameValue: resolveSessionRenameValue(row),
          subtitle: resolveSessionWorkSubtitle(row),
          workContext: resolveSessionWorkContext(row),
          active,
          visuallyActive,
          hasActiveRun: row.archived !== true && isSessionRunStateActive(row),
          isRunVisuallyActive,
          gatewayHasActiveRun: row.hasActiveRun,
          backgroundProcessCount: row.backgroundProcessCount,
          yieldWaitReasons: row.archived ? undefined : row.yieldWaitReasons,
          subagentRunState: row.subagentRunState,
          hasActiveSubagentRun: row.hasActiveSubagentRun,
          activeRunIds: row.archived === true ? undefined : row.activeRunIds,
          modelSelectionLocked: row.modelSelectionLocked === true,
          kind: row.kind,
          pinned: row.pinned === true,
          pinnable: isPinnableUiSessionRow(row),
          sidebarRoot: row.sidebarRoot,
          snoozedUntil: row.snoozedUntil,
          archived: row.archived === true,
          visibility: row.visibility,
          sharingRole: row.sharingRole,
          communication: row.communication,
          effectiveCommunication: row.effectiveCommunication,
          draftOwnedBySelf:
            row.visibility === "draft" &&
            (row.sharingRole === "owner" ||
              Boolean(selfUserId && row.createdActor?.id === selfUserId)),
          category: normalizeOptionalString(row.category),
          icon: normalizeOptionalString(row.icon),
          color: normalizeOptionalString(row.color),
          channelAvatarUrl: normalizeOptionalString(row.channelAvatarUrl),
          boardFace: row.boardFace,
          channel: channelInfo.channel,
          channelSession: channelInfo.channelSession,
          channelPresentation: resolveSessionChannelPresentation(row),
          workSession,
          acpSession: isAcpSessionKey(row.key),
          worktreeId: row.worktree?.id,
          // A cwd or a prepared session does not prove repository identity.
          workspaceKind: row.worktree ? "worktree" : row.repository ? "checkout" : undefined,
          execNode: row.execNode,
          placementState: row.placement?.state,
          placementProviderId:
            row.placement && "providerId" in row.placement ? row.placement.providerId : undefined,
          placementProfileId:
            row.placement && "profileId" in row.placement ? row.placement.profileId : undefined,
          placementMachine:
            row.placement && "machine" in row.placement ? row.placement.machine : undefined,
          diskSpaceStatus:
            row.placement?.state === "active" ? row.placement.diskSpace?.status : undefined,
          workspaceConflictCount:
            row.placement && "workspaceResultConflict" in row.placement
              ? Math.max(
                  row.placement.workspaceResultConflict?.paths.length ?? 0,
                  row.placement.workspaceResultConflict?.totalCount ?? 0,
                ) || undefined
              : undefined,
          cloudWorkerStopAction: resolveCloudWorkerStopAction(row.placement),
          hasAutomation: row.hasAutomation === true,
          pullRequest,
          outboxAttentionCount,
          hasComposerDraft,
          unread: row.archived !== true && row.unread === true,
          hiddenFromInvolvingMe: row.hiddenFromInvolvingMe,
          lastMessagePreview: normalizeOptionalString(row.lastMessagePreview),
          lastReadAt: row.lastReadAt,
          markedUnreadAt: row.markedUnreadAt,
          lastActivityAt: row.lastActivityAt,
          attention:
            row.archived === true ? SIDEBAR_SESSION_NO_ATTENTION : input.resolveAttention(row),
          agentStatusNote,
          observerDigest: row.observerDigest,
          spawnedBy: row.spawnedBy,
          forkSource: row.forkSource,
          status: row.status,
          lastRunError: row.lastRunError,
          createdAt: row.createdAt,
          startedAt: row.startedAt,
          updatedAt: row.updatedAt,
          endedAt: row.endedAt,
          childSessionKeys:
            row.archived === true
              ? []
              : (row.childSessions ?? []).filter((key) => !isSubagentSessionKey(key)),
          children: [],
          isChild,
          loadingChildren,
          containsActiveDescendant: false,
          runningChildCount: 0,
        };
      },
    );
  };
  return {
    routeSessionKey: navigation.currentSessionKey,
    selectedAgentId: navigation.selectedAgentId,
    activeRowKey: navigation.activeRowKey,
    visibleSessionRows: navigation.visibleSessions,
    routeOnlyRow: navigation.routeOnlyRow,
    highlightCurrentSession: input.highlightCurrentSession,
    selectionForSession,
    toSidebarSession,
  };
}

export function restoreSnapshotNavigation(model: SidebarSnapshotModel, selectedKey: string) {
  const sections = model.sections.map((section) => ({
    ...section,
    rows: section.rows.map((row) => restoreSnapshotSession(row, selectedKey)),
  }));
  const visibleRows = sections.flatMap((section) => section.rows);
  const pins = model.pinnedSessions.map((row) => restoreSnapshotSession(row, selectedKey));
  const ownerScopedPinKeys = model.ownerId ? new Set(model.ownerScopedPinKeys) : null;
  const canonical = sidebarEntriesByKey(model.entries);
  return {
    sections,
    visibleRows,
    zone: {
      entries: [...canonical.values()].filter(
        (entry) =>
          !ownerScopedPinKeys ||
          entry.type !== "session" ||
          entry.rail ||
          ownerScopedPinKeys.has(entry.key),
      ),
      sidebarEntries: [...canonical.keys()],
      sessionRows: new Map([...visibleRows, ...pins].map((row) => [row.key, row])),
      pluginTabs: new Map(model.plugins.map((tab) => [tab.key, tab])),
    },
  };
}

export function buildReconciledSidebarZone(input: {
  sidebarEntries: readonly string[];
  rows: SidebarRecentSession[];
  pluginNavigation: readonly ControlUiRegistration<ControlUiNavigationItem>[];
  pluginTabs: readonly GatewayControlUiPluginTab[] | undefined;
  pendingPlugins?: Pick<SidebarSnapshotModel, "entries" | "plugins"> | null;
}) {
  const navigation = input.pluginNavigation;
  const occupiedPlacements = new Set(SIDEBAR_NAV_ROUTES.map((route) => `route:${route}`));
  const pluginTabs = new Map<string, SidebarPluginTab>(
    sidebarPluginTabs(input.pluginTabs)
      .filter(
        (tab) =>
          (!tab.placement || !occupiedPlacements.has(tab.placement)) &&
          !navigation.some(
            (entry) => entry.pluginId === tab.pluginId && entry.value.page.id === tab.id,
          ),
      )
      .map((tab) => [pluginTabKey(tab), tab]),
  );
  const sessionRows = new Map(input.rows.map((row) => [row.key, row]));
  const canonical = sidebarEntriesByKey(input.sidebarEntries);
  const navigationKeys = new Set([...pluginTabs.keys(), ...navigation.map((item) => item.key)]);
  // Unknown pins stay in preferences. Only resolved destinations render in the live zone.
  const entries = [...canonical.values()].filter((entry) =>
    entry.type === "session"
      ? sessionRows.has(entry.key)
      : entry.type === "plugin"
        ? navigationKeys.has(entry.key)
        : true,
  );
  const live = { entries, sidebarEntries: [...canonical.keys()], sessionRows, pluginTabs };
  const retained = input.pendingPlugins;
  if (retained) {
    const visible = new Set(live.entries.map(serializeSidebarEntry));
    for (const [index, key] of retained.entries.entries()) {
      const entry = parseSidebarEntry(key);
      if (entry?.type !== "plugin" || visible.has(key)) {
        continue;
      }
      const tab = retained.plugins.find((plugin) => plugin.key === entry.key);
      if (!tab) {
        continue;
      }
      live.pluginTabs.set(entry.key, tab);
      const following = retained.entries
        .slice(index + 1)
        .find((candidate) => visible.has(candidate));
      const position = following
        ? live.entries.findIndex((candidate) => serializeSidebarEntry(candidate) === following)
        : live.entries.length;
      live.entries.splice(position, 0, entry);
      visible.add(key);
    }
  }
  return live;
}

/** Multiple visible placements share one batch target and live-data owner. */
export function distinctSidebarSessionRows(
  rows: readonly SidebarRecentSession[],
): SidebarRecentSession[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.key)) {
      return false;
    }
    seen.add(row.key);
    return true;
  });
}

export function handleSidebarSessionRowClick(
  event: MouseEvent,
  session: SidebarRecentSession,
  selection: ReturnType<typeof createSidebarSessionSelection>,
  selectSession: (key: string) => void,
) {
  if (
    session.isChild
      ? !shouldHandleNavigationClick(event)
      : event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey
  ) {
    return;
  }
  if (!session.isChild && event.shiftKey) {
    event.preventDefault();
    selection.extend(session.key);
    return;
  }
  if (!session.isChild && event.altKey) {
    event.preventDefault();
    selection.toggle(session.key);
    return;
  }
  event.preventDefault();
  selection.clear(session.key);
  selectSession(session.key);
}

/** Menus read selection synchronously; the sidebar projection owns publication and parking. */
export function createSidebarSessionSelection(
  readRows: () => readonly SidebarRecentSession[],
  publish: () => void,
) {
  let selectedKeys: ReadonlySet<string> = new Set();
  let anchor: string | null = null;
  return {
    get selectedKeys() {
      return selectedKeys;
    },
    toggle(key: string) {
      const next = new Set(selectedKeys);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      selectedKeys = next;
      anchor = next.has(key) ? key : null;
      publish();
    },
    extend(key: string) {
      const rows = readRows();
      const active = rows.find((row) => row.visuallyActive || row.active);
      anchor ??= active?.key ?? key;
      const anchorIndex = rows.findIndex((row) => row.key === anchor);
      const targetIndex = rows.findIndex((row) => row.key === key);
      if (anchorIndex === -1 || targetIndex === -1) {
        selectedKeys = new Set([key]);
        anchor = key;
      } else {
        const [start, end] =
          anchorIndex <= targetIndex ? [anchorIndex, targetIndex] : [targetIndex, anchorIndex];
        selectedKeys = new Set(rows.slice(start, end + 1).map((row) => row.key));
      }
      publish();
    },
    clear(this: void, key: string | null = null) {
      anchor = key;
      if (selectedKeys.size > 0) {
        selectedKeys = new Set();
        publish();
      }
    },
  };
}

export function collectSidebarSessionRowsByKey(input: {
  rows: readonly GatewaySessionRow[];
  childRowsByParent: Readonly<Record<string, readonly GatewaySessionRow[]>>;
}): ReadonlyMap<string, GatewaySessionRow> {
  return new Map(
    [...Object.values(input.childRowsByParent).flat(), ...input.rows].map((row) => [row.key, row]),
  );
}

export function collectCategorizedChildRootRows(input: {
  rows: readonly GatewaySessionRow[];
  scopedRoots: readonly GatewaySessionRow[];
  visibilityOptions: Parameters<typeof filterVisibleSessionRows>[1];
}): GatewaySessionRow[] {
  const scopedRootKeys = new Set(input.scopedRoots.map((row) => row.key));
  return input.rows.filter(
    (row) =>
      !scopedRootKeys.has(row.key) &&
      !isSubagentSessionKey(row.key) &&
      (row.sidebarRoot === true || normalizeOptionalString(row.category) != null) &&
      resolveUiSessionNavigationParentKey(row) != null &&
      sessionMatchesVisibleSessionScope(row, input.visibilityOptions),
  );
}

export function collectKnownSidebarSessionCatalogIds(input: {
  loadedCatalogIds: readonly string[];
  hasLoaded: boolean;
  sectionOrder: readonly string[];
}): string[] {
  if (input.hasLoaded) {
    return [...input.loadedCatalogIds];
  }
  // Until the first authoritative list completes, progressive rows are only
  // a partial view. Preserve stored slots so an unrelated drag cannot erase them.
  const storedCatalogIds = input.sectionOrder.flatMap((sectionId) =>
    sectionId.startsWith("catalog:") ? [sectionId.slice("catalog:".length)] : [],
  );
  return [...new Set([...input.loadedCatalogIds, ...storedCatalogIds])];
}

export function resolveSidebarMainSessionKey(input: {
  agentId: string;
  agentsList: ApplicationContext["agents"]["state"]["agentsList"] | undefined;
  hello: ApplicationContext["gateway"]["snapshot"]["hello"] | undefined;
}): string {
  const host = { agentsList: input.agentsList, hello: input.hello };
  // Global-scope gateways advertise the canonical main session as the
  // literal "global" key; a synthesized agent key would never match it.
  if (isUiGlobalScopeConfigured(host)) {
    return normalizeOptionalString(readSessionDefaults(host)?.mainSessionKey) ?? "global";
  }
  return buildAgentMainSessionKey({
    agentId: input.agentId,
    mainKey: resolveUiConfiguredMainKey(host),
  });
}

/** Search the projected tree without flattening folded descendant state. */
export function findSidebarSessionInTree(
  roots: readonly SidebarRecentSession[],
  predicate: (row: SidebarRecentSession) => boolean,
): SidebarRecentSession | undefined {
  const pending = [...roots];
  for (let row = pending.pop(); row; row = pending.pop()) {
    if (predicate(row)) {
      return row;
    }
    pending.push(...row.children);
  }
  return undefined;
}

/** Selection changes the visible forest, not its membership or folded child activity. */
export function selectSidebarSessionRows(
  rows: SidebarRecentSession[],
  navigation: SidebarSessionNavigationState,
): SidebarRecentSession[] {
  let changed = false;
  const select = (row: SidebarRecentSession): SidebarRecentSession => {
    const children = row.children.map(select);
    const childrenChanged = children.some((child, index) => child !== row.children[index]);
    const selection = navigation.selectionForSession(row);
    const containsActiveDescendant = children.some(
      (child) => child.active || child.visuallyActive || child.containsActiveDescendant,
    );
    if (
      !childrenChanged &&
      selection.active === row.active &&
      selection.visuallyActive === row.visuallyActive &&
      selection.hasComposerDraft === row.hasComposerDraft &&
      containsActiveDescendant === row.containsActiveDescendant
    ) {
      return row;
    }
    changed = true;
    return {
      ...row,
      ...selection,
      children: childrenChanged ? children : row.children,
      containsActiveDescendant,
    };
  };
  const selected = rows.map(select);
  return changed ? selected : rows;
}

const sidebarRowsByKey = new WeakMap<
  readonly GatewaySessionRow[],
  ReadonlyMap<string, GatewaySessionRow>
>();

function sidebarRowByKey(rows: readonly GatewaySessionRow[], key: string) {
  let indexed = sidebarRowsByKey.get(rows);
  if (!indexed) {
    const next = new Map<string, GatewaySessionRow>();
    for (const row of rows) {
      if (!next.has(row.key)) {
        next.set(row.key, row);
      }
    }
    indexed = next;
    sidebarRowsByKey.set(rows, indexed);
  }
  return indexed.get(key);
}

export function findSidebarSessionRow(input: {
  sessionKey: string;
  navigationState: Pick<SidebarSessionNavigationState, "visibleSessionRows" | "routeOnlyRow">;
  sessionResultsByAgent: Readonly<Record<string, SessionsListResult>>;
  backingOnly?: boolean;
}): GatewaySessionRow | undefined {
  let active = sidebarRowByKey(input.navigationState.visibleSessionRows, input.sessionKey);
  if (active && input.backingOnly && active === input.navigationState.routeOnlyRow) {
    active = input.navigationState.visibleSessionRows.find(
      (row) => row.key === input.sessionKey && row !== input.navigationState.routeOnlyRow,
    );
  }
  if (active) {
    return active;
  }
  for (const result of Object.values(input.sessionResultsByAgent)) {
    const row = sidebarRowByKey(result.sessions, input.sessionKey);
    if (row) {
      return row;
    }
  }
  return undefined;
}

export function findProjectedSidebarSession(
  input: Parameters<typeof findSidebarSessionRow>[0] & {
    navigationState: SidebarSessionNavigationState;
  },
): SidebarRecentSession | undefined {
  const row = findSidebarSessionRow(input);
  return row ? input.navigationState.toSidebarSession(row) : undefined;
}

/** Live canonical requests outlive a paginated row, but never supply its old private metadata. */
export function projectSidebarVisibleMainSession(
  host: {
    mainSessionRow(agentId: string): GatewaySessionRow | null;
    projectHomeSession(
      row: GatewaySessionRow,
      agentId: string,
    ): SidebarRecentSession & { metadataVisible: boolean };
    selectedAgentMainSessionKey(agentId: string): string;
    readonly sessionOwnerFilterActive: boolean;
    readonly sessionInvolvingMeFilterActive: boolean;
    readonly sessionsStatusFilter: SidebarSessionStatusFilter;
    readonly sessionDataContext: Pick<ApplicationContext, "sessions"> | undefined;
    getSessionNavigationState(): SidebarSessionNavigationState;
    resolveSessionAttention(
      row: Pick<GatewaySessionRow, "key" | "agentId">,
    ): SidebarRecentSession["attention"];
  },
  agentId: string,
): SidebarRecentSession | null {
  const row = host.mainSessionRow(agentId);
  if (row) {
    const home = host.projectHomeSession(row, agentId);
    return home.metadataVisible ? home : null;
  }
  const key = host.selectedAgentMainSessionKey(agentId);
  if (
    host.sessionOwnerFilterActive ||
    host.sessionInvolvingMeFilterActive ||
    (host.sessionsStatusFilter !== "active" && host.sessionsStatusFilter !== "all") ||
    host.sessionDataContext?.sessions.deletionState(key, agentId)
  ) {
    return null;
  }
  const attention = host.resolveSessionAttention({ key, agentId });
  if (attention.kind !== "question" && attention.kind !== "approval") {
    return null;
  }
  return {
    ...host
      .getSessionNavigationState()
      .toSidebarSession({ key, agentId, kind: "direct", updatedAt: 0 }),
    label: "",
    renameValue: "",
    attention,
    ownAttention: attention,
    pullRequest: undefined,
    agentStatusNote: undefined,
    workSession: false,
    outboxAttentionCount: 0,
    hasComposerDraft: false,
  };
}
