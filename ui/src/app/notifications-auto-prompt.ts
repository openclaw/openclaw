import type { ApplicationContext } from "./context.ts";

const NOTIFICATIONS_AUTO_PROMPT_KEY = "openclaw.control.notificationsAutoPrompt.v1";

type NotificationsContext = Pick<ApplicationContext, "gateway" | "nativeNotifications" | "webPush">;

type NotificationsAutoPromptCandidate = {
  connected: boolean;
  directComposerSend: boolean;
  message: string;
  hasAttachments: boolean;
  isCommand: boolean;
};

export function hasActiveNotificationPromptGesture(): boolean {
  // User activation can survive awaited work. window.event exists only while
  // the originating input event is dispatching, so deferred sends stay out.
  return typeof window !== "undefined" && window.event !== undefined;
}

export function shouldAutoPromptNotificationsOnSend(
  candidate: NotificationsAutoPromptCandidate,
): boolean {
  return (
    candidate.connected &&
    candidate.directComposerSend &&
    !candidate.isCommand &&
    (candidate.message.trim().length > 0 || candidate.hasAttachments)
  );
}

function markAutoPrompted(storage: Storage): void {
  // Persist the one-shot contract before asking so re-entrant sends cannot prompt twice.
  try {
    storage.setItem(NOTIFICATIONS_AUTO_PROMPT_KEY, "1");
  } catch {
    // Permission state still prevents repeat prompts after a completed decision.
  }
}

/** When `afterReply` is true, the Mac app waits for the streaming reply to finish before asking. */
export function autoPromptNotificationsOnSend(
  context: NotificationsContext,
  options: { afterReply: boolean },
): void {
  let storage: Storage;
  try {
    storage = localStorage;
    if (storage.getItem(NOTIFICATIONS_AUTO_PROMPT_KEY) !== null) {
      return;
    }
  } catch {
    return;
  }

  const nativeNotifications = context.nativeNotifications;
  if (nativeNotifications) {
    // Denied is terminal for auto-asks; the manual path may open System Settings.
    if (nativeNotifications.snapshot.permission !== "notDetermined") {
      return;
    }
    markAutoPrompted(storage);
    const request = () => {
      try {
        nativeNotifications.requestPermission();
      } catch {
        // Notification prompting must never interrupt chat sending.
      }
    };
    if (!options.afterReply) {
      request();
      return;
    }
    // The macOS dialog is a system window that would cover the streaming reply. Native
    // requests do not need a user gesture, so wait until a reply ends; if the app closes
    // before then, the one-shot ask is already marked done and Settings remains the fallback.
    const stop = context.gateway.subscribeEvents((event) => {
      const state = (event.payload as { state?: unknown } | undefined)?.state;
      if (
        event.event === "chat" &&
        (state === "final" || state === "aborted" || state === "error")
      ) {
        stop();
        // Re-check permission so a denial made while waiting cannot reopen System Settings.
        if (nativeNotifications.snapshot.permission === "notDetermined") {
          request();
        }
      }
    });
    return;
  }

  const snapshot = context.webPush.snapshot;
  if (
    !snapshot.supported ||
    !snapshot.canManage ||
    snapshot.permission !== "default" ||
    snapshot.subscription === "registered" ||
    snapshot.subscription === "vapid-mismatch" ||
    snapshot.loading
  ) {
    // Denied and granted permissions are terminal for automatic prompts.
    return;
  }
  markAutoPrompted(storage);
  try {
    // Invoke the browser prompt before leaving the user-gesture tick. Web-push
    // subscription can continue asynchronously after permission is granted.
    const permission = Notification.requestPermission();
    void permission
      .then((next) => {
        if (next === "granted") {
          void context.webPush.run({ kind: "enable" }).catch(() => {});
        }
      })
      .catch(() => {});
  } catch {
    // Notification prompting must never interrupt chat sending.
  }
}
