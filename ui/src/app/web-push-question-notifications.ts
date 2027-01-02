import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { requestQuestionGateway, type QuestionClient } from "./question-prompt-client.ts";
import { isQuestionNotFoundError } from "./question-prompt.ts";
import type { WebPushPreferencesResult } from "./web-push.runtime.ts";

export async function reconcileQuestionAlerts(params: {
  client: QuestionClient;
  registration: ServiceWorkerRegistration | undefined;
  notifications: Notification[];
  resolvedId?: string;
  readPreferences: (subscription: PushSubscription) => Promise<WebPushPreferencesResult>;
  isCurrent: () => boolean;
}): Promise<void> {
  const notifications = params.notifications.flatMap((notification) => {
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
  const subscription = await params.registration?.pushManager?.getSubscription();
  if (!subscription) {
    return;
  }
  const owner = await params.readPreferences(subscription);
  await Promise.all(
    notifications.map(async ({ notification, id, gatewayId }) => {
      if (owner.gatewayId !== gatewayId) {
        return;
      }
      const resolved =
        params.resolvedId !== undefined ||
        (await requestQuestionGateway(params.client, "question.get", { id }).then(
          (result) => result.question.status !== "pending",
          isQuestionNotFoundError,
        ));
      if (resolved && params.isCurrent()) {
        notification.close();
      }
    }),
  );
}
