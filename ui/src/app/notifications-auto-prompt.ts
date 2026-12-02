import { areUiSessionKeysEquivalent } from "../lib/sessions/session-key.ts";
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

export function promptComposerNotifications(
  context: NotificationsContext,
  candidate: NotificationsAutoPromptCandidate,
  afterReply: boolean,
) {
  return hasActiveNotificationPromptGesture() && shouldAutoPromptNotificationsOnSend(candidate)
    ? autoPromptNotificationsOnSend(context, { afterReply })
    : undefined;
}

function markAutoPrompted(storage: Storage): void {
  // Persist the one-shot contract before asking so re-entrant sends cannot prompt twice.
  try {
    storage.setItem(NOTIFICATIONS_AUTO_PROMPT_KEY, "1");
  } catch {
    // Permission state still prevents repeat prompts after a completed decision.
  }
}

type SubmittedRun = { sessionKey: string; runId: string };

/** Browser and background prompts use the gesture. A foreground Mac send binds its admitted run. */
export function autoPromptNotificationsOnSend(
  context: NotificationsContext,
  options: { afterReply: boolean },
): ((run: SubmittedRun | Promise<SubmittedRun | null>) => void) | undefined {
  let storage: Storage;
  try {
    storage = localStorage;
    if (storage.getItem(NOTIFICATIONS_AUTO_PROMPT_KEY) !== null) {
      return undefined;
    }
  } catch {
    return undefined;
  }

  const nativeNotifications = context.nativeNotifications;
  if (nativeNotifications) {
    // Denied is terminal for auto-asks; the manual path may open System Settings.
    if (nativeNotifications.snapshot.permission !== "notDetermined") {
      return undefined;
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
      return undefined;
    }
    return (admission) => {
      // sessions.create assigns the run on the Gateway. Its final can cross the create reply,
      // so subscribe now and compare terminal identities once admission settles.
      const submitted = Promise.resolve(admission);
      let asked = false;
      const stop = context.gateway.subscribeEvents((event) => {
        if (event.event !== "chat") {
          return;
        }
        const chat = event.payload as Partial<SubmittedRun & { state: string }> | undefined;
        if (chat?.state !== "final" && chat?.state !== "aborted" && chat?.state !== "error") {
          return;
        }
        const { sessionKey, runId } = chat;
        void submitted.then(
          (run) => {
            if (
              !asked &&
              run &&
              runId === run.runId &&
              areUiSessionKeysEquivalent(sessionKey, run.sessionKey)
            ) {
              asked = true;
              stop();
              if (nativeNotifications.snapshot.permission === "notDetermined") {
                request();
              }
            }
          },
          () => {},
        );
      });
      void submitted.then((run) => {
        if (!run) {
          stop();
        }
      }, stop);
    };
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
    return undefined;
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
  return undefined;
}
