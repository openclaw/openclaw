import type { ApplicationGateway } from "../../app/gateway.ts";

export type UsagePublicationOwner = {
  committedRevision: (agentId: string | undefined) => number;
  subscribe: (notify: () => void) => () => void;
};

export function buildUsagePublicationOwner(
  gateway: ApplicationGateway | undefined,
): UsagePublicationOwner | undefined {
  if (!gateway) {
    return undefined;
  }
  const store = gateway;
  return {
    committedRevision: (agentId) => {
      const publications = store.snapshot.usagePublications;
      if (!publications) {
        return 0;
      }
      if (agentId !== undefined) {
        return publications[agentId]?.committedAt ?? 0;
      }
      let latest = 0;
      for (const publication of Object.values(publications)) {
        latest = Math.max(latest, publication.committedAt);
      }
      return latest;
    },
    subscribe: (notify) => store.subscribe(() => notify()),
  };
}
