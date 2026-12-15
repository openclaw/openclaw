import type { SessionsPatchParams } from "../../../packages/gateway-protocol/src/schema/sessions-patch.js";
import { serializeSidebarEntry } from "../app-navigation.ts";
import { t } from "../i18n/index.ts";
import { showToast } from "../lib/toast.ts";
import type {
  SidebarSessionMutationScope,
  SidebarSessionPatch,
} from "./app-sidebar-session-types.ts";
import type { SessionActionHost, SessionActionRow } from "./session-organizer-batch-mutations.ts";
import { patchSession } from "./session-organizer-patch.runtime.ts";

type PlacementChange = Pick<SidebarSessionPatch, "sidebarRoot" | "sidebarParentKey" | "category">;

export function showSessionMoveUndo(
  host: SessionActionHost,
  session: SessionActionRow,
  scope: SidebarSessionMutationScope,
  change: PlacementChange,
  message: string,
  unpin?: () => void,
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
  } else {
    unpin?.();
  }
  const undo = {
    expectedSidebarRoot: nested ? false : (change.sidebarRoot ?? session.sidebarRoot === true),
    expectedSidebarParentKey: change.sidebarRoot
      ? null
      : (change.sidebarParentKey ?? session.sidebarParentKey ?? null),
    expectedCategory: nested
      ? null
      : change.category === undefined
        ? (session.category ?? null)
        : change.category,
    expectedArchived: session.archived === true,
    ...(session.sidebarParentKey
      ? { sidebarParentKey: session.sidebarParentKey }
      : nested
        ? { sidebarParentKey: null }
        : {}),
    ...(change.sidebarRoot || (nested && session.sidebarRoot)
      ? { sidebarRoot: session.sidebarRoot === true }
      : {}),
    ...(change.category !== undefined || (nested && session.category)
      ? { category: session.category ?? null }
      : {}),
    ...(nested && session.pinned ? { pinned: true } : {}),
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
            (nested || unpin) &&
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
