import { getRuntimeConfig } from "../../../config/config.js";
import { listSessionBindingsBySessionAsync } from "../../../infra/outbound/session-binding-service.js";
import { isVisibleSpawnedSession } from "../spawn/subagent-capabilities.js";
import { getSubagentRunsForChildSession } from "./subagent-registry-memory.js";

export async function isSubagentChildVisible(
  childSessionKey: string,
  childAgentId?: string,
): Promise<boolean> {
  const bindings = await listSessionBindingsBySessionAsync(childSessionKey);
  if (bindings.some((binding) => binding.status === "active")) {
    const runs = [...getSubagentRunsForChildSession(childSessionKey, childAgentId)];
    if (runs.length > 0 && runs.every((run) => run.spawnMode !== "session")) {
      return false;
    }
    return true;
  }
  return isVisibleSpawnedSession(childSessionKey, { cfg: getRuntimeConfig() });
}
