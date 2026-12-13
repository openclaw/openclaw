import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import {
  webPushCompletionKey,
  type WebPushCompletion,
} from "../../../src/shared/web-push-completion.js";
import type { ApplicationGateway } from "./gateway.ts";

export function createWebPushReadTracker(gateway: ApplicationGateway) {
  let disposed = false;
  return {
    viewed(completion: WebPushCompletion, stillPresented: () => boolean) {
      const client = gateway.snapshot.client;
      const profileId = gateway.snapshot.selfUser?.id;
      const current = () =>
        !disposed &&
        gateway.snapshot.phase === "connected" &&
        gateway.snapshot.client === client &&
        gateway.snapshot.selfUser?.id === profileId &&
        document.visibilityState === "visible" &&
        stillPresented();
      if (!profileId || !current()) {
        return;
      }
      void (async () => {
        try {
          const registration = await navigator.serviceWorker.getRegistration();
          if (!current()) {
            return;
          }
          const notifications = await registration?.getNotifications();
          if (!current() || !notifications?.length) {
            return;
          }
          const key = await webPushCompletionKey(completion, profileId);
          if (!current()) {
            return;
          }
          for (const notification of notifications) {
            const data = asNullableRecord(notification.data);
            const delivered = asNullableRecord(data?.completion);
            if (delivered?.v === 1 && delivered.key === key) {
              notification.close();
            }
          }
        } catch {}
      })();
    },
    dispose() {
      disposed = true;
    },
  };
}
