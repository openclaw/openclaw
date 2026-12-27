import { isDeepStrictEqual } from "node:util";
import type { SessionToolOverrides } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveSessionStoreIdentity } from "../gateway/session-store-key.js";
import { resolveOperatorMcpOAuthConnection } from "../plugins/mcp-auth-status.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import { operatorMcpOAuthIdentity } from "./mcp-oauth-identity.js";
import { McpOAuthClientConfigError } from "./mcp-oauth-provider.js";
import type { McpOAuthSession } from "./mcp-oauth-store.types.js";

export type McpOAuthMetadataReader = (config: OpenClawConfig) => PluginMetadataSnapshot | undefined;

type McpOAuthServer = { serverName: string; storeKey: string };

function isCurrentMcpOAuthServer(
  { serverName, storeKey }: McpOAuthServer,
  source: {
    config: OpenClawConfig;
    metadata?: PluginMetadataSnapshot;
    serverEnabled?: boolean;
  },
): boolean {
  const connection = resolveOperatorMcpOAuthConnection({ ...source, serverName });
  return (
    connection !== undefined &&
    operatorMcpOAuthIdentity(serverName, connection.config.url).storeKey === storeKey
  );
}

type McpOAuthAttemptAccess = { everyone: boolean; session?: McpOAuthSession };

export function resolveMcpOAuthAttemptAccess(
  params: McpOAuthServer & {
    cfg: OpenClawConfig;
    readMetadata: McpOAuthMetadataReader;
    serverEnabled?: boolean;
    session?: { agentId?: string; sessionKey: string };
  },
): McpOAuthAttemptAccess {
  const { cfg, serverName } = params;
  if (
    params.serverEnabled !== true ||
    isCurrentMcpOAuthServer(params, { config: cfg, metadata: params.readMetadata(cfg) })
  ) {
    return { everyone: true };
  }
  if (!params.session) {
    return { everyone: false };
  }
  const { agentId, canonicalKey } = resolveSessionStoreIdentity({ cfg, ...params.session });
  if (!isIncognitoSessionKey(canonicalKey)) {
    return { everyone: false, session: { agentId, sessionKey: canonicalKey } };
  }
  throw new McpOAuthClientConfigError(
    `MCP server "${serverName}" is on only in this Incognito chat, so you cannot sign in from here. ` +
      "Sign in from an ordinary chat that has the server on, or turn the server on in Settings → MCP and sign in there. Then use it in this chat.",
  );
}

export function canReuseMcpOAuthAttempt(
  { everyone, session }: McpOAuthAttemptAccess,
  startedBy: McpOAuthSession | undefined,
): boolean {
  return everyone
    ? !isIncognitoSessionKey(startedBy?.sessionKey)
    : isDeepStrictEqual(startedBy, session);
}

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
  const storedIncognito = isIncognitoSessionKey(session?.sessionKey);
  const readServerAccess = (): "everyone" | "session" | undefined => {
    const config = params.readConfig();
    const metadata = params.readMetadata?.(config);
    const isCurrent = (serverEnabled?: boolean) =>
      isCurrentMcpOAuthServer(params, { config, metadata, serverEnabled });
    if (isCurrent()) {
      return "everyone";
    }
    return session && isCurrent(true) ? "session" : undefined;
  };
  return {
    async prepare(): Promise<boolean> {
      return (
        !session ||
        storedIncognito ||
        readServerAccess() !== "session" ||
        (await sessionOverrides?.prepare(session)) === true
      );
    },
    isAdmitted(): boolean {
      if (storedIncognito) {
        return false;
      }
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
