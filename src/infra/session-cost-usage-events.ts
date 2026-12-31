import { createAgentUpdateRevision } from "../shared/agent-update-revision.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { notifyListeners } from "../shared/listeners.js";
import type { SessionCostUsagePublication } from "../shared/usage-types.js";

const publications = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionCostUsagePublications"),
  () => ({
    updatedAt: createAgentUpdateRevision(),
    notifications: { onUpdated: (_event: SessionCostUsagePublication) => {} },
  }),
  (state) => {
    state.updatedAt.reset();
    state.notifications.onUpdated = () => {};
  },
);

export const sessionCostUsageNotifications = publications.notifications;

export function getSessionCostUsageUpdatedAt(agentId?: string): number {
  return publications.updatedAt.read(agentId);
}

export function publishSessionCostUsageUpdated(agentId: string, failed = false): void {
  const usageUpdatedAt = publications.updatedAt.advance(agentId, Date.now());
  notifyListeners([publications.notifications.onUpdated], {
    agentId,
    usageUpdatedAt,
    ...(failed ? { usageRefreshFailed: true } : {}),
  });
}
