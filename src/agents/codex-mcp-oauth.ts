import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { isIP } from "node:net";
import { pipeline } from "node:stream/promises";
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/client";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isRequestBodyLimitError, readRequestBodyWithLimit } from "../infra/http-body.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { safeEqualSecret } from "../security/secret-equal.js";
import { decodeHeaderEnvPlaceholder } from "./bundle-mcp-adapter.js";
import type { LocalCodexMcpConnection } from "./codex-mcp-config.types.js";
import { createCodexMcpOAuthConnector } from "./codex-mcp-oauth-connector.js";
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
  upstreamUrl?: string;
  path: string;
  url: string;
  threadId?: string;
  preparing: Set<Projection>;
  dispose: () => void;
  sessionId: string;
  identity: McpOAuthIdentity;
  config: ResolvedHttpMcpTransportConfig;
  grant: Awaited<ReturnType<typeof captureMcpOAuthAuthorization>>;
  fingerprint: string;
  token: string;
};

type Client = {
  routes: Map<string, Binding>;
  started?: ReturnType<typeof listen>;
  environment?: Promise<string>;
};
type Projection = {
  client: Client;
  threadId?: string;
  bindings: Set<Binding>;
  created: Set<Binding>;
  selected?: Set<Binding>;
  resuming: boolean;
  closed: boolean;
};
const clients = new WeakMap<AbortSignal, Client>();
const projections = new WeakMap<object, Projection>();

function clientFor(signal: AbortSignal) {
  signal.throwIfAborted();
  let client = clients.get(signal);
  if (!client) {
    client = { routes: new Map() };
    clients.set(signal, client);
  }
  return client;
}

function selectProjectionBindings(scope: Projection, config: unknown) {
  const servers = isRecord(config) && isRecord(config.mcp_servers) ? config.mcp_servers : {};
  return new Set(
    [...scope.bindings].filter((binding) => {
      const server = servers[binding.identity.serverName];
      return (
        isRecord(server) &&
        typeof server.url === "string" &&
        server.url === binding.url &&
        server.enabled !== false &&
        isRecord(server.http_headers) &&
        server.http_headers.Authorization === "Bearer " + binding.token
      );
    }),
  );
}

