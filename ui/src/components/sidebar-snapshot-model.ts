import { isIncognitoSessionKey } from "../../../src/shared/incognito-session-key.js";
import { formatSessionChannelLabel } from "../lib/session-display.ts";
import type { SidebarVisibleSections } from "./app-sidebar-session-projection.ts";
import type { SidebarRecentSession, SidebarSessionAttention } from "./app-sidebar-session-types.ts";
import { isIncognitoInboxEntry, type SidebarInboxEntry } from "./sidebar-attention-entries.ts";
import type { SidebarSnapshotSession, SidebarSnapshotModel } from "./sidebar-snapshot-data.ts";

export {
  parseSidebarSnapshot,
  type SidebarSnapshotModel,
  type SidebarSnapshotSession,
} from "./sidebar-snapshot-data.ts";

export type SidebarPluginTab = Omit<SidebarSnapshotModel["plugins"][number], "key">;

export function snapshotIssuesCount(entries: readonly SidebarInboxEntry[]): number {
  return entries.filter((entry) => entry.requiresAction && !isIncognitoInboxEntry(entry)).length;
}

function containsIncognito(rows: readonly SidebarRecentSession[]): boolean {
  return rows.some(
    (row) => row.incognito || isIncognitoSessionKey(row.key) || containsIncognito(row.children),
  );
}

function snapshotAttention(value: SidebarSessionAttention, preserveNone = false) {
  return value.kind === "agent"
    ? value.icon
    : value.kind === "none" && !preserveNone
      ? undefined
      : value.kind;
}
function restoreAttention(
  value: NonNullable<SidebarSnapshotSession["state"]>["attention"],
  key: string,
): SidebarSessionAttention {
  if (!value || value === "none") {
    return { kind: "none" };
  }
  if (value === "error") {
    return { kind: "error", reason: "", sourceSessionKey: key };
  }
  if (value === "question" || value === "approval") {
    return { kind: value, requests: [] };
  }
  return { kind: "agent", icon: value, note: "", sourceSessionKey: key };
}
function snapshotChildren(value: SidebarRecentSession["subagentSummary"]) {
  if (!value) {
    return undefined;
  }
  const state = {
    attention: snapshotAttention(value.attention),
    runningChildCount: value.runningChildCount || undefined,
    queuedChildCount: value.queuedChildCount || undefined,
    unreadChildCount: value.unreadChildCount || undefined,
  };
  return Object.values(state).some((item) => item !== undefined) ? state : undefined;
}

export function snapshotSessions(
  rows: readonly SidebarRecentSession[],
  presentation?: (
    row: SidebarRecentSession,
  ) => Pick<SidebarSnapshotSession, "snapshotSubtitle" | "childrenDisplayMode" | "state">,
): SidebarSnapshotSession[] {
  return rows
    .filter((row) => !row.incognito && !isIncognitoSessionKey(row.key))
    .map((row) => {
      const privateChildren = containsIncognito([
        ...row.children,
        ...(row.unreadHiddenRuns ?? []),
        ...(row.subagentSummary?.unreadHiddenRuns ?? []),
      ]);
      const display = presentation?.(row);
      const channel = row.channelPresentation?.channel;
      const state = {
        pinnable: row.snapshot ? row.snapshot.pinnable : row.pinnable ? undefined : false,
        childCount: privateChildren
          ? undefined
          : row.snapshot
            ? row.snapshot.childCount
            : row.childSessionKeys.filter((key) => !isIncognitoSessionKey(key)).length || undefined,
        ...snapshotChildren(privateChildren ? undefined : row),
        unread: row.unread || undefined,
        isRunVisuallyActive: (row.isRunVisuallyActive ?? row.hasActiveRun) || undefined,
        hasAutomation: row.hasAutomation || undefined,
        status: row.status !== "done" ? row.status : undefined,
        workSession: row.workSession || undefined,
        workspaceKind: row.workspaceKind,
        attention: snapshotAttention(
          privateChildren ? (row.ownAttention ?? { kind: "none" }) : row.attention,
        ),
        ownAttention:
          row.attention.kind !== "none" && row.ownAttention
            ? snapshotAttention(row.ownAttention, true)
            : undefined,
        subagentSummary: !privateChildren ? snapshotChildren(row.subagentSummary) : undefined,
        ...(!privateChildren ? display?.state : undefined),
      };
      return {
        key: row.key,
        label: row.label,
        channel: channel && /^[a-z0-9][a-z0-9._-]*$/u.test(channel) ? channel : undefined,
        openClawSession: row.openClawSession || undefined,
        agentId: row.agentId,
        subtitle: row.subtitle,
        icon: row.icon,
        color: row.color,
        pinned: row.pinned,
        isChild: row.isChild,
        category: row.category,
        archived: row.archived,
        snoozedUntil: row.snoozedUntil,
        boardFace: row.boardFace,
        state: Object.values(state).some((value) => value !== undefined) ? state : undefined,
        childrenDisplayMode: display?.childrenDisplayMode,
        childLoadParentKeys: row.childLoadParentKeys?.filter((key) => !isIncognitoSessionKey(key)),
        snapshotSubtitle: privateChildren ? undefined : display?.snapshotSubtitle,
        children: snapshotSessions(row.children, presentation),
      };
    });
}

