import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { listSessionBindingsBySessionAsync } from "../../../infra/outbound/session-binding-service.js";
import { isSubagentEnvelopeSession, isVisibleSpawnedSession } from "./subagent-capabilities.js";
import type { SessionCapabilityEntry } from "./subagent-session-store.js";

/**
 * A hidden subagent reports to its requester through the completion handoff and is in no
 * conversation of its own. A session bound to its own conversation (a thread-bound spawn, a
 * persistent ACP session) or a visible spawn is not hidden.
 */
export async function isHiddenSubagentSession(
  sessionKey: string,
  opts: { cfg?: OpenClawConfig; entry?: SessionCapabilityEntry },
): Promise<boolean> {
  return (
    isSubagentEnvelopeSession(sessionKey, opts) &&
    !isVisibleSpawnedSession(sessionKey, opts) &&
    !(await listSessionBindingsBySessionAsync(sessionKey)).some(
      (binding) => binding.status === "active",
    )
  );
}