export function prepareCodexMcpOAuthProjection(
  params: LocalCodexMcpConnection & { threadId?: string },
) {
  const scope: Projection = {
    client: clientFor(params.signal),
    threadId: params.threadId,
    bindings: new Set(),
    created: new Set(),
    resuming: false,
    closed: false,
  };
  const key = {};
  let environmentId: string | undefined;
  const connection: LocalCodexMcpConnection = {
    signal: params.signal,
    sessionId: params.sessionId,
    projection: key,
  };
  projections.set(key, scope);
  const finish = () => {
    scope.closed = true;
    for (const binding of scope.bindings) {
      binding.preparing.delete(scope);
      if (!binding.threadId && !binding.preparing.size) {
        binding.dispose();
      }
    }
  };
  return {
    connection,
    get hasRoutes() {
      return scope.bindings.size > 0;
    },
    async register(
      register: (params: {
        environmentId: string;
        execServerUrl: string;
        authBearerToken: string;
      }) => Promise<void>,
    ) {
      const owner = scope.client;
      if (!scope.bindings.size || !owner.started) {
        return;
      }
      const { server, origin, routes } = await owner.started;
      if (!owner.environment) {
        const connector = createCodexMcpOAuthConnector({
          server,
          origin,
          signal: params.signal,
          authorize(url, headers, method) {
            const route = [...routes.values()].find(
              (candidate) =>
                new URL(candidate.config.url).href === url &&
                safeEqualSecret(headers.get("authorization"), "Bearer " + candidate.token),
            );
            return route
              ? {
                  path: route.path,
                  requestTimeoutMs: method === "GET" ? route.config.connectionTimeoutMs : undefined,
                }
              : false;
          },
        });
        const id = "openclaw-mcp-" + randomUUID();
        owner.environment = Promise.resolve()
          .then(() => register({ ...connector.registration, environmentId: id }))
          .then(() => id)
          .catch((error: unknown) => {
            connector.dispose();
            delete owner.environment;
            throw error;
          });
      }
      environmentId = await owner.environment;
      params.signal.throwIfAborted();
    },
    select(config: unknown, resumeThreadId?: string) {
      const selected = selectProjectionBindings(scope, config);
      scope.selected = new Set();
      if (!selected.size || !isRecord(config) || !isRecord(config.mcp_servers)) {
        return;
      }
      const servers = { ...config.mcp_servers };
      for (const staged of selected) {
        const name = staged.identity.serverName;
        const target = servers[name];
        if (!isRecord(target) || !isRecord(target.http_headers)) {
          throw new Error("Invalid MCP OAuth server configuration");
        }
        const previous =
          resumeThreadId && resumeThreadId === scope.threadId
            ? [...scope.client.routes.values()].find(
                (route) =>
                  route.threadId === resumeThreadId &&
                  route.sessionId === staged.sessionId &&
                  route.identity.serverName === name &&
                  route.fingerprint === staged.fingerprint &&
                  !route.grant.retirementSignal.aborted,
              )
            : undefined;
        const binding = previous ?? staged;
        binding.preparing.add(scope);
        scope.bindings.add(binding);
        scope.selected.add(binding);
        servers[name] = {
          ...target,
          url: environmentId ? binding.config.url : binding.url,
          http_headers: { ...target.http_headers, Authorization: "Bearer " + binding.token },
          ...(environmentId ? { environment_id: environmentId } : {}),
        };
      }
      config.mcp_servers = servers;
    },
    identity(config: unknown) {
      if (!isRecord(config) || !isRecord(config.mcp_servers)) {
        return config;
      }
      const selected = selectProjectionBindings(scope, config);
      if (!selected.size) {
        return config;
      }
      const servers = { ...config.mcp_servers };
      for (const binding of selected) {
        const server = servers[binding.identity.serverName];
        if (isRecord(server)) {
          servers[binding.identity.serverName] = {
            ...server,
            url: "openclaw-mcp-oauth:" + binding.fingerprint,
            http_headers: { Authorization: "managed-grant" },
            environment_id: "openclaw-mcp-oauth",
          };
        }
      }
      return { ...config, mcp_servers: servers };
    },
    preserveForResume(threadId: string) {
      scope.resuming = scope.threadId === threadId;
    },
    commit(threadId: string) {
      if (scope.closed) {
        throw new Error("MCP OAuth preparation has ended");
      }
      const selected = scope.selected ?? scope.bindings;
      for (const binding of selected) {
        if (binding.threadId && binding.threadId !== threadId) {
          throw new Error("MCP OAuth route belongs to another native thread");
        }
        binding.grant.assertCurrent();
      }
      for (const binding of scope.client.routes.values()) {
        if (binding.threadId === threadId && !selected.has(binding)) {
          binding.dispose();
        }
      }
      for (const binding of selected) {
        binding.threadId = threadId;
      }
      finish();
    },
    threadClosed(threadId: string) {
      for (const binding of scope.client.routes.values()) {
        if (binding.threadId !== threadId) {
          continue;
        }
        delete binding.threadId;
        if (![...binding.preparing].some((preparing) => preparing.resuming)) {
          binding.dispose();
        }
      }
    },
    dispose() {
      if (scope.closed) {
        return;
      }
      for (const binding of scope.created) {
        binding.dispose();
      }
      finish();
    },
  };
}

function allowsStartupRedirects(resource: string, headers: Headers) {
  if (
    headers.has("x-openai-agent-assertion") ||
    headers.get("mcp-protocol-version") === "2026-07-28"
  ) {
    return false;
  }
  const { protocol, hostname } = new URL(resource);
  return (
    protocol === "https:" ||
    hostname === "localhost" ||
    isIP(hostname.replace(/^\[|\]$/gu, "")) !== 0
  );
}

