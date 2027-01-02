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
  }),
  (state) => {
    state.notifications.onUpdated = () => {};
    state.listeners.clear();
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

export function publishSessionCostUsageUpdated(
  agentId: string,
  failed = false,
  sessionIds?: readonly string[],
): void {
  publications.updatedAt = Math.max(Date.now(), publications.updatedAt + 1);
  const event: SessionCostUsagePublication = {
    agentId,
    usageUpdatedAt: publications.updatedAt,
    ...(failed ? { usageRefreshFailed: true } : {}),
  };
  notifyListeners([publications.notifications.onUpdated], event);
  if (publications.listeners.size > 0) {
    notifyListeners(publications.listeners, sessionIds ? { ...event, sessionIds } : event);
  }
}
