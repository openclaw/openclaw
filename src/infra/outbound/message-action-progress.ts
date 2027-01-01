import { AsyncLocalStorage } from "node:async_hooks";

export const messageActionProgress = new AsyncLocalStorage<{ acting: boolean }>();

/** Call directly before a message action first sends, queues or stores something. */
export function markMessageActing(): void {
  const progress = messageActionProgress.getStore();
  if (progress) {
    progress.acting = true;
  }
}
