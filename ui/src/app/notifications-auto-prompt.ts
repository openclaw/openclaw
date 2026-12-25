import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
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

function markAutoPrompted(storage: Storage): void {
  try {
    storage.setItem(NOTIFICATIONS_AUTO_PROMPT_KEY, "1");
  } catch {}
}

type SubmittedRun = { sessionKey: string; runId: string };

export function promptComposerNotifications(
  context: NotificationsContext,
  candidate: NotificationsAutoPromptCandidate,
  afterReply: boolean,
): ((run: SubmittedRun | Promise<SubmittedRun | null>) => void) | undefined {
  if (
    typeof window === "undefined" ||
    window.event === undefined ||
    !candidate.connected ||
    !candidate.directComposerSend ||
    candidate.isCommand ||
    (!candidate.message.trim() && !candidate.hasAttachments)
  ) {
    return undefined;
  }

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
    if (nativeNotifications.snapshot.permission !== "notDetermined") {
      return undefined;
    }
    markAutoPrompted(storage);
    const request = () => {
      try {
        nativeNotifications.requestPermission();
      } catch {}
    };
    if (!afterReply) {
      request();
      return undefined;
    }
    return (admission) => {
      const submitted = Promise.resolve(admission);
      let asked = false;
      const stop = context.gateway.subscribeEvents((event) => {
        if (event.event !== "chat") {
          return;
        }
        const chat = asOptionalRecord(event.payload);
        if (chat?.state !== "final" && chat?.state !== "aborted" && chat?.state !== "error") {
          return;
        }
        const { sessionKey, runId } = chat;
        if (typeof sessionKey !== "string" || typeof runId !== "string") {
          return;
        }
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
    return undefined;
  }
  markAutoPrompted(storage);
  try {
    const permission = Notification.requestPermission();
    void permission
      .then((next) => {
        if (next === "granted") {
          void context.webPush.run({ kind: "enable", origin: "composer" }).catch(() => {});
        }
      })
      .catch(() => {});
  } catch {}
  return undefined;
}
