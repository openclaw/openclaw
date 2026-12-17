import { sessionControllerMailboxes } from "../../../sessions/session-controller.mailbox.js";

export function resetRecentQueuedMessageIdDedupe(): void {
  for (const mailbox of sessionControllerMailboxes()) {
    mailbox.recentSources.clear();
  }
}
