import { normalizeAgentIdSelectorStrict } from "@openclaw/normalization-core/agent-id";

const MAX_TRACKED_AGENTS = 4096;

export function createAgentUpdateRevision() {
  let latest = 0;
  let floor = 0;
  const byAgent = new Map<string, number>();
  function reset() {
    floor = latest;
    byAgent.clear();
  }
  return {
    reset,
    read(agentId?: string) {
      return agentId === undefined ? latest : (byAgent.get(agentId) ?? floor);
    },
    advance(agentId?: string, minimum = 0) {
      latest = Math.max(latest + 1, minimum);
      const id = normalizeAgentIdSelectorStrict(agentId);
      if (!id.ok || (byAgent.size >= MAX_TRACKED_AGENTS && !byAgent.has(id.value))) {
        reset();
      } else {
        byAgent.set(id.value, latest);
      }
      return latest;
    },
  };
}
