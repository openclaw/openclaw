import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  closeHttpServer,
  listenLoopback,
  readRequestText,
  respondJson,
} from "../../test/helpers/gateway-integration-fixtures.js";
import type { McpServerConfig } from "../config/types.mcp.js";
import { resolveMcpTransportConfig } from "./mcp-transport-config.js";

type RpcMessage = { id?: number; method?: string; params?: { name?: string } };

export async function startScopedMcpServer() {
  let origin = "";
  let issued = 0;
  const grants = new Map<string, string>();
  const registrations: Record<string, unknown>[] = [];
  const bearers: string[] = [];
  const control: {
    codeScope?: string;
    refreshScope?: string;
    expiresIn: number;
    unauthorizedScope?: string;
    writeChallenge: string;
  } = { expiresIn: 3600, writeChallenge: 'error="insufficient_scope", scope="docs.write"' };
  const refuse = (response: ServerResponse, status: number, challenge: string) =>
    response.writeHead(status, { "WWW-Authenticate": `Bearer ${challenge}` }).end();
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const path = request.url ?? "/";
    if (path.startsWith("/.well-known/oauth-protected-resource")) {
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
      return respondJson(response, { ...metadata, client_id: "fixture-client" }, 201);
    }
    if (path === "/token") {
      const form = new URLSearchParams(await readRequestText(request));
      const scope =
        form.get("grant_type") === "refresh_token" ? control.refreshScope : control.codeScope;
      const accessToken = `fixture-access-${++issued}`;
      grants.set(accessToken, scope ?? "docs.read");
      return respondJson(response, {
        access_token: accessToken,
        refresh_token: `fixture-refresh-${issued}`,
        token_type: "Bearer",
        expires_in: control.expiresIn,
        ...(scope === undefined ? {} : { scope }),
      });
    }
    if (path !== "/mcp" || request.method !== "POST") {
      return response.writeHead(405).end();
    }
    const message = JSON.parse(await readRequestText(request)) as RpcMessage;
    const bearer = request.headers.authorization?.replace(/^Bearer /u, "") ?? "";
    bearers.push(bearer);
    if (!grants.has(bearer)) {
      const scope = control.unauthorizedScope;
      return refuse(response, 401, `error="invalid_token"${scope ? `, scope="${scope}"` : ""}`);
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
      return message.params?.name === "write_page"
        ? refuse(response, 403, control.writeChallenge)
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
    allow: (accessToken: string) => grants.set(accessToken, "docs.read"),
    revoke: (accessToken: string) => grants.delete(accessToken),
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
