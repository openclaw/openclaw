import { isDeepStrictEqual } from "node:util";
import { resolveGatewayPublicOrigin } from "../config/gateway-public-origin.js";
import { resolveGatewayPort } from "../config/paths.js";
import { createRuntimeConfigReader } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveOperatorMcpOAuthConnection } from "../plugins/mcp-auth-status.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { readMcpOAuthAttemptSession } from "./mcp-oauth-authorization-facts.js";
import { resolveSessionMcpOAuthTransport } from "./mcp-oauth-client-secret.js";
import { operatorMcpOAuthIdentity } from "./mcp-oauth-identity.js";
import { configuredMcpOAuthClient, reusableMcpOAuthDiscoveryState } from "./mcp-oauth-provider.js";
import {
  createMcpOAuthAdmission,
  resolveMcpOAuthSession,
  type McpOAuthMetadataReader,
  type McpOAuthSessionOverrides,
} from "./mcp-oauth-session-admission.js";
import { createMcpOAuthSignInError } from "./mcp-oauth-sign-in-failure.js";
import { isMcpOAuthStoreBoundToClient } from "./mcp-oauth-status.js";
import { readMcpOAuthPendingAuthorization, readMcpOAuthStore } from "./mcp-oauth-store.js";
import {
  assertMcpOAuthClientRedirect,
  completeOAuthCallback,
  startMcpOAuthAuthorization,
} from "./mcp-oauth.js";
import type { ResolvedHttpMcpTransportConfig } from "./mcp-transport-config.js";

export const MCP_OAUTH_LINK_CALLBACK_PATH = "/oauth/mcp/callback";

function resolveMcpOAuthLinkRedirectUrl(cfg: OpenClawConfig): string {
  return `${resolveGatewayPublicOrigin(cfg) ?? `http://127.0.0.1:${resolveGatewayPort(cfg)}`}${MCP_OAUTH_LINK_CALLBACK_PATH}`;
}

export type McpOAuthLinkStart =
  | { status: "authorized"; serverName: string }
  | {
      status: "redirect";
      serverName: string;
      authorizationUrl: string;
      redirectUrl: string;
      usesPublicOrigin: boolean;
    };

type ConnectionParams = {
  cfg: OpenClawConfig;
  metadata?: PluginMetadataSnapshot;
  serverName: string;
  serverEnabled?: boolean;
};

type SharedConnection = { config: ResolvedHttpMcpTransportConfig };

function resolveConnection(params: ConnectionParams, resolved?: SharedConnection) {
  const resolve = (serverEnabled?: boolean) =>
    resolveOperatorMcpOAuthConnection({
      config: params.cfg,
      metadata: params.metadata,
      serverName: params.serverName,
      serverEnabled,
    });
  let turnedOffInChat: boolean;
  try {
    const connection = resolved ?? resolve(params.serverEnabled);
    if (connection) {
      return {
        config: connection.config,
        identity: operatorMcpOAuthIdentity(params.serverName, connection.config.url, params.cfg),
      };
    }
    turnedOffInChat = params.serverEnabled === false && resolve(true) !== undefined;
  } catch {
    throw new Error("MCP connection settings could not be read. Review the server settings.");
  }
  throw new Error(
    turnedOffInChat
      ? "This MCP server is turned off in this chat. Turn it on here, then ask to connect again."
      : "This MCP server has no shared OAuth sign-in. Check its name and OAuth settings; per-requester servers connect through the channel.",
  );
}

