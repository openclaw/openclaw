import { createMemo, lazyModule } from "solid-js";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";

export type PendingInputStatus =
  | "queued"
  | "waitingForWorkerSetup"
  | "waitingForWorkspaceSync"
  | "cancelled";

export const loadNoticeContent = lazyModule(() =>
  retryControlUiImport(() => import("./chat-notice-content.tsx")),
);

let failedRead: { error: unknown } | undefined;

export function readNoticeContent() {
  const content = loadNoticeContent.peek();
  if (content) {
    return content;
  }
  if (failedRead) {
    const { error } = failedRead;
    failedRead = undefined;
    throw error;
  }
  return createMemo(() =>
    loadNoticeContent().catch((error: unknown) => {
      failedRead = { error };
      throw error;
    }),
  )();
}