export function snapshotSections(
  source: SidebarVisibleSections["sections"],
  collapsedSections: ReadonlySet<string>,
  presentation?: Parameters<typeof snapshotSessions>[1],
) {
  const sections = source.flatMap(
    ({ hiddenIncognitoCount = 0, collapsedRunning: _running, ...section }) => {
      const rows = snapshotSessions(section.rows, presentation);
      if (section.rows.length > 0 && rows.length === 0) {
        return [];
      }
      return [
        {
          ...section,
          totalRowCount:
            section.totalRowCount - hiddenIncognitoCount - (section.rows.length - rows.length),
          rows,
          ...(rows.length !== section.rows.length
            ? {
                visibleRowCount: Math.min(section.visibleRowCount, rows.length),
                collapsedVisibleRowCount: Math.min(section.collapsedVisibleRowCount, rows.length),
              }
            : {}),
        },
      ];
    },
  );
  const retained = new Set<string>(sections.map((section) => section.id));
  return {
    sections,
    collapsedSections: [...collapsedSections].filter(
      (id) => id === "pinned" || id === "online" || retained.has(id),
    ),
  };
}

export function restoreSnapshotSession(row: SidebarSnapshotSession): SidebarRecentSession {
  const state = row.state;
  const children = row.children.map(restoreSnapshotSession);
  return {
    ...row,
    ...state,
    snapshot: state ?? {},
    channelPresentation: row.channel
      ? { channel: row.channel, channelLabel: formatSessionChannelLabel(row.channel) }
      : undefined,
    renameValue: row.label,
    hasActiveRun: false,
    modelSelectionLocked: true,
    pinnable: false,
    cloudWorkerStopAction: null,
    hasAutomation: state?.hasAutomation ?? false,
    unread: state?.unread ?? false,
    attention: restoreAttention(
      state?.attention === "error" ? (state.ownAttention ?? state.attention) : state?.attention,
      row.key,
    ),
    ownAttention: state?.ownAttention && restoreAttention(state.ownAttention, row.key),
    subagentSummary: state?.subagentSummary && {
      ...state.subagentSummary,
      attention: restoreAttention(
        state.subagentSummary.attention === "error" ? "none" : state.subagentSummary.attention,
        row.key,
      ),
      runningChildCount: state.subagentSummary.runningChildCount ?? 0,
    },
    childSessionKeys: row.children.map((child) => child.key),
    childLoadParentKeys: row.childLoadParentKeys ?? [],
    children,
    loadingChildren: false,
    runningChildCount: state?.runningChildCount ?? 0,
  };
}
