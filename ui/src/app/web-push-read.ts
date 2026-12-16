import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import {
  webPushCompletionKey,
  type WebPushCompletion,
} from "../../../src/shared/web-push-completion.js";
import type { ApplicationGateway } from "./gateway.ts";

type ViewedReply = {
  completion: WebPushCompletion;
  profileId: string;
  current: () => boolean;
};

async function dismissViewedReplies(batch: ViewedReply[]) {
  const views = batch.filter((view) => view.current());
  if (!views.length) {
    return;
  }
  const registration = await navigator.serviceWorker.getRegistration();
  if (!registration || !views.some((view) => view.current())) {
    return;
  }
  const notifications = await registration.getNotifications();
  if (!notifications.length || !views.some((view) => view.current())) {
    return;
  }
  const delivered = Map.groupBy(notifications, (notification) => {
    const data = asNullableRecord(notification.data);
    const match = asNullableRecord(data?.completion);
    return match?.v === 1 && typeof match.key === "string" ? match.key : undefined;
  });
  delivered.delete(undefined);
  if (!delivered.size) {
    return;
  }
  await Promise.all(
    views.map(async ({ completion, profileId, current }) => {
      if (!current()) {
        return;
      }
      const key = await webPushCompletionKey(completion, profileId);
      const matches = delivered.get(key);
      if (matches && current()) {
        delivered.delete(key);
        for (const notification of matches) {
          notification.close();
        }
      }
    }),
  );
}

export function createWebPushReadTracker(gateway: ApplicationGateway) {
  let disposed = false;
  let pending: ViewedReply[] = [];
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
      pending.push({ completion, profileId, current });
      if (pending.length === 1) {
        queueMicrotask(() => {
          const batch = pending;
          pending = [];
          void dismissViewedReplies(batch).catch(() => {});
        });
      }
    },
    dispose() {
      disposed = true;
    },
  };
}
