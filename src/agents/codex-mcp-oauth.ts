import { createHash, createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { pipeline } from "node:stream/promises";
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/client";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isRequestBodyLimitError, readRequestBodyWithLimit } from "../infra/http-body.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { safeEqualSecret } from "../security/secret-equal.js";
import { decodeHeaderEnvPlaceholder } from "./bundle-mcp-adapter.js";
import type { LocalCodexMcpConnection } from "./codex-mcp-config.types.js";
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
  sessionId: string;
  identity: McpOAuthIdentity;
  config: ResolvedHttpMcpTransportConfig;
  grant: Awaited<ReturnType<typeof captureMcpOAuthAuthorization>>;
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
  const signal = AbortSignal.any([closed.signal, client, grant.retirementSignal]);
  let body: string | undefined;
  if (req.method === "POST") {
    if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      res.writeHead(415).end();
      return;
    }
    body = await readRequestBodyWithLimit(req, {
      maxBytes: STDIO_DEFAULT_MAX_BUFFER_SIZE,
      destroyOnLimit: false,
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
    "last-event-id",
    ...Object.keys(req.headers).filter((headerName) => headerName.startsWith("mcp-")),
  ]) {
    const value = req.headers[name];
    if (typeof value === "string") {
      headers.set(name, value);
    }
  }
  for (const [name, value] of Object.entries(withoutMcpAuthorizationHeader(config.headers) ?? {})) {
    const header = name.toLowerCase();
    const resolved = decodeHeaderEnvPlaceholder(value)
      ? req.headers[header === "origin" || header === "host" ? "x-openclaw-mcp-" + header : header]
      : value;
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
    sslVerify: config.sslVerify,
    clientCert: config.clientCert,
    clientKey: config.clientKey,
    requestTimeoutMs: config.requestTimeoutMs,
    maxRedirects: 0,
    preserveHostHeader: true,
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
    await pipeline(authorizedBody(response.body, grant), res, { signal });
  } else {
    res.end();
  }
}

async function* authorizedBody(body: ReadableStream<Uint8Array>, grant: Binding["grant"]) {
  for await (const chunk of body) {
    await grant.revalidateStream();
    yield chunk;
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
    void forward(req, res, route, signal).catch((error: unknown) => {
      if (res.headersSent) {
        res.destroy();
      } else {
        res.writeHead(isRequestBodyLimitError(error) ? error.statusCode : 502).end();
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
    if (previous?.fingerprint === fingerprint && !previous.grant.retirementSignal.aborted) {
      return { url: origin + path, token: previous.token };
    }
    const token = randomBytes(32).toString("base64url");
    registerSecretValueForRedaction(token);
    previous?.grant.dispose();
    routes.set(path, {
      sessionId: connection.sessionId,
      identity,
      config,
      grant,
      token,
      fingerprint,
    });
    retained = true;
    return { url: origin + path, token };
  } finally {
    if (!retained) {
      grant.dispose();
    }
  }
}

export async function reconcileCodexMcpOAuthProjection(
  connection: LocalCodexMcpConnection,
  config: unknown,
) {
  const pending = clients.get(connection.signal);
  if (!pending) {
    return;
  }
  const { routes, origin } = await pending;
  const servers = isRecord(config) && isRecord(config.mcp_servers) ? config.mcp_servers : {};
  for (const [path, binding] of routes) {
    if (binding.sessionId !== connection.sessionId) {
      continue;
    }
    const server = servers[binding.identity.serverName];
    if (
      isRecord(server) &&
      server.url === origin + path &&
      isRecord(server.http_headers) &&
      server.http_headers.Authorization === "Bearer " + binding.token
    ) {
      continue;
    }
    routes.delete(path);
    binding.grant.dispose();
  }
}
