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

type SidebarVisibilityHost = {
  readonly sessionDataContext:
    | { sessions: Pick<SessionCapability, "deletionState" | "archiveVisibility"> }
    | undefined;
  readonly sessionsShowSystem: boolean;
  readonly gatewayTimeForSavedPin: SidebarSavedPinTime;
};

export function sidebarSessionFilter(
  host: SidebarVisibilityHost,
  selectedAgentId: string,
  statusFilter: SidebarSessionStatusFilter,
  deletionAgent?: (key: string) => string,
) {
  const { sessions } = host.sessionDataContext ?? {};
  const now = Date.now();
  const isLifecycleHidden = (key: string): boolean => {
    const visibility = sessions?.archiveVisibility(key);
    return (
      Boolean(sessions?.deletionState(key, deletionAgent?.(key) ?? selectedAgentId)) ||
      visibility === "pending" ||
      ((statusFilter === "active" || statusFilter === "snoozed") && visibility === "archived")
    );
  };
  const snoozed = (row: Pick<GatewaySessionRow, "key" | "snoozedUntil">) =>
    isSessionSnoozed(row, host.gatewayTimeForSavedPin(row) ?? now);
  const isSessionHidden = (
    row: Parameters<typeof isSystemCreatedSessionRow>[0] &
      Pick<GatewaySessionRow, "archived" | "snoozedUntil">,
  ) =>
    isLifecycleHidden(row.key) ||
    (!host.sessionsShowSystem && isSystemCreatedSessionRow(row)) ||
    (statusFilter === "archived" && row.archived !== true) ||
    (statusFilter === "active" && snoozed(row)) ||
    (statusFilter === "snoozed" && (row.archived === true || !snoozed(row)));
  return { isLifecycleHidden, isSessionHidden, snoozed };
}

export function projectSidebarAgentVisibility(
  host: SidebarVisibilityHost & {
    readonly sessionData: SessionDataOwner;
    readonly sessionsStatusFilter: SidebarSessionStatusFilter;
  },
  selectedAgentId: string,
  sourceRows: readonly GatewaySessionRow[],
  deletionAgent?: (key: string) => string,
) {
  const { sessionData } = host;
  const { isLifecycleHidden, isSessionHidden, snoozed } = sidebarSessionFilter(
    host,
    selectedAgentId,
    host.sessionsStatusFilter,
    deletionAgent,
  );
  const knownRows = new Map(
    [...Object.values(sessionData.childSessionRowsByParent).flat(), ...sourceRows].map((row) => [
      row.key,
      row,
    ]),
  );
  const rows = sourceRows.filter((row) => !isSessionHidden(row));
  const childSessionRowsByParent = Object.fromEntries(
    Object.entries(sessionData.childSessionRowsByParent).map(([parentKey, childRows]) => [
      parentKey,
      childRows.filter((row) => !isSessionHidden(row)),
    ]),
  );
  const isChildSessionVisible = (parentKey: string, childKey: string, row?: GatewaySessionRow) => {
    const known = row ?? knownRows.get(childKey);
    if (
      known
        ? isSessionHidden(known) ||
          (host.sessionsStatusFilter === "active" &&
            known.archived === true &&
            Boolean(known.category?.trim()))
        : host.sessionsStatusFilter === "snoozed" ||
          isLifecycleHidden(childKey) ||
          (!host.sessionsShowSystem && isReservedGitHubPublicationSessionKey(childKey))
    ) {
      return false;
    }
    return (
      (host.sessionsStatusFilter !== "active" && host.sessionsStatusFilter !== "snoozed") ||
      !sessionData.loadedChildSessionKeys.has(parentKey) ||
      sessionData.childSessionErrorsByParent.has(parentKey) ||
      childWindowContains(sessionData.childSessionRowsByParent[parentKey], childKey)
    );
  };
  // Answers that can change without a row change: archive and deletion state, and a snooze
  // deadline crossed by the Gateway clock.
  const liveHiddenState = (row: GatewaySessionRow) =>
    (isLifecycleHidden(row.key) ? 1 : 0) | (row.snoozedUntil !== undefined && snoozed(row) ? 2 : 0);
  return {
    childSessionRowsByParent,
    liveHiddenState,
    isSessionHidden,
    isChildSessionVisible,
    rows,
  };
}
