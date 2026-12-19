import { t } from "../i18n/index.ts";
import type { SidebarRecentSession } from "./app-sidebar-session-types.ts";

export function resolveSessionYieldWaitLabel(reasons: SidebarRecentSession["yieldWaitReasons"]) {
  return reasons?.includes("children")
    ? "sessionsView.waitingForSubagents"
    : reasons?.includes("background-command")
      ? "sessionsView.waitingForBackgroundProcess"
      : undefined;
}

/**
 * The leading indicator's run decision. A row that shows a run hides its unread badge,
 * so anything summarizing that badge must use the same decision.
 */
export function sessionShowsLeadingRun(session: SidebarRecentSession, trailingState = false) {
  const ownRunActive = session.isRunVisuallyActive ?? session.hasActiveRun;
  const pausedForMessage =
    !ownRunActive &&
    !trailingState &&
    session.attention.kind === "none" &&
    session.yieldWaitReasons?.includes("message");
  const subagentsWorking =
    !trailingState && (session.subagentSummary?.runningChildCount ?? session.runningChildCount) > 0;
  return (
    ownRunActive ||
    (!pausedForMessage &&
      (Boolean(resolveSessionYieldWaitLabel(session.yieldWaitReasons)) || subagentsWorking))
  );
}

/**
 * Persistent descendants hidden by a collapsed branch whose own rows would show an unread
 * badge. Hidden runs never reach `children`; they fold into the parent's own state instead.
 */
export function countUnreadChildSessions(session: Pick<SidebarRecentSession, "children">): number {
  return session.children.reduce(
    (count, child) =>
      count +
      Number(child.unread && !sessionShowsLeadingRun(child)) +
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
