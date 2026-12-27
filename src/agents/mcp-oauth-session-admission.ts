import type { SessionToolOverrides } from "../config/sessions/types.js";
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

export type McpOAuthMetadataReader = (config: OpenClawConfig) => PluginMetadataSnapshot | undefined;

export type McpOAuthSessionOverrides = {
  prepare(session: McpOAuthSession): Promise<boolean>;
  read(session: McpOAuthSession): SessionToolOverrides["mcpServers"];
};

export function createMcpOAuthAdmission(params: {
  readConfig: () => OpenClawConfig;
  readMetadata?: McpOAuthMetadataReader;
  sessionOverrides?: McpOAuthSessionOverrides;
  serverName: string;
  storeKey: string;
  session?: McpOAuthSession;
}) {
  const { serverName, session, sessionOverrides } = params;
  const readServerAccess = (): "everyone" | "session" | undefined => {
    const config = params.readConfig();
    const metadata = params.readMetadata?.(config);
    const isCurrent = (serverEnabled?: boolean) => {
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
    if (isCurrent()) {
      return "everyone";
    }
    return session && isCurrent(true) ? "session" : undefined;
  };
  return {
    async prepare(): Promise<boolean> {
      return (
        !session ||
        readServerAccess() !== "session" ||
        (await sessionOverrides?.prepare(session)) === true
      );
    },
    isAdmitted(): boolean {
      try {
        const access = readServerAccess();
        if (access !== "session") {
          return access === "everyone";
        }
        const overrides = session && sessionOverrides?.read(session);
        return Boolean(
          overrides && Object.hasOwn(overrides, serverName) && overrides[serverName] === true,
        );
      } catch {
        return false;
      }
    },
  };
}
