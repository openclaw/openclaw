import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadExactSessionEntryReadOnly } from "../config/sessions/session-accessor.sqlite-exact-read.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveSessionStoreIdentity } from "../gateway/session-store-key.js";
import { readMcpOAuthAuthorizationState } from "./mcp-oauth-authorization-facts.js";
import type { McpOAuthSession, McpOAuthStore } from "./mcp-oauth-store.types.js";

export function resolveMcpOAuthSession(
  cfg: OpenClawConfig,
  session: { agentId?: string; sessionKey: string },
): McpOAuthSession {
  const { agentId, canonicalKey } = resolveSessionStoreIdentity({ cfg, ...session });
  return { agentId, sessionKey: canonicalKey };
}

export function readMcpOAuthAttemptSession(
  store: Pick<McpOAuthStore, "authorizationSession" | "lastAuthorizationUrl">,
): McpOAuthSession | undefined {
  const session = store.authorizationSession;
  return session && session.state === readMcpOAuthAuthorizationState(store.lastAuthorizationUrl)
    ? { agentId: session.agentId, sessionKey: session.sessionKey }
    : undefined;
}

export function isMcpOAuthAttemptAdmitted(
  cfg: OpenClawConfig,
  serverName: string,
  session: McpOAuthSession | undefined,
): boolean {
  if (cfg.mcp?.servers?.[serverName]?.enabled !== false) {
    return true;
  }
  if (!session) {
    return false;
  }
  const overrides = loadExactSessionEntryReadOnly({
    ...session,
    storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId: session.agentId }),
    clone: false,
  })?.entry.toolOverrides?.mcpServers;
  return Boolean(
    overrides && Object.hasOwn(overrides, serverName) && overrides[serverName] === true,
  );
}
