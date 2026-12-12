import { getRuntimeConfig } from "../../../config/config.js";
import { listSessionBindingsBySessionAsync } from "../../../infra/outbound/session-binding-service.js";
import { isVisibleSpawnedSession } from "../spawn/subagent-capabilities.js";

export async function isSubagentChildVisible(
  childSessionKey: string,
  _childAgentId?: string,
): Promise<boolean> {
  if (
    (await listSessionBindingsBySessionAsync(childSessionKey)).some(
      (binding) => binding.status === "active",
    )
  ) {
    return true;
  }
  return isVisibleSpawnedSession(childSessionKey, { cfg: getRuntimeConfig() });
}
