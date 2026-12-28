import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  closeHttpServer,
  listenLoopback,
  readRequestText,
  respondJson,
} from "../../test/helpers/gateway-integration-fixtures.js";
import type { McpServerConfig } from "../config/types.mcp.js";
import { resolveMcpTransportConfig } from "./mcp-transport-config.js";

const scopeNames = (scope: string) => scope.split(" ").filter(Boolean);

type RpcMessage = { id?: number; method?: string; params?: { name?: string } };

export async function startScopedMcpServer() {
  let origin = "";
  let issued = 0;
  let authorizedScope = "";
  let authorizedClient: string | undefined;
  const accessScopes = new Map<string, string>();
  const refreshScopes = new Map<string, string>();
  const refreshRequests: string[] = [];
  const registrations: Record<string, unknown>[] = [];
  const bearers: string[] = [];
  const control: {
    codeScope?: string;
    refreshScope?: string;
    rejectsRefreshScope?: boolean;
    rotatesOnlyForOfflineAccess?: boolean;
    expiresIn: number;
    rejectsBearers?: boolean;
    unauthorizedError: string;
    unauthorizedScope?: string;
    writeStatus: number;
    writeChallenge: string;
    duringCall?: () => void;
    beforeSetup?: (step: "discovery" | "registration") => Promise<void>;
    keepsRefusalsOpen?: boolean;
    readFailure?: "error result" | "rejection";
  } = {
    expiresIn: 3600,
    unauthorizedError: "invalid_token",
    writeStatus: 403,
    writeChallenge: 'error="insufficient_scope", scope="docs.write"',
  };
  const openRefusals = new Set<ServerResponse>();
  const refuse = (response: ServerResponse, status: number, challenge: string) => {
    response.writeHead(status, { "WWW-Authenticate": `Bearer ${challenge}` });
    if (!control.keepsRefusalsOpen) {
      return response.end();
    }
    openRefusals.add(response);
    response.once("close", () => openRefusals.delete(response));
    return response.write("refused");
  };
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const path = request.url ?? "/";
    if (path.startsWith("/.well-known/oauth-protected-resource")) {
      await control.beforeSetup?.("discovery");
      return respondJson(response, {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        scopes_supported: ["docs.read", "docs.write"],
      });
    }
    if (path.startsWith("/.well-known/oauth-authorization-server")) {
      return respondJson(response, {
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: ["docs.read", "docs.write", "offline_access"],
      });
    }
    if (path === "/register") {
      const metadata = JSON.parse(await readRequestText(request)) as Record<string, unknown>;
      registrations.push(metadata);
      await control.beforeSetup?.("registration");
      const suffix = registrations.length > 1 ? `-${registrations.length}` : "";
      return respondJson(response, { ...metadata, client_id: `fixture-client${suffix}` }, 201);
    }
    if (path === "/token") {
      const body = await readRequestText(request);
      const form = new URLSearchParams(body);
      const refreshes = form.get("grant_type") === "refresh_token";
      const presented = form.get("refresh_token") ?? "";
      const originalScope = refreshes ? refreshScopes.get(presented) : authorizedScope;
      const wrongClient =
        !refreshes && authorizedClient !== undefined && form.get("client_id") !== authorizedClient;
      if (originalScope === undefined || wrongClient) {
        return respondJson(response, { error: "invalid_grant" }, 400);
      }
      const requestedScope = refreshes ? form.get("scope") : null;
      if (refreshes) {
        refreshRequests.push(body);
      }
      if (
        requestedScope !== null &&
        (control.rejectsRefreshScope ||
          !scopeNames(requestedScope).every((name) => scopeNames(originalScope).includes(name)))
      ) {
        return respondJson(response, { error: "invalid_scope" }, 400);
      }
      const statedScope = refreshes ? control.refreshScope : control.codeScope;
      const accessToken = `fixture-access-${++issued}`;
      const refreshToken = `fixture-refresh-${issued}`;
      accessScopes.set(accessToken, statedScope ?? requestedScope ?? originalScope);
      const rotates =
        !refreshes ||
        !control.rotatesOnlyForOfflineAccess ||
        scopeNames(requestedScope ?? originalScope).includes("offline_access");
      refreshScopes.delete(presented);
      if (rotates) {
        refreshScopes.set(refreshToken, originalScope);
      }
      return respondJson(response, {
        access_token: accessToken,
        ...(rotates ? { refresh_token: refreshToken } : {}),
        token_type: "Bearer",
        expires_in: control.expiresIn,
        ...(statedScope === undefined ? {} : { scope: statedScope }),
      });
    }
    if (path !== "/mcp" || request.method !== "POST") {
      return response.writeHead(405).end();
    }
    const message = JSON.parse(await readRequestText(request)) as RpcMessage;
    const bearer = request.headers.authorization?.replace(/^Bearer /u, "") ?? "";
    bearers.push(bearer);
    const permissions = control.rejectsBearers ? undefined : accessScopes.get(bearer);
    if (permissions === undefined) {
      const scope = control.unauthorizedScope;
      return refuse(
        response,
        401,
        `error="${control.unauthorizedError}"${scope ? `, scope="${scope}"` : ""}`,
      );
    }
    if (message.id === undefined) {
      return response.writeHead(202).end();
    }
    const reply = (result: unknown) =>
      respondJson(response, { jsonrpc: "2.0", id: message.id, result });
    if (message.method === "initialize") {
      return reply({
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "docs", version: "1" },
      });
    }
    if (message.method === "tools/list") {
      return reply({
        tools: ["read_page", "write_page"].map((name) => ({
          name,
          inputSchema: { type: "object" },
        })),
      });
    }
    if (message.method === "tools/call") {
      control.duringCall?.();
      if (message.params?.name === "read_page" && control.readFailure) {
        return control.readFailure === "error result"
          ? reply({ content: [{ type: "text", text: "page is locked" }], isError: true })
          : respondJson(response, {
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32000, message: "page is locked" },
            });
      }
      return message.params?.name === "write_page" &&
        !scopeNames(permissions).includes("docs.write")
        ? refuse(response, control.writeStatus, control.writeChallenge)
        : reply({ content: [{ type: "text", text: "page text" }] });
    }
    return respondJson(response, {
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32601, message: "Method not found" },
    });
  };
  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      response.destroy(error instanceof Error ? error : new Error("MCP fixture failed"));
    });
  });
  origin = await listenLoopback(server);
  return {
    origin,
    url: `${origin}/mcp`,
    control,
    registrations,
    bearers,
    refreshRequests,
    openRefusals,
    permissionsOf: (accessToken: string) => accessScopes.get(accessToken),
    authorize: (scope: string, client?: string) => {
      authorizedScope = scope;
      authorizedClient = client;
    },
    allow: (accessToken: string, scope: string) => accessScopes.set(accessToken, scope),
    allowRefresh: (refreshToken: string, scope: string) => refreshScopes.set(refreshToken, scope),
    revoke: (accessToken: string) => accessScopes.delete(accessToken),
    revokeRefresh: (refreshToken: string) => refreshScopes.delete(refreshToken),
    close: () => closeHttpServer(server),
  };
}

export type ScopedMcpOAuthConfig = NonNullable<McpServerConfig["oauth"]>;

export function scopedMcpServerConfig(url: string, oauth: ScopedMcpOAuthConfig) {
  const server = { url, transport: "streamable-http" as const, auth: "oauth" as const, oauth };
  const resolved = resolveMcpTransportConfig("docs", server, { logWarnings: false });
  if (resolved?.kind !== "http") {
    throw new Error("Expected an HTTP MCP server fixture");
  }
  return { server, resolved };
}
