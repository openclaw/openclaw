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

export function showsSessionActivity(row: SidebarRecentSession): boolean {
  return Boolean(
    row.isRunVisuallyActive ||
    rowDemandsVisibility(row, RowVisibilityReason.ActiveRun) ||
    resolveSessionYieldWaitLabel(row.yieldWaitReasons) ||
    row.children.some(showsSessionActivity),
  );
}

export function resolveSessionLeadingRun(session: SidebarRecentSession, trailingState = false) {
  const ownRunActive = session.isRunVisuallyActive ?? session.hasActiveRun;
  const waitLabel = resolveSessionYieldWaitLabel(session.yieldWaitReasons);
  const subagentsWorking =
    !trailingState && (session.subagentSummary?.runningChildCount ?? session.runningChildCount) > 0;
  const pausedForMessage =
    !ownRunActive &&
    !trailingState &&
    session.attention.kind === "none" &&
    session.yieldWaitReasons?.includes("message") === true;
  return {
    ownRunActive,
    waitLabel,
    subagentsWorking,
    pausedForMessage,
    running: ownRunActive || (!pausedForMessage && (waitLabel !== undefined || subagentsWorking)),
  };
}

export function countUnreadChildSessions(session: Pick<SidebarRecentSession, "children">): number {
  return session.children.reduce(
    (count, child) =>
      count +
      Number(child.unread && !resolveSessionLeadingRun(child).running) +
      countUnreadChildSessions(child),
    0,
  );
}

export function describeSessionState(session: SidebarRecentSession) {
  return [
    !session.isChild && session.forkSource ? t("sessionsView.forkedSession") : "",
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
