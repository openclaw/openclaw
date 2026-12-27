import type { IncomingMessage, ServerResponse } from "node:http";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readMcpOAuthAttemptSession } from "../agents/mcp-oauth-authorization-facts.js";
import { resolveSessionMcpOAuthTransport } from "../agents/mcp-oauth-client-secret.js";
import {
  type McpOAuthIdentity,
  operatorMcpOAuthIdentity,
  requesterMcpOAuthStoreKeyPrefix,
} from "../agents/mcp-oauth-identity.js";
import { MCP_OAUTH_LINK_CALLBACK_PATH } from "../agents/mcp-oauth-link.js";
import { McpOAuthClientConfigError } from "../agents/mcp-oauth-provider.js";
import { createMcpOAuthAdmission } from "../agents/mcp-oauth-session-admission.js";
import { readMcpOAuthPendingAuthorization, readMcpOAuthStore } from "../agents/mcp-oauth-store.js";
import { findMcpOAuthTransportError } from "../agents/mcp-oauth-transport-error.js";
import { cancelMcpOAuthAuthorization, completeOAuthCallback } from "../agents/mcp-oauth.js";
import { resolveMcpTransportConfig } from "../agents/mcp-transport-config.js";
import { createRuntimeConfigReader } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { OAUTH_PAGE_CSP } from "../infra/oauth-page-csp.js";
import { loadEnabledBundleMcpConfig } from "../plugins/bundle-mcp.js";
import { resolveOperatorMcpOAuthConnection } from "../plugins/mcp-auth-status.js";
import { renderOAuthPage } from "../shared/oauth-page.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import {
  createGatewayMcpOAuthMetadataReader,
  createMcpOAuthSessionOverrides,
  type McpOAuthSessionContext,
} from "./mcp-oauth-live-readers.js";

const MCP_OAUTH_CALLBACK_PATH = MCP_OAUTH_LINK_CALLBACK_PATH;
const MCP_OAUTH_CALLBACK_MAX_URL_BYTES = 8 * 1024;
const CONNECTED_HTML = renderOAuthPage({
  title: "Account connected",
  heading: "You’re connected",
  message: "You can close this tab and return to the chat.",
});
const RETRY_HTML = renderOAuthPage({
  title: "Sign-in incomplete",
  heading: "Sign-in didn’t complete",
  state: "error",
  message: "Ask the bot to connect again.",
});
const EXPIRED_HTML = renderOAuthPage({
  title: "Sign-in link expired",
  heading: "This sign-in link expired or was already used",
  state: "error",
  message: "Ask the bot to connect again.",
});
const CERTIFICATE_RECOVERY_HTML = renderOAuthPage({
  title: "Sign-in needs a certificate fix",
  heading: "OpenClaw couldn’t verify the sign-in provider’s security certificate",
  state: "error",
  message:
    "Fix the certificate. If a private CA issued it, set NODE_EXTRA_CA_CERTS to that CA’s PEM file before OpenClaw starts, then ask the bot to connect again.",
});
const HTTPS_RECOVERY_HTML = renderOAuthPage({
  title: "Sign-in needs an HTTPS fix",
  heading: "Sign-in discovery was redirected from HTTPS to HTTP",
  state: "error",
  message: "Ask the provider administrator to restore HTTPS, then ask the bot to connect again.",
});
const SECRET_RECOVERY_HTML = renderOAuthPage({
  title: "Sign-in needs the app secret",
  heading: "OpenClaw couldn’t read the OAuth app secret",
  state: "error",
  message:
    "Ask the Gateway administrator to restore the OAuth app secret, then ask the bot to connect again.",
});
const SESSION_LOADING_HTML = renderOAuthPage({
  title: "OpenClaw is still loading",
  heading: "OpenClaw is still loading this chat",
  state: "error",
  message: "Your sign-in link still works. Wait a moment, then reload this page.",
});

type CallbackLog = Pick<Console, "warn">;

function respondHtml(res: ServerResponse, status: number, body: string): void {
  res.statusCode = status;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Content-Security-Policy", OAUTH_PAGE_CSP);
  res.end(body);
}

function sharedServerFailurePage(error: unknown): string {
  if (error instanceof McpOAuthClientConfigError && error.reason === "secret-unavailable") {
    return SECRET_RECOVERY_HTML;
  }
  switch (findMcpOAuthTransportError(error)?.reason) {
    case "tls-certificate":
      return CERTIFICATE_RECOVERY_HTML;
    case "insecure-redirect":
      return HTTPS_RECOVERY_HTML;
    default:
      return RETRY_HTML;
  }
}

function isPerRequesterServer(server: Record<string, unknown>): boolean {
  const oauth = isRecord(server.oauth) ? server.oauth : undefined;
  return server.enabled !== false && server.auth === "oauth" && oauth?.identity === "per-requester";
}

