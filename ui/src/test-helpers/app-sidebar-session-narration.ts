import { vi } from "vitest";
import type { SidebarRecentSession } from "../components/app-sidebar-session-types.ts";

export function runningRow(key: string): SidebarRecentSession {
  return {
    key,
    label: "Run",
    renameValue: "",
    updatedAt: Date.now(),
    hasActiveRun: true,
    modelSelectionLocked: false,
    pinned: false,
    pinnable: true,
    cloudWorkerStopAction: null,
    hasAutomation: false,
    unread: false,
    attention: { kind: "none" },
    startedAt: 1,
    childSessionKeys: [],
    children: [],
    isChild: false,
    loadingChildren: false,
    runningChildCount: 0,
  };
}

export function browserVisibility(initial: DocumentVisibilityState = "visible") {
  let visibility = initial;
  const events = new EventTarget();
  Object.defineProperty(events, "visibilityState", { get: () => visibility });
  vi.stubGlobal("document", events);
  return (next: DocumentVisibilityState) => {
    visibility = next;
    events.dispatchEvent(new Event("visibilitychange"));
  };
}
