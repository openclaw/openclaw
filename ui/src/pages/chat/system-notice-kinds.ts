import { createMemo, lazyModule } from "solid-js";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";

export type PendingInputStatus =
  | "queued"
  | "waitingForWorkerSetup"
  | "waitingForWorkspaceSync"
  | "cancelled";

export const loadNoticeContent = lazyModule(() =>
  retryControlUiImport(() => import("./chat-notice-content.ts")),
);

export function createContentReader<T>(load: { (): Promise<T>; peek(): T | undefined }) {
  let failedRead: { error: unknown } | undefined;
  return () => {
    const content = load.peek();
    if (content) {
      return content;
    }
    if (failedRead) {
      const { error } = failedRead;
      failedRead = undefined;
      throw error;
    }
    return createMemo(() =>
      load().catch((error: unknown) => {
        failedRead = { error };
        throw error;
      }),
    )();
  };
}

export const readNoticeContent = createContentReader(loadNoticeContent);
