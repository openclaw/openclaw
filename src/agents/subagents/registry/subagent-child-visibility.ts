import { getRuntimeConfig } from "../../../config/config.js";
import { listSessionBindingsBySessionAsync } from "../../../infra/outbound/session-binding-service.js";
import { isVisibleSpawnedSession } from "../spawn/subagent-capabilities.js";
import { getSubagentRunsForChildSession } from "./subagent-registry-memory.js";

export async function isSubagentChildVisible(
  childSessionKey: string,
  childAgentId?: string,
): Promise<boolean | undefined> {
  let bindings;
  try {
    bindings = await listSessionBindingsBySessionAsync(childSessionKey);
  } catch {
    return undefined;
  }
  const activeBindings = bindings.filter((binding) => binding.status === "active");
  if (activeBindings.length > 0) {
    const runs = [...getSubagentRunsForChildSession(childSessionKey, childAgentId)];
    if (
      runs.length > 0 &&
      runs.every((run) => run.spawnMode !== "session" || run.hiddenFollowup === true) &&
      activeBindings.every((binding) => binding.metadata?.spawnOwned === true)
    ) {
      return false;
    }
    return true;
  }
  try {
    return isVisibleSpawnedSession(childSessionKey, { cfg: getRuntimeConfig() });
  } catch {
    return undefined;
  }
}