export async function handleMcpOAuthCallback(
  req: IncomingMessage,
  res: ServerResponse,
  params: {
    config: OpenClawConfig;
    log: CallbackLog;
    getGatewayRequestContext?: () => McpOAuthSessionContext | undefined;
  },
): Promise<boolean> {
  if (req.method !== "GET") {
    return false;
  }
  const rawUrl = req.url ?? "/";
  const url = new URL(rawUrl, "http://localhost");
  if (url.pathname !== MCP_OAUTH_CALLBACK_PATH) {
    return false;
  }
  const configuredServers = Object.entries(params.config.mcp?.servers ?? {})
    .toSorted(([left], [right]) => left.localeCompare(right))
    .flatMap(([serverName, rawServer]) => {
      if (!isPerRequesterServer(rawServer)) {
        return [];
      }
      const resolved = resolveMcpTransportConfig(serverName, rawServer, { logWarnings: false });
      return resolved?.kind === "http" && resolved.auth === "oauth"
        ? [{ serverName, resolved }]
        : [];
    });
  const readMetadata = createGatewayMcpOAuthMetadataReader();
  const metadata = readMetadata(params.config);
  const bundled = metadata
    ? loadEnabledBundleMcpConfig({
        cfg: params.config,
        workspaceDir: metadata.workspaceDir ?? "",
        manifestRegistry: metadata.manifestRegistry,
      }).config.mcpServers
    : {};
  const sharedServers = [
    ...new Set([...Object.keys(params.config.mcp?.servers ?? {}), ...Object.keys(bundled)]),
  ].flatMap((serverName) => {
    const connection = resolveOperatorMcpOAuthConnection({
      config: params.config,
      metadata,
      serverName,
      serverEnabled: true,
    });
    return connection ? [{ serverName, resolved: connection.config }] : [];
  });
  if (configuredServers.length === 0 && sharedServers.length === 0) {
    return false;
  }
  if (Buffer.byteLength(rawUrl, "utf8") > MCP_OAUTH_CALLBACK_MAX_URL_BYTES) {
    respondHtml(res, 400, RETRY_HTML);
    return true;
  }

  const state = url.searchParams.get("state")?.trim();
  const context = captureOpenClawStateWorkerContext();
  const storeKey = state ? await readMcpOAuthPendingAuthorization(state, context) : undefined;
  const pending = storeKey ? await readMcpOAuthStore(storeKey, context) : undefined;
  if (
    !storeKey ||
    !state ||
    (URL.parse(pending?.lastAuthorizationUrl ?? "")
      ?.searchParams.get("state")
      ?.trim() || undefined) !== state
  ) {
    respondHtml(res, 404, EXPIRED_HTML);
    return true;
  }

  const requesterServer = configuredServers.find(({ serverName, resolved }) =>
    storeKey.startsWith(requesterMcpOAuthStoreKeyPrefix(serverName, resolved.url)),
  );
  const sharedServer =
    URL.parse(pending?.redirectUrl ?? "")?.pathname === MCP_OAUTH_LINK_CALLBACK_PATH
      ? sharedServers.find(
          ({ serverName, resolved }) =>
            storeKey === operatorMcpOAuthIdentity(serverName, resolved.url).storeKey,
        )
      : undefined;
  const configuredServer = requesterServer ?? sharedServer;
  if (!configuredServer) {
    respondHtml(res, 404, EXPIRED_HTML);
    return true;
  }
  const identity: McpOAuthIdentity = {
    storeKey,
    principal: requesterServer ? "requester" : "operator",
    serverName: configuredServer.serverName,
    serverUrl: configuredServer.resolved.url,
  };
  const admission =
    sharedServer &&
    createMcpOAuthAdmission({
      readConfig: createRuntimeConfigReader(params.config),
      readMetadata,
      sessionOverrides: createMcpOAuthSessionOverrides(() => params.getGatewayRequestContext?.()),
      serverName: sharedServer.serverName,
      storeKey,
      session: pending && readMcpOAuthAttemptSession(pending),
    });
  const code = url.searchParams.get("code")?.trim();
  const iss = url.searchParams.get("iss");
  try {
    if (admission && !(await admission.prepare())) {
      respondHtml(res, 503, SESSION_LOADING_HTML);
      return true;
    }
    if (url.searchParams.has("error") || !code || url.searchParams.getAll("iss").length > 1) {
      if (!admission || admission.isAdmitted()) {
        respondHtml(res, 400, RETRY_HTML);
      } else {
        await cancelMcpOAuthAuthorization(identity, state);
        respondHtml(res, 404, EXPIRED_HTML);
      }
      return true;
    }
    const result = await completeOAuthCallback(
      identity,
      sharedServer && admission
        ? {
            resolveConfig: () =>
              resolveSessionMcpOAuthTransport(
                params.config,
                sharedServer.serverName,
                sharedServer.resolved,
              ),
            isAdmitted: admission.isAdmitted,
          }
        : configuredServer.resolved,
      { code, state, ...(iss === null ? {} : { iss }) },
      undefined,
      context,
    );
    if (result === "expired") {
      respondHtml(res, 404, EXPIRED_HTML);
      return true;
    }
    respondHtml(res, 200, CONNECTED_HTML);
  } catch (error) {
    params.log.warn(
      `MCP OAuth callback failed for server "${configuredServer.serverName}": ${formatErrorMessage(error)}`,
    );
    respondHtml(res, 400, sharedServer ? sharedServerFailurePage(error) : RETRY_HTML);
  }
  return true;
}
