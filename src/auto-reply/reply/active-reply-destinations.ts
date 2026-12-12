import { sourceDeliveryTargetsMatch } from "../../infra/outbound/source-delivery-plan.js";
import type { SourceDeliveryTarget } from "../../infra/outbound/source-delivery-plan.types.js";
import { normalizeAccountId } from "../../routing/session-key.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { resolveGlobalMap } from "../../shared/global-singleton.js";

function activeReplies() {
  return resolveGlobalMap<Promise<void>, SourceDeliveryTarget>(
    Symbol.for("openclaw.activeReplyDestinations"),
    "close-and-restart",
  );
}

export function trackReplyDestination(operation: ReplyOperation, route: SourceDeliveryTarget) {
  if (!route.channel || !route.to) {
    return;
  }
  const replies = activeReplies();
  const settled = operation.ownerSettlement;
  if (!replies.has(settled)) {
    replies.set(settled, route);
    void settled.then(() => replies.delete(settled));
  }
}

export function pendingRepliesTo(destination: SourceDeliveryTarget): Promise<void>[] {
  const pending: Promise<void>[] = [];
  for (const [settled, route] of activeReplies()) {
    if (
      normalizeAccountId(route.accountId) === normalizeAccountId(destination.accountId) &&
      sourceDeliveryTargetsMatch(
        {
          provider: route.channel,
          to: route.to,
          threadId: route.threadId?.toString(),
        },
        destination,
      )
    ) {
      pending.push(settled);
    }
  }
  return pending;
}
