import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { notifyListeners, registerListener } from "../shared/listeners.js";
import type { SessionCostUsagePublication } from "../shared/usage-types.js";

export type SessionCostUsagePublicationDetail = SessionCostUsagePublication & {
  sessionIds?: readonly string[];
};

const publications = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionCostUsagePublications"),
  () => ({
    updatedAt: 0,
    notifications: { onUpdated: (_event: SessionCostUsagePublication) => {} },
    listeners: new Set<(event: SessionCostUsagePublicationDetail) => void>(),
    pendingSessionIds: new Map<string, readonly string[]>(),
  }),
  (state) => {
    state.notifications.onUpdated = () => {};
    state.listeners.clear();
    state.pendingSessionIds.clear();
  },
);

export const sessionCostUsageNotifications = publications.notifications;

export function getSessionCostUsageUpdatedAt(): number {
  return publications.updatedAt;
}

export function onSessionCostUsagePublished(
  listener: (event: SessionCostUsagePublicationDetail) => void,
): () => void {
  return registerListener(publications.listeners, listener);
}

export function recordSessionCostUsagePublishedSessions(
  agentId: string,
  sessionIds: readonly string[],
): void {
  publications.pendingSessionIds.set(agentId, sessionIds);
}

export function publishSessionCostUsageUpdated(agentId: string, failed = false): void {
  const sessionIds = publications.pendingSessionIds.get(agentId);
  if (sessionIds !== undefined) {
    publications.pendingSessionIds.delete(agentId);
  }
  publications.updatedAt = Math.max(Date.now(), publications.updatedAt + 1);
  const event: SessionCostUsagePublication = {
    agentId,
    usageUpdatedAt: publications.updatedAt,
    ...(failed ? { usageRefreshFailed: true } : {}),
  };
  notifyListeners([publications.notifications.onUpdated], event);
  if (publications.listeners.size > 0) {
    notifyListeners(
      publications.listeners,
      !failed && sessionIds ? { ...event, sessionIds } : event,
    );
  }
}
