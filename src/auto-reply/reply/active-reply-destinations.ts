import { getChannelPlugin } from "../../channels/plugins/index.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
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

async function comparisonTarget(
  cfg: OpenClawConfig,
  destination: SourceDeliveryTarget,
  signal?: AbortSignal,
) {
  const { channel, to, accountId } = destination;
  if (
    !channel ||
    !to ||
    !Array.from(activeReplies().values()).some(
      (route) =>
        route.channel === channel &&
        normalizeAccountId(route.accountId) === normalizeAccountId(accountId),
    )
  ) {
    return destination;
  }
  try {
    const resolve = getChannelPlugin(channel)?.messaging?.targetResolver?.resolveConversationTarget;
    const confirmed = await resolve?.({ cfg, accountId, to, signal });
    if (confirmed) {
      return { ...destination, to: confirmed };
    }
  } catch {
    // Unconfirmed aliases cannot prove a match. Transport still owns send errors and retries.
  }
  return destination;
}

export async function callerReplyTargets(
  cfg: OpenClawConfig,
  caller: { agentId: string; sessionKey: string },
  destination: SourceDeliveryTarget,
): Promise<boolean | undefined> {
  const target = await comparisonTarget(cfg, destination);
  let matched: boolean | undefined;
  for (const [operation, route] of activeReplies()) {
    if (
      operation.key !== caller.sessionKey ||
      operation.agentId !== normalizeAgentId(caller.agentId)
    ) {
      continue;
    }
    if (matchesDestination(route, target)) {
      return true;
    }
    matched = false;
  }
  return matched;
}

export async function pendingRepliesTo(
  cfg: OpenClawConfig,
  destination: SourceDeliveryTarget,
  signal?: AbortSignal,
): Promise<Promise<void>[]> {
  const target = await comparisonTarget(cfg, destination, signal);
  const pending: Promise<void>[] = [];
  for (const [operation, route] of activeReplies()) {
    if (matchesDestination(route, target)) {
      pending.push(operation.ownerSettlement);
    }
  }
  return pending;
}
