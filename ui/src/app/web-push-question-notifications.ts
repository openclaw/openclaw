import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { listen } from "../lib/reactive/listener.ts";
import type { ApplicationGateway } from "./gateway.ts";
import { requestQuestionGateway } from "./question-prompt-client.ts";
import { readWebPushAccess, type WebPushAccess } from "./web-push-access.ts";

async function reconcileQuestionAlerts(params: {
  client: Pick<GatewayBrowserClient, "request">;
  resolvedId?: string;
  isCurrent: () => boolean;
}): Promise<void> {
  const registration = await navigator.serviceWorker.getRegistration();
  const notifications = ((await registration?.getNotifications()) ?? []).flatMap((notification) => {
    const data = notification.data;
    if (
      !isRecord(data) ||
      data.ordinaryQuestion !== true ||
      typeof data.url !== "string" ||
      typeof data.gatewayId !== "string" ||
      !data.gatewayId
    ) {
      return [];
    }
    const encodedId = /^ask\/([^/?#]+)(?:#.*)?$/u.exec(data.url)?.[1];
    if (!encodedId) {
      return [];
    }
    try {
      const id = decodeURIComponent(encodedId);
      return params.resolvedId !== undefined && params.resolvedId !== id
        ? []
        : [{ notification, id, gatewayId: data.gatewayId }];
    } catch {
      return [];
    }
  });
  if (notifications.length === 0) {
    return;
  }
  const subscription = await registration?.pushManager?.getSubscription();
  if (!subscription) {
    return;
  }
  const owner = await params.client.request<{ gatewayId?: string }>("push.web.preferences.get", {
    endpoint: subscription.endpoint,
  });
  await Promise.all(
    notifications.map(async ({ notification, id, gatewayId }) => {
      if (owner.gatewayId !== gatewayId) {
        return;
      }
      const resolved =
        params.resolvedId !== undefined ||
        (await requestQuestionGateway(params.client, "question.get", { id }).then(
          (result) => result.question.status !== "pending",
          () => false,
        ));
      if (resolved && params.isCurrent()) {
        notification.close();
      }
    }),
  );
}

export function connectWebPushQuestionNotifications(gateway: ApplicationGateway): () => void {
  if (!("serviceWorker" in navigator)) {
    return () => {};
  }
  let client: GatewayBrowserClient | null = null;
  let profileId: string | undefined;
  let access: WebPushAccess | null = null;
  let scope = {};
  let disposed = false;
  const reconcile = (resolvedId?: string) => {
    if (!client) {
      return;
    }
    const admitted = scope;
    void reconcileQuestionAlerts({
      client,
      resolvedId,
      isCurrent: () => !disposed && admitted === scope,
    }).catch(() => {});
  };
  const handleGateway = (snapshot: ApplicationGateway["snapshot"]) => {
    const next = snapshot.phase === "connected" ? snapshot.client : null;
    const nextAccess = readWebPushAccess(snapshot);
    if (
      next === client &&
      snapshot.selfUser?.id === profileId &&
      nextAccess.canManage === access?.canManage &&
      nextAccess.canReadPreferences === access?.canReadPreferences
    ) {
      return;
    }
    client = next;
    profileId = snapshot.selfUser?.id;
    access = nextAccess;
    scope = {};
    reconcile();
  };
  const stopGateway = gateway.subscribe(handleGateway);
  const stopEvents = gateway.subscribeEvents(({ event, payload }) => {
    if (event === "question.resolved" && isRecord(payload) && typeof payload.id === "string") {
      reconcile(payload.id);
    }
  });
  const stopWorker = listen(navigator.serviceWorker, "message", (event: MessageEvent<unknown>) => {
    if (isRecord(event.data) && event.data.type === "openclaw:question-notification") {
      reconcile();
    }
  });
  const stopRegistration = listen(window, "openclaw:push-registered", () => reconcile());
  handleGateway(gateway.snapshot);
  return () => {
    disposed = true;
    stopGateway();
    stopEvents();
    stopWorker();
    stopRegistration();
  };
}
