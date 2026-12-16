import { lazyModule } from "solid-js";

export type PendingInputStatus =
  | "queued"
  | "waitingForWorkerSetup"
  | "waitingForWorkspaceSync"
  | "cancelled";

export const loadNoticeContent = lazyModule(() => import("./chat-notice-content.ts"));

export function preparedNoticeContent() {
  const content = loadNoticeContent.peek();
  if (!content) {
    throw new Error("Chat notice content has not loaded");
  }
  return content;
}
