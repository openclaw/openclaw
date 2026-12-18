import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { updateSessionEntry } from "../config/sessions/session-accessor.js";

export default async function reconcileSessionStoreCompactionCountAfterSuccess(params: {
  sessionKey?: string;
  agentId?: string;
  configStore?: string;
  observedCompactionCount: number;
  now?: number;
}): Promise<number | undefined> {
  const { sessionKey, agentId, configStore, observedCompactionCount, now = Date.now() } = params;
  if (!sessionKey || observedCompactionCount <= 0) {
    return undefined;
  }
  const storePath = resolveSessionStorePathCore(configStore, { agentId });
  const nextEntry = await updateSessionEntry({ sessionKey, storePath }, async (entry) => {
    const currentCount = Math.max(0, entry.compactionCount ?? 0);
    const nextCount = Math.max(currentCount, observedCompactionCount);
    if (nextCount === currentCount) {
      return null;
    }
    return {
      compactionCount: nextCount,
      updatedAt: Math.max(entry.updatedAt ?? 0, now),
    };
  });
  return nextEntry?.compactionCount;
}
