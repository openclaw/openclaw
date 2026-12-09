import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";

export async function isPrivateSessionTarget(
  cfg: OpenClawConfig,
  sessionKey: string,
  fallbackAgentId?: string,
) {
  const agentId = parseAgentSessionKey(sessionKey)?.agentId ?? fallbackAgentId;
  if (!agentId) {
    return false;
  }
  const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId });
  const entry = await readSessionEntryReadOnlyInWorker({ agentId, sessionKey, storePath });
  return entry?.privateSession === true;
}
