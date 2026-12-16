import type { SessionsPatchParams } from "../../../packages/gateway-protocol/src/schema/sessions-patch.js";
import { serializeSidebarEntry } from "../app-navigation.ts";
import { t } from "../i18n/index.ts";
import { readSessionMethodAccess } from "../lib/session-method-access.ts";
import { showToast } from "../lib/toast.ts";
import type {
  SidebarSessionMutationScope,
  SidebarSessionPatch,
} from "./app-sidebar-session-types.ts";
import { possibleSessionParent, sessionMoveAccess } from "./session-move-target.ts";
import type { SessionActionHost, SessionActionRow } from "./session-organizer-batch-mutations.ts";
import { patchSession } from "./session-organizer-patch.runtime.ts";

type PlacementChange = Pick<SidebarSessionPatch, "sidebarRoot" | "sidebarParentKey">;

export function expectedPlacement(
  row: Pick<
    SessionActionRow,
    "sidebarRoot" | "sidebarParentHidden" | "sidebarParentKey" | "updatedAt" | "category"
  >,
) {
  return {
    expectedSidebarRoot: row.sidebarRoot === true,
    expectedSidebarParentKey:
      row.sidebarParentHidden && row.updatedAt != null
        ? { hiddenAt: row.updatedAt }
        : (row.sidebarParentKey ?? null),
    expectedCategory: row.category ?? null,
  };
}

async function canRestoreParent(
  session: SessionActionRow,
  scope: SidebarSessionMutationScope,
  key: string,
) {
  const known = scope.sessions.state.result?.sessions.find((row) => row.key === key);
  const parent =
    known ?? (await scope.sessions.describe({ key }, { refresh: true }).catch(() => null))?.session;
  return Boolean(
    parent &&
    parent.key === key &&
    possibleSessionParent(session, parent) &&
    readSessionMethodAccess(scope.gateway.snapshot, sessionMoveAccess(parent)).allowed,
  );
}

export async function showSessionMoveUndo(
  host: SessionActionHost,
  session: SessionActionRow,
  scope: SidebarSessionMutationScope,
  change: PlacementChange,
  message: string,
) {
  if (!host.sessionData.isSessionMutationScopeCurrent(scope)) {
    return;
  }
  const nested = Boolean(change.sidebarParentKey);
  const navigation = scope.context.navigation;
  const entry = serializeSidebarEntry({ type: "session", key: session.key });
  const index = navigation.snapshot.sidebarEntries.indexOf(entry);
  if (nested) {
    host.pruneSidebarSessionEntry(session.key);
  }
  const restoreRoot = session.visibleSidebarParentKey === null || session.sidebarRoot === true;
  if (session.sidebarParentKey && !restoreRoot) {
    const allowed =
      readSessionMethodAccess(scope.gateway.snapshot, sessionMoveAccess(session)).allowed &&
      (await canRestoreParent(session, scope, session.sidebarParentKey));
    if (!host.sessionData.isSessionMutationScopeCurrent(scope)) {
      return;
    }
    if (!allowed) {
      showToast({
        severity: "success",
        message: t("sessionsView.sessionMoveNoUndo", { message }),
        signal: scope.signal,
      });
      return;
    }
  }
  const undo = {
    expectedSidebarRoot: !nested,
    expectedSidebarParentKey: change.sidebarParentKey ?? null,
    expectedCategory: nested ? null : (session.category ?? null),
    expectedArchived: session.archived === true,
    ...(session.sidebarParentKey && !restoreRoot
      ? { sidebarParentKey: session.sidebarParentKey }
      : nested
        ? { sidebarParentKey: null }
        : {}),
    ...(change.sidebarRoot || (nested && restoreRoot) ? { sidebarRoot: restoreRoot } : {}),
    ...(nested && session.category ? { category: session.category } : {}),
  } satisfies Partial<SessionsPatchParams>;
  showToast({
    severity: "success",
    message,
    actionLabel: t("common.undo"),
    signal: scope.signal,
    onAction: () =>
      void patchSession(host, session, undo, scope, {
        sessionScope: true,
        onConfirmed: () => {
          const entries = navigation.snapshot.sidebarEntries;
          if (
            nested &&
            index >= 0 &&
            !entries.includes(entry) &&
            host.sessionData.isSessionMutationScopeCurrent(scope)
          ) {
            navigation.update({ sidebarEntries: entries.toSpliced(index, 0, entry) });
          }
        },
      }),
  });
}
