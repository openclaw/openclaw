import { t } from "../i18n/index.ts";
import {
  rowDemandsVisibility,
  RowVisibilityReason,
  type SidebarRecentSession,
} from "./app-sidebar-session-types.ts";

export function resolveSessionYieldWaitLabel(reasons: SidebarRecentSession["yieldWaitReasons"]) {
  return reasons?.includes("children")
    ? "sessionsView.waitingForSubagents"
    : reasons?.includes("background-command")
      ? "sessionsView.waitingForBackgroundProcess"
      : undefined;
}

export function showsSessionWaitRing(session: SidebarRecentSession): boolean {
  const reasons = session.yieldWaitReasons;
  return Boolean(
    reasons?.includes("background-command") &&
    !reasons.includes("children") &&
    !(session.isRunVisuallyActive ?? session.hasActiveRun) &&
    !session.hasActiveSubagentRun &&
    !(session.subagentSummary?.runningChildCount ?? session.runningChildCount),
  );
}

export function showsSessionActivity(row: SidebarRecentSession): boolean {
  return Boolean(
    row.isRunVisuallyActive ||
    rowDemandsVisibility(row, RowVisibilityReason.ActiveRun) ||
    resolveSessionYieldWaitLabel(row.yieldWaitReasons) ||
    row.children.some(showsSessionActivity),
  );
}

export function resolveSessionForkLabel(session: SidebarRecentSession) {
  return session.isSideChat ? "chat.sidePanel.companion" : "sessionsView.forkedSession";
}

export function describeSessionState(session: SidebarRecentSession) {
  return [
    !session.isChild && session.forkSource ? t(resolveSessionForkLabel(session)) : "",
    (session.hasActiveRun ||
      resolveSessionYieldWaitLabel(session.yieldWaitReasons) ||
      (session.subagentSummary?.runningChildCount ?? session.runningChildCount) > 0) &&
    session.unread
      ? t("sessionsView.unread")
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
