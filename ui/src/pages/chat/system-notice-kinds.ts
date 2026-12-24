import { createMemo, lazyModule } from "solid-js";

export type PendingInputStatus =
  | "queued"
  | "waitingForWorkerSetup"
  | "waitingForWorkspaceSync"
  | "cancelled";

export const loadNoticeContent = lazyModule(() => import("./chat-notice-content.tsx"));

export function readNoticeContent() {
  return loadNoticeContent.peek() ?? createMemo(loadNoticeContent)();
}