async function forward(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  binding: Binding,
  client: AbortSignal,
) {
  const { identity, config, grant } = binding;
  const closed = new AbortController();
  res.once("close", () => closed.abort());
  const signals = [closed.signal, client, grant.retirementSignal];
  let body: string | undefined;
  let initializing = false;
  if (req.method === "POST") {
    if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      res.writeHead(415).end();
      return;
    }
    body = await readRequestBodyWithLimit(req, {
      maxBytes: STDIO_DEFAULT_MAX_BUFFER_SIZE,
      destroyOnLimit: false,
      timeoutMs: Math.max(config.connectionTimeoutMs, config.requestTimeoutMs),
    });
    const parsed = JSONRPCMessageSchema.safeParse(JSON.parse(body));
    if (!parsed.success) {
      res.writeHead(400).end();
      return;
    }
    const method = "method" in parsed.data ? parsed.data.method : undefined;
    initializing = method === "initialize";
    if (method === "tools/call") {
      signals.push(AbortSignal.timeout(config.requestTimeoutMs));
    }
  } else if (req.method !== "GET" && req.method !== "DELETE") {
    res.writeHead(405).end();
    return;
  }
  const signal = AbortSignal.any(signals);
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
    if (headers.has(header)) {
      continue;
    }
    const resolved = decodeHeaderEnvPlaceholder(value)
      ? req.headers[header === "origin" || header === "host" ? "x-openclaw-mcp-" + header : header]
      : value;
    if (typeof resolved === "string") {
      headers.set(name, resolved);
    }
  }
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
    maxRedirects:
      initializing &&
      req.headers["x-openai-agent-assertion"] === undefined &&
      allowsStartupRedirects(config.url, headers)
        ? 10
        : 0,
    onFinalUrl: initializing
      ? (url) => {
          binding.upstreamUrl = url;
        }
      : undefined,
    preserveHostHeader: true,
    beforeRequest: grant.assertCurrent,
  });
  const response = await send(initializing ? config.url : (binding.upstreamUrl ?? config.url), {
    method: req.method,
    body,
    headers,
    signal,
    mode: "same-origin",
  });
  for (const name of [
    "content-type",
    "mcp-session-id",
    "mcp-protocol-version",
    "retry-after",
    "www-authenticate",
  ]) {
    const value = response.headers.get(name);
    if (value) {
      res.setHeader(name, value);
    }
  }
  res.writeHead(response.status);
  if (response.body) {
    res.flushHeaders();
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

async function listen(signal: AbortSignal, routes: Map<string, Binding>) {
  signal.throwIfAborted();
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
      } else if (
        route.grant.retirementSignal.aborted ||
        (isRecord(error) && error.code === "MCP_AUTHORIZATION_RETIRED")
      ) {
        res
          .writeHead(401, { "content-type": "text/plain; charset=utf-8" })
          .end("This MCP sign-in has ended. Reconnect the server in MCP settings.");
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
        binding.dispose();
      }
      routes.clear();
    },
    { once: true },
  );
  return { server, routes, origin: "http://127.0.0.1:" + address.port };
}

export async function bindCodexMcpOAuth(
  connection: LocalCodexMcpConnection,
  identity: McpOAuthIdentity,
  config: ResolvedHttpMcpTransportConfig,
  signal?: AbortSignal,
) {
  const client = connection.signal;
  const scope = connection.projection ? projections.get(connection.projection) : undefined;
  if (scope?.closed) {
    throw new Error("MCP OAuth preparation has ended");
  }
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
    const owner = clientFor(client);
    const { routes, origin } = await (owner.started ??= listen(client, owner.routes));
    signal?.throwIfAborted();
    if (scope?.closed) {
      throw new Error("MCP OAuth preparation has ended");
    }
    grant.assertCurrent();
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([config, grant.authorizationId]))
      .digest("hex");
    const previous = [...routes.values()].find(
      (binding) =>
        binding.sessionId === connection.sessionId &&
        binding.identity.serverName === identity.serverName &&
        binding.fingerprint === fingerprint &&
        !binding.grant.retirementSignal.aborted &&
        (scope ? scope.created.has(binding) : binding.threadId === undefined),
    );
    if (previous) {
      if (scope) {
        scope.bindings.add(previous);
        previous.preparing.add(scope);
      }
      return { url: origin + previous.path, token: previous.token };
    }
    const path = "/mcp/" + randomUUID();
    const token = randomBytes(32).toString("base64url");
    registerSecretValueForRedaction(token);
    const binding: Binding = {
      path,
      url: origin + path,
      preparing: new Set(scope ? [scope] : []),
      dispose() {
        routes.delete(path);
        grant.dispose();
      },
      sessionId: connection.sessionId,
      identity,
      config,
      grant,
      token,
      fingerprint,
    };
    routes.set(path, binding);
    if (scope) {
      scope.bindings.add(binding);
      scope.created.add(binding);
    }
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
  const scope = connection.projection ? projections.get(connection.projection) : undefined;
  if (scope) {
    scope.selected = selectProjectionBindings(scope, config);
    return;
  }
  const pending = clients.get(connection.signal)?.started;
  if (!pending) {
    return;
  }
  const { routes, origin } = await pending;
  const servers = isRecord(config) && isRecord(config.mcp_servers) ? config.mcp_servers : {};
  for (const [path, binding] of routes) {
    if (binding.sessionId !== connection.sessionId || binding.threadId !== undefined) {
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
    binding.dispose();
  }
}
