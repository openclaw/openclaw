import { sourceDeliveryTargetsMatch } from "../../infra/outbound/source-delivery-plan.js";
import type { SourceDeliveryTarget } from "../../infra/outbound/source-delivery-plan.types.js";
import { normalizeAccountId, normalizeAgentId } from "../../routing/session-key.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { resolveGlobalMap } from "../../shared/global-singleton.js";

function activeReplies() {
  return resolveGlobalMap<ReplyOperation, SourceDeliveryTarget>(
    Symbol.for("openclaw.activeReplyDestinations"),
    "close-and-restart",
  );
}

export function trackReplyDestination(operation: ReplyOperation, route: SourceDeliveryTarget) {
  if (!route.channel || !route.to) {
    return;
  }
  const replies = activeReplies();
  if (!replies.has(operation)) {
    replies.set(operation, route);
    void operation.ownerSettlement.then(() => replies.delete(operation));
  }
}

export function hasReplyOnAccount(destination: SourceDeliveryTarget) {
  for (const route of activeReplies().values()) {
    if (
      route.channel === destination.channel &&
      normalizeAccountId(route.accountId) === normalizeAccountId(destination.accountId)
    ) {
      return true;
    }
  }
  return false;
}

function matchesDestination(route: SourceDeliveryTarget, destination: SourceDeliveryTarget) {
  return (
    normalizeAccountId(route.accountId) === normalizeAccountId(destination.accountId) &&
    sourceDeliveryTargetsMatch(
      {
        provider: route.channel,
        to: route.to,
        threadId: route.threadId?.toString(),
      },
      destination,
    )
  );
}

export function callerReplyTargets(
  caller: { agentId: string; sessionKey: string },
  destination: SourceDeliveryTarget,
): boolean | undefined {
  let matched: boolean | undefined;
  for (const [operation, route] of activeReplies()) {
    if (
      operation.key !== caller.sessionKey ||
      operation.agentId !== normalizeAgentId(caller.agentId)
    ) {
      continue;
    }
    if (matchesDestination(route, destination)) {
      return true;
    }
    matched = false;
  }
  return matched;
}

export function pendingRepliesTo(destination: SourceDeliveryTarget): Promise<void>[] {
  const pending: Promise<void>[] = [];
  for (const [operation, route] of activeReplies()) {
    if (matchesDestination(route, destination)) {
      pending.push(operation.ownerSettlement);
    }
  }
  return pending;
}
