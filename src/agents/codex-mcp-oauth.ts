import { createHash, createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { pipeline } from "node:stream/promises";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/core";
import { readRequestBodyWithLimit } from "../infra/http-body.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { safeEqualSecret } from "../security/secret-equal.js";
import { decodeHeaderEnvPlaceholder } from "./bundle-mcp-adapter.js";
import type { LocalCodexMcpConnection } from "./codex-mcp-config.types.js";
import type { McpConnectionAuthority } from "./mcp-connection-authority.types.js";
import {
  buildMcpOAuthAuthorizationFetch,
  buildMcpOAuthHttpFetch,
  withoutMcpAuthorizationHeader,
} from "./mcp-http-fetch.js";
import { captureMcpOAuthAuthorization } from "./mcp-oauth-authorization.js";
import type { McpOAuthIdentity } from "./mcp-oauth-identity.js";
import { resolveMcpOAuthAccessToken } from "./mcp-oauth.js";
import type { ResolvedHttpMcpTransportConfig } from "./mcp-transport-config.js";

type Binding = {
  identity: McpOAuthIdentity;
  config: ResolvedHttpMcpTransportConfig;
  grant: McpConnectionAuthority;
  fingerprint: string;
  token: string;
};

const clients = new WeakMap<AbortSignal, ReturnType<typeof listen>>();

async function forward(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  binding: Binding,
  client: AbortSignal,
) {
  const { identity, config, grant } = binding;
  const closed = new AbortController();
  res.once("close", () => closed.abort());
  const signal = AbortSignal.any([closed.signal, client]);
  let body: string | undefined;
  if (req.method === "POST") {
    if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      res.writeHead(415).end();
      return;
    }
    body = await readRequestBodyWithLimit(req, {
      maxBytes: 1_048_576,
      timeoutMs: config.requestTimeoutMs,
    });
    if (!JSONRPCMessageSchema.safeParse(JSON.parse(body)).success) {
      res.writeHead(400).end();
      return;
    }
  } else if (req.method !== "GET" && req.method !== "DELETE") {
    res.writeHead(405).end();
    return;
  }
  const headers = new Headers();
  for (const name of [
    "accept",
    "content-type",
    "mcp-protocol-version",
    "mcp-session-id",
    "last-event-id",
    "mcp-method",
    "mcp-name",
  ]) {
    const value = req.headers[name];
    if (typeof value === "string") {
      headers.set(name, value);
    }
  }
  for (const [name, value] of Object.entries(withoutMcpAuthorizationHeader(config.headers) ?? {})) {
    const resolved = decodeHeaderEnvPlaceholder(value) ? req.headers[name.toLowerCase()] : value;
    if (typeof resolved === "string") {
      headers.set(name, resolved);
    }
  }
  grant.assertCurrent();
  const token = await resolveMcpOAuthAccessToken({
    identity,
    config: config.oauth,
    expectedAuthorizationId: grant.authorizationId,
    fetchFn: buildMcpOAuthAuthorizationFetch(config),
    signal,
  });
  headers.set("authorization", "Bearer " + token);
  const send = buildMcpOAuthHttpFetch({
    resourceUrl: config.url,
    requestTimeoutMs: config.requestTimeoutMs,
    maxRedirects: 0,
    beforeRequest: grant.assertCurrent,
  });
  const response = await send(config.url, { method: req.method, body, headers, signal });
  for (const name of ["content-type", "mcp-session-id", "mcp-protocol-version", "retry-after"]) {
    const value = response.headers.get(name);
    if (value) {
      res.setHeader(name, value);
    }
  }
  res.writeHead(response.status);
  if (response.body) {
    await pipeline(response.body, res, { signal });
  } else {
    res.end();
  }
}

async function listen(signal: AbortSignal) {
  signal.throwIfAborted();
  const routes = new Map<string, Binding>();
  const key = randomBytes(32);
  const server = http.createServer((req, res) => {
    const route = routes.get(req.url ?? "");
    if (
      !route ||
      req.headers.host !== "127.0.0.1:" + req.socket.localPort ||
      req.headers.origin !== undefined ||
      !safeEqualSecret(req.headers.authorization, "Bearer " + route.token)
    ) {
      res.writeHead(403).end();
      return;
    }
    void forward(req, res, route, signal).catch(() => {
      if (res.headersSent) {
        res.destroy();
      } else {
        res.writeHead(502).end();
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  if (signal.aborted) {
    server.close();
    signal.throwIfAborted();
  }
  server.unref();
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Codex MCP OAuth listener unavailable");
  }
  signal.addEventListener(
    "abort",
    () => {
      server.close();
      server.closeAllConnections();
      for (const binding of routes.values()) {
        binding.grant.dispose();
      }
      routes.clear();
    },
    { once: true },
  );
  return { routes, key, origin: "http://127.0.0.1:" + address.port };
}

export async function bindCodexMcpOAuth(
  connection: LocalCodexMcpConnection,
  identity: McpOAuthIdentity,
  config: ResolvedHttpMcpTransportConfig,
  signal?: AbortSignal,
) {
  const client = connection.signal;
  const grant = await captureMcpOAuthAuthorization({
    identity,
    assertCurrent: () => client.throwIfAborted(),
  });
  let retained = false;
  try {
    await resolveMcpOAuthAccessToken({
      identity,
      config: config.oauth,
      expectedAuthorizationId: grant.authorizationId,
      fetchFn: buildMcpOAuthAuthorizationFetch(config),
      signal,
    });
    let pending = clients.get(client);
    if (!pending) {
      pending = listen(client);
      clients.set(client, pending);
      void pending.catch(() => clients.delete(client));
    }
    const { routes, key, origin } = await pending;
    signal?.throwIfAborted();
    grant.assertCurrent();
    const path =
      "/mcp/" +
      createHmac("sha256", key)
        .update(JSON.stringify([connection.sessionId, identity.serverName]))
        .digest("hex");
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([config, grant.authorizationId]))
      .digest("hex");
    const previous = routes.get(path);
    if (previous?.fingerprint === fingerprint) {
      return { url: origin + path, token: previous.token };
    }
    const token = randomBytes(32).toString("base64url");
    registerSecretValueForRedaction(token);
    previous?.grant.dispose();
    routes.set(path, { identity, config, grant, token, fingerprint });
    retained = true;
    return { url: origin + path, token };
  } finally {
    if (!retained) {
      grant.dispose();
    }
  }
}
