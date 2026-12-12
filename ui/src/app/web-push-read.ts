import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import {
  readWebPushCompletion,
  webPushCompletionKey,
  type WebPushCompletion,
} from "../../../src/shared/web-push-completion.js";
import { listen } from "../lib/reactive/listener.ts";
import type { ApplicationGateway } from "./gateway.ts";

const RECEIPT_LIFETIME_MS = 6 * 60_000;
const RECEIPT_LIMIT = 512;

export function createWebPushReadTracker(gateway: ApplicationGateway) {
  const receipts = new Map<string, number>();
  let client = gateway.snapshot.client;
  let profileId = gateway.snapshot.selfUser?.id;
  let disposed = false;
  let pending = false;
  let again = false;
  const prune = () => {
    const now = Date.now();
    for (const [key, expires] of receipts) {
      if (expires <= now) {
        receipts.delete(key);
      }
    }
  };
  const scopeCurrent = () =>
    !disposed &&
    gateway.snapshot.phase === "connected" &&
    gateway.snapshot.client === client &&
    gateway.snapshot.selfUser?.id === profileId;
  const reconcile = async () => {
    prune();
    if (!scopeCurrent() || !profileId || document.visibilityState !== "visible" || !receipts.size) {
      return;
    }
    if (pending) {
      again = true;
      return;
    }
    pending = true;
    const admittedClient = client;
    const admittedProfile = profileId;
    try {
      const registration = await navigator.serviceWorker.getRegistration();
      const notifications = await registration?.getNotifications();
      if (
        !scopeCurrent() ||
        admittedClient !== client ||
        admittedProfile !== profileId ||
        document.visibilityState !== "visible"
      ) {
        return;
      }
      prune();
      for (const notification of notifications ?? []) {
        const data = asNullableRecord(notification.data);
        const completion = readWebPushCompletion(data?.completion);
        if (
          completion &&
          asNullableRecord(data?.completion)?.profileId === profileId &&
          notification.tag === `openclaw-agent-finished-${completion.runId}` &&
          receipts.has(webPushCompletionKey(completion))
        ) {
          notification.close();
        }
      }
    } catch {
      again = false;
    } finally {
      pending = false;
      if (again) {
        again = false;
        void reconcile();
      }
    }
  };
  const stopGateway = gateway.subscribe(() => {
    if (!scopeCurrent()) {
      receipts.clear();
      client = gateway.snapshot.client;
      profileId = gateway.snapshot.selfUser?.id;
    }
  });
  const stopDelivery = listen(navigator.serviceWorker, "message", (event) => {
    if (asNullableRecord(event.data)?.type === "openclaw-completion-delivered") {
      void reconcile();
    }
  });
  const stopVisibility = listen(document, "visibilitychange", () => void reconcile());
  return {
    viewed(completion: WebPushCompletion, stillPresented: () => boolean) {
      if (
        !scopeCurrent() ||
        !profileId ||
        document.visibilityState !== "visible" ||
        !stillPresented()
      ) {
        return;
      }
      prune();
      const key = webPushCompletionKey(completion);
      if (!receipts.has(key)) {
        if (receipts.size >= RECEIPT_LIMIT) {
          const oldest = receipts.keys().next().value;
          if (oldest !== undefined) {
            receipts.delete(oldest);
          }
        }
        receipts.set(key, Date.now() + RECEIPT_LIFETIME_MS);
      }
      void reconcile();
    },
    dispose() {
      disposed = true;
      receipts.clear();
      stopGateway();
      stopDelivery();
      stopVisibility();
    },
  };
}
