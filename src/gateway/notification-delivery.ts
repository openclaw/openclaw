import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  humanMentionNotificationIntent,
  resolveEventNotificationIntent,
  type HumanMentionNotification,
  type NotificationIntent,
  type NotificationSummarySource,
} from "./notification-intent.js";
import type { GatewayBroadcastOpts } from "./server-broadcast-types.js";

export type NotificationDestination = {
  deliver: (intent: NotificationIntent) => void | Promise<boolean>;
  resolveQuestion?: (id: string) => Promise<void>;
};

export function createNotificationDelivery(
  destinations: readonly NotificationDestination[],
  summarize?: (source: NotificationSummarySource) => Promise<string | undefined>,
) {
  const deliver = (produced: NotificationIntent) => {
    const source = produced.summarySource;
    let summary: Promise<string | undefined> | undefined;
    const intent =
      source && summarize
        ? { ...produced, readSummary: () => (summary ??= summarize(source)) }
        : produced;
    for (const destination of destinations) {
      void destination.deliver(intent);
    }
  };
  return {
    deliver,
    async deliverConfirmed(this: void, intent: NotificationIntent) {
      const results = await Promise.allSettled(
        destinations.map(async (destination) => destination.deliver(intent)),
      );
      return results.some((result) => result.status === "fulfilled" && result.value === true);
    },
    handleEvent(event: string, payload: unknown, opts?: GatewayBroadcastOpts): void {
      if (event === "question.resolved" && isRecord(payload) && typeof payload.id === "string") {
        for (const destination of destinations) {
          void destination.resolveQuestion?.(payload.id);
        }
      }
      const intent = resolveEventNotificationIntent(event, payload, opts);
      if (intent) {
        deliver(intent);
      }
    },
    deliverMention(this: void, mention: HumanMentionNotification): void {
      deliver(humanMentionNotificationIntent(mention));
    },
  };
}
