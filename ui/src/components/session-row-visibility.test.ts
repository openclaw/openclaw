import { expect, it } from "vitest";
import { markSidebarRoute } from "./app-sidebar-route-selection.ts";
import { projectSidebarSession } from "./app-sidebar-session-navigation.test-support.ts";
import {
  rowDemandsVisibility,
  RowVisibilityReason,
  type SidebarRecentSession,
} from "./app-sidebar-session-types.ts";

const quietRow: SidebarRecentSession = {
  ...projectSidebarSession({ key: "quiet" }),
  hasActiveRun: false,
  runningChildCount: 0,
  attention: { kind: "none" },
};

const states = [
  ["quiet", {}, false, false, false],
  ["highlighted", { key: "routed" }, true, false, false],
  ["active descendant", { children: [{ ...quietRow, key: "routed" }] }, true, false, false],
  ["active run", { hasActiveRun: true }, true, true, false],
  ["background processes only", { backgroundProcessCount: 1 }, false, false, false],
  ["stale running status", { status: "running" }, false, false, false],
  ["failed session", { status: "failed" }, false, false, false],
  ["running descendant", { runningChildCount: 1 }, true, true, false],
  ["attention", { attention: { kind: "question", requests: [] } }, true, false, true],
] as const;

const route = markSidebarRoute("routed", "routed");

it.each(states)(
  "keeps cap, collapsed-dot, and bubbling decisions aligned for %s",
  (_name, patch, cap, runningDot, attention) => {
    const row = { ...quietRow, ...patch };
    expect([
      rowDemandsVisibility(row, RowVisibilityReason.Any, route),
      rowDemandsVisibility(row, RowVisibilityReason.ActiveRun, route),
      rowDemandsVisibility(row, RowVisibilityReason.Attention, route),
    ]).toEqual([cap, runningDot, attention]);
  },
);