export async function startOperatorMcpOAuthLink(
  params: ConnectionParams & {
    session?: { agentId?: string; sessionKey: string };
    readMetadata?: McpOAuthMetadataReader;
    assertCurrent?: () => void;
  },
  connection?: SharedConnection,
): Promise<McpOAuthLinkStart> {
  const { identity, config } = resolveConnection(params, connection);
  const redirectUrl = resolveMcpOAuthLinkRedirectUrl(params.cfg);
  try {
    params.assertCurrent?.();
    const session =
      params.serverEnabled === true && params.session
        ? resolveMcpOAuthSession({
            cfg: params.cfg,
            serverName: params.serverName,
            storeKey: identity.storeKey,
            readMetadata: params.readMetadata ?? (() => params.metadata),
            session: params.session,
          })
        : undefined;
    const stored = await readMcpOAuthStore(identity.storeKey);
    const pendingUrl = URL.parse(stored.lastAuthorizationUrl ?? "");
    const state = pendingUrl?.searchParams.get("state");
    const discovery = reusableMcpOAuthDiscoveryState(stored.discoveryState, config.oauth);
    const endpoint = URL.parse(
      discovery?.authorizationServerMetadata?.authorization_endpoint ?? "",
    );
    params.assertCurrent?.();
    assertMcpOAuthClientRedirect(identity.serverName, config.oauth, redirectUrl);
    const pending =
      state &&
      stored.redirectUrl === redirectUrl &&
      isDeepStrictEqual(readMcpOAuthAttemptSession(stored), session) &&
      isMcpOAuthStoreBoundToClient(stored, configuredMcpOAuthClient(config.oauth)) &&
      stored.codeVerifier &&
      (config.oauth?.clientSecret === undefined ||
        (pendingUrl?.origin === endpoint?.origin && pendingUrl?.pathname === endpoint?.pathname)) &&
      (await readMcpOAuthPendingAuthorization(state)) === identity.storeKey;
    params.assertCurrent?.();
    const result =
      pending && stored.lastAuthorizationUrl
        ? { status: "redirect" as const, authorizationUrl: stored.lastAuthorizationUrl }
        : await startMcpOAuthAuthorization(
            identity,
            await resolveSessionMcpOAuthTransport(params.cfg, params.serverName, config),
            { redirectUrl, session },
          );
    params.assertCurrent?.();
    return result.status === "authorized"
      ? { status: "authorized", serverName: params.serverName }
      : {
          status: "redirect",
          serverName: params.serverName,
          authorizationUrl: result.authorizationUrl,
          redirectUrl,
          usesPublicOrigin: Boolean(resolveGatewayPublicOrigin(params.cfg)),
        };
  } catch (error) {
    throw await createMcpOAuthSignInError(
      error,
      "MCP sign-in could not be started. Check the MCP server settings and Gateway logs.",
    );
  }
}

export async function completeOperatorMcpOAuthLink(
  params: Omit<ConnectionParams, "metadata"> & {
    callbackUrl: string;
    readMetadata?: McpOAuthMetadataReader;
    sessionOverrides?: McpOAuthSessionOverrides;
  },
  connection?: SharedConnection,
): Promise<"authorized" | "expired"> {
  const { identity, config } = resolveConnection(
    connection ? params : { ...params, metadata: params.readMetadata?.(params.cfg) },
    connection,
  );
  const callback = URL.parse(params.callbackUrl);
  if (
    !callback ||
    callback.username ||
    callback.password ||
    callback.hash ||
    callback.searchParams.has("error") ||
    callback.searchParams.getAll("state").length !== 1 ||
    callback.searchParams.getAll("code").length !== 1 ||
    callback.searchParams.getAll("iss").length > 1
  ) {
    throw new Error("Paste the complete MCP sign-in redirect URL from your browser.");
  }
  const state = callback.searchParams.get("state")?.trim();
  const code = callback.searchParams.get("code")?.trim();
  if (!state || !code) {
    throw new Error("Paste the complete MCP sign-in redirect URL from your browser.");
  }
  let sessionLoading = false;
  try {
    const stored = await readMcpOAuthStore(identity.storeKey);
    const redirect = URL.parse(stored.redirectUrl ?? "");
    if (
      redirect?.pathname !== MCP_OAUTH_LINK_CALLBACK_PATH ||
      callback.origin !== redirect.origin ||
      callback.pathname !== redirect.pathname ||
      (await readMcpOAuthPendingAuthorization(state)) !== identity.storeKey
    ) {
      return "expired";
    }
    const admission = createMcpOAuthAdmission({
      readConfig: createRuntimeConfigReader(params.cfg),
      readMetadata: params.readMetadata,
      sessionOverrides: params.sessionOverrides,
      serverName: params.serverName,
      storeKey: identity.storeKey,
      session: readMcpOAuthAttemptSession(stored),
    });
    if (!(await admission.prepare())) {
      sessionLoading = true;
      throw new Error("MCP sign-in chat session is still loading.");
    }
    const iss = callback.searchParams.get("iss");
    return await completeOAuthCallback(
      identity,
      {
        resolveConfig: () => resolveSessionMcpOAuthTransport(params.cfg, params.serverName, config),
        isAdmitted: admission.isAdmitted,
      },
      {
        code,
        state,
        ...(iss === null ? {} : { iss }),
      },
    );
  } catch (error) {
    throw await createMcpOAuthSignInError(
      error,
      sessionLoading
        ? "OpenClaw is still loading the chat that started this sign-in. Wait a moment, then paste the same URL again."
        : "MCP sign-in could not be completed. Start a new sign-in.",
    );
  }
}
