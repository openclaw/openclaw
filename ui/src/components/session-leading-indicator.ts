import { t } from "../i18n/index.ts";
import type { SidebarRecentSession } from "./app-sidebar-session-types.ts";

export function resolveSessionYieldWaitLabel(reasons: SidebarRecentSession["yieldWaitReasons"]) {
  return reasons?.includes("children")
    ? "sessionsView.waitingForSubagents"
    : reasons?.includes("background-command")
      ? "sessionsView.waitingForBackgroundProcess"
      : undefined;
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
