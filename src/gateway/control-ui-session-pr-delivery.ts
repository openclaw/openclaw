import type { ControlUiSessionPullRequestSnapshot } from "./control-ui-contract.js";
import type { GatewayBroadcastToConnIdsFn } from "./server-broadcast-types.js";

export function isEmptyPrReceiptSnapshot(snapshot: ControlUiSessionPullRequestSnapshot): boolean {
  return (
    snapshot.branchRead === false &&
    snapshot.status === "ready" &&
    !snapshot.rateLimited &&
    !snapshot.discardPrevious &&
    !snapshot.repository &&
    !snapshot.branch &&
    snapshot.pullRequestCount === undefined &&
    snapshot.pullRequests.length === 0 &&
    snapshot.taskPullRequestCount === 0 &&
    snapshot.taskPullRequests?.length === 0
  );
}

export function invalidatePrReader(connId: string, broadcast: GatewayBroadcastToConnIdsFn): void {
  broadcast("sessions.changed", { reason: "profile-identity" }, new Set([connId]));
}

export function enqueuePrDelivery(
  owner: { delivery?: Promise<void> },
  deliver: () => Promise<void>,
): Promise<void> {
  const delivery = (owner.delivery ?? Promise.resolve()).then(deliver).finally(() => {
    if (owner.delivery === delivery) {
      delete owner.delivery;
    }
  });
  owner.delivery = delivery;
  return delivery;
}
