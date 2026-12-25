import { runOutsideAsyncWorkScope } from "../shared/async-work-scope.js";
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
        ? {
            ...produced,
            readSummary: () => (summary ??= runOutsideAsyncWorkScope(() => summarize(source))),
          }
        : produced;
    for (const destination of destinations) {
      void runOutsideAsyncWorkScope(() => destination.deliver(intent));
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
