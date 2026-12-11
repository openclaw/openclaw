import {
  isReservedGitHubPublicationSessionKey,
  isSystemCreatedSessionRow,
} from "../../../src/shared/session-list-visibility.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import type { SessionCapability } from "../lib/sessions/index.ts";
import { isSessionSnoozed } from "../lib/sessions/session-snooze.ts";
import type {
  SidebarSavedPinTime,
  SidebarSessionStatusFilter,
} from "./app-sidebar-session-types.ts";
import type { SessionDataOwner } from "./session-data.ts";

// Settled child windows are replaced on membership changes. Releasing the
// published array also releases its membership index.
const childKeysByWindow = new WeakMap<readonly GatewaySessionRow[], ReadonlySet<string>>();

function childWindowContains(rows: readonly GatewaySessionRow[] | undefined, key: string): boolean {
  if (!rows?.length) {
    return false;
  }
  let keys = childKeysByWindow.get(rows);
  if (!keys) {
    keys = new Set(rows.map((row) => row.key));
    childKeysByWindow.set(rows, keys);
  }
  return keys.has(key);
}

/** The roster, pin descriptors and adopted catalog rows share one visibility policy. */
export function projectSidebarAgentVisibility(
  host: {
    readonly sessionData: SessionDataOwner;
    readonly sessionDataContext:
      | { sessions: Pick<SessionCapability, "deletionState" | "archiveVisibility"> }
      | undefined;
    readonly sessionsStatusFilter: SidebarSessionStatusFilter;
    readonly sessionsShowSystem: boolean;
    readonly gatewayTimeForSavedPin: SidebarSavedPinTime;
  },
  selectedAgentId: string,
  sourceRows: readonly GatewaySessionRow[],
  deletionAgent?: (key: string) => string,
) {
  return projectSidebarArchiveVisibility({
    sessionData: host.sessionData,
    sourceRows,
    selectedAgentId,
    statusFilter: host.sessionsStatusFilter,
    showSystem: host.sessionsShowSystem,
    now: Date.now(),
    gatewayTimeForSavedPin: host.gatewayTimeForSavedPin,
    deletionState: (key) =>
      host.sessionDataContext?.sessions.deletionState(key, deletionAgent?.(key) ?? selectedAgentId),
    archiveVisibility: (key, archivedSessionId) =>
      host.sessionDataContext?.sessions.archiveVisibility(key, archivedSessionId),
  });
}

function projectSidebarArchiveVisibility(input: {
  sessionData: Pick<
    SessionDataOwner,
    | "childSessionRowsByParent"
    | "loadedChildSessionKeys"
    | "loadingChildSessionKeys"
    | "childSessionErrorsByParent"
  >;
  sourceRows: readonly GatewaySessionRow[];
  selectedAgentId: string;
  statusFilter: SidebarSessionStatusFilter;
  showSystem?: boolean;
  now: number;
  gatewayTimeForSavedPin?: SidebarSavedPinTime;
  deletionState: SessionCapability["deletionState"];
  archiveVisibility: SessionCapability["archiveVisibility"];
}) {
  const isLifecycleHidden = (key: string, archivedSessionId?: string): boolean => {
    const visibility = input.archiveVisibility(key, archivedSessionId);
    return (
      Boolean(input.deletionState(key, input.selectedAgentId)) ||
      visibility === "pending" ||
      ((input.statusFilter === "active" || input.statusFilter === "snoozed") &&
        visibility === "archived")
    );
  };
  const snoozed = (row: Pick<GatewaySessionRow, "key" | "snoozedUntil">) =>
    isSessionSnoozed(row, input.gatewayTimeForSavedPin?.(row) ?? input.now);
  const isSessionHidden = (
    row: Parameters<typeof isSystemCreatedSessionRow>[0] &
      Pick<GatewaySessionRow, "archived" | "sessionId" | "snoozedUntil">,
  ) =>
    isLifecycleHidden(
      row.key,
      input.statusFilter === "archived" && row.archived === true ? row.sessionId : undefined,
    ) ||
    (!input.showSystem && isSystemCreatedSessionRow(row)) ||
    (input.statusFilter === "archived" && row.archived !== true) ||
    (input.statusFilter === "active" && snoozed(row)) ||
    (input.statusFilter === "snoozed" && (row.archived === true || !snoozed(row)));
  const sourceRows = input.sourceRows;
  const knownRows = new Map(
    [...Object.values(input.sessionData.childSessionRowsByParent).flat(), ...sourceRows].map(
      (row) => [row.key, row],
    ),
  );
  const rows = sourceRows.filter((row) => !isSessionHidden(row));
  const childSessionRowsByParent = Object.fromEntries(
    Object.entries(input.sessionData.childSessionRowsByParent).map(([parentKey, childRows]) => [
      parentKey,
      childRows.filter((row) => !isSessionHidden(row)),
    ]),
  );
  const isChildSessionVisible = (parentKey: string, childKey: string, row?: GatewaySessionRow) => {
    const known = row ?? knownRows.get(childKey);
    // A categorized child loaded on expansion must honor the same Active filter as its group root.
    if (
      known
        ? isSessionHidden(known) ||
          (input.statusFilter === "active" &&
            known.archived === true &&
            Boolean(known.category?.trim()))
        : input.statusFilter === "snoozed" ||
          isLifecycleHidden(childKey) ||
          // Child windows omit publication custody rows, so their reserved key is the only evidence.
          (!input.showSystem && isReservedGitHubPublicationSessionKey(childKey))
    ) {
      return false;
    }
    // Raw lineage includes archives. Only a complete active child window can
    // establish absence; unread and failed windows retain discovery links. A
    // refresh keeps the settled window's answer until its replacement lands.
    return (
      (input.statusFilter !== "active" && input.statusFilter !== "snoozed") ||
      !input.sessionData.loadedChildSessionKeys.has(parentKey) ||
      input.sessionData.childSessionErrorsByParent.has(parentKey) ||
      childWindowContains(input.sessionData.childSessionRowsByParent[parentKey], childKey)
    );
  };
  return { childSessionRowsByParent, isSessionHidden, isChildSessionVisible, rows };
}
