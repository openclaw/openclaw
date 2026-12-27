import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadExactSessionEntryReadOnly } from "../config/sessions/session-accessor.sqlite-exact-read.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveSessionStoreIdentity } from "../gateway/session-store-key.js";
import { resolveOperatorMcpOAuthConnection } from "../plugins/mcp-auth-status.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { readMcpOAuthAuthorizationState } from "./mcp-oauth-authorization-facts.js";
import { operatorMcpOAuthIdentity } from "./mcp-oauth-identity.js";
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

export function isMcpOAuthAttemptAdmitted(params: {
  config: OpenClawConfig;
  metadata?: PluginMetadataSnapshot;
  serverName: string;
  storeKey: string;
  session?: McpOAuthSession;
}): boolean {
  const { config, metadata, serverName, session } = params;
  const isCurrentServer = (serverEnabled?: boolean) => {
    const connection = resolveOperatorMcpOAuthConnection({
      config,
      metadata,
      serverName,
      serverEnabled,
    });
    return (
      connection !== undefined &&
      operatorMcpOAuthIdentity(serverName, connection.config.url).storeKey === params.storeKey
    );
  };
  if (isCurrentServer()) {
    return true;
  }
  if (!session || !isCurrentServer(true)) {
    return false;
  }
  const overrides = loadExactSessionEntryReadOnly({
    ...session,
    storePath: resolveSessionStorePathCore(config.session?.store, { agentId: session.agentId }),
    clone: false,
  })?.entry.toolOverrides?.mcpServers;
  return Boolean(
    overrides && Object.hasOwn(overrides, serverName) && overrides[serverName] === true,
  );
}
