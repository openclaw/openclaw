import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { pipeline } from "node:stream/promises";
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/client";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { isRequestBodyLimitError, readRequestBodyWithLimit } from "../infra/http-body.js";
import { isLocalhostOrIpLiteral } from "../infra/net/ssrf.js";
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
import { readMcpOAuthRefusal } from "./mcp-oauth-fetch.js";
import type { McpOAuthIdentity } from "./mcp-oauth-identity.js";
import {
  assertMcpOAuthScopeChallengeAllowed,
  McpOAuthScopeLimitError,
  resolveMcpOAuthScopeLimit,
} from "./mcp-oauth-scope-limit.js";
import { logMcpOAuthScopeRefusal } from "./mcp-oauth-sign-in-failure.js";
import { resolveMcpOAuthAccessToken } from "./mcp-oauth.js";
import type { ResolvedHttpMcpTransportConfig } from "./mcp-transport-config.js";

const MAX_REDIRECTS = 10;

type Binding = {
  redirects: Map<string, { url: string; hops: number }>;
  expiredSession?: string;
  calls: Map<string, { controller: AbortController; dispatched: boolean }>;
  streams: Set<{ session: string; controller: AbortController }>;
  path: string;
  url: string;
  threadId?: string;
  preparing: Set<Projection>;
  dispose: () => void;
  bindingKey: string;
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

function threadCloser(client: Client) {
  return function threadClosed(threadId: string, replacedBindingKey?: string) {
    for (const binding of client.routes.values()) {
      if (binding.threadId !== threadId) {
        continue;
      }
      if (replacedBindingKey !== undefined) {
        if (binding.bindingKey === replacedBindingKey) {
          binding.dispose();
        }
        continue;
      }
      delete binding.threadId;
      if (![...binding.preparing].some((preparing) => preparing.resuming)) {
        binding.dispose();
      }
    }
  };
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

export function createCodexMcpOAuthProjection(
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
    bindingKey: params.bindingKey,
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
                (new URL(candidate.config.url).href === url ||
                  [...candidate.redirects.values()].some((redirect) => redirect.url === url)) &&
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
                  route.bindingKey === staged.bindingKey &&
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
    threadClosed: threadCloser(scope.client),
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

function authorizationFetch(config: ResolvedHttpMcpTransportConfig) {
  return buildMcpOAuthAuthorizationFetch({
    ...config,
    headers:
      config.headers &&
      Object.fromEntries(
        Object.entries(config.headers).filter(([, value]) => !decodeHeaderEnvPlaceholder(value)),
      ),
  });
}

const redirectableMethods = new Set([
  "initialize",
  "notifications/initialized",
  "tools/list",
  "resources/read",
  "resources/list",
  "resources/templates/list",
  "prompts/get",
  "prompts/list",
]);

function allowsMcpRedirects(resource: string, headers: Headers) {
  if (
    headers.has("x-openai-agent-assertion") ||
    headers.get("mcp-protocol-version") === "2026-07-28"
  ) {
    return false;
  }
  const url = new URL(resource);
  return url.protocol === "https:" || isLocalhostOrIpLiteral(url);
}

function redirectKey(
  url: string,
  method: string | undefined,
  body: string | undefined,
  req: http.IncomingMessage,
) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        url,
        method,
        body,
        req.headers["mcp-session-id"],
        req.headers["x-openclaw-mcp-connection"],
      ]),
    )
    .digest("hex");
}

function readScopeLimitRefusal(
  { identity, config }: Binding,
  response: Response,
  granted: string | undefined,
): McpOAuthScopeLimitError | undefined {
  const limit = resolveMcpOAuthScopeLimit(config.oauth);
  if (!limit) {
    return undefined;
  }
  const { challenge, insufficientScope } = readMcpOAuthRefusal(response, true);
  if (!insufficientScope) {
    return undefined;
  }
  try {
    assertMcpOAuthScopeChallengeAllowed({ identity, limit, requested: challenge.scope, granted });
    return undefined;
  } catch (error) {
    if (!(error instanceof McpOAuthScopeLimitError)) {
      throw error;
    }
    logMcpOAuthScopeRefusal(error);
    return error;
  }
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
  let signal = AbortSignal.any([closed.signal, client, grant.retirementSignal]);
  let admission = signal;
  let body: string | undefined;
  let initializing = false;
  let allowRedirect = req.method === "GET" || req.method === "DELETE";
  const session = req.headers["mcp-session-id"];
  let toolSession: string | undefined;
  let call: { controller: AbortController; dispatched: boolean } | undefined;
  let callKey: string | undefined;
  let stream: { session: string; controller: AbortController } | undefined;
  using _ = {
    [Symbol.dispose]() {
      if (callKey) {
        binding.calls.delete(callKey);
      }
      if (stream) {
        binding.streams.delete(stream);
      }
    },
  };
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
    allowRedirect = method !== undefined && redirectableMethods.has(method);
    if (method === "tools/call" && "id" in parsed.data) {
      toolSession = typeof session === "string" ? session : undefined;
      if (toolSession && binding.expiredSession === toolSession) {
        res.writeHead(404).end();
        return;
      }
      const key = JSON.stringify([session, parsed.data.id]);
      if (binding.calls.has(key)) {
        res.writeHead(409).end();
        return;
      }
      call = { controller: new AbortController(), dispatched: false };
      callKey = key;
      binding.calls.set(key, call);
      signal = AbortSignal.any([signal, call.controller.signal]);
      admission = AbortSignal.any([signal, AbortSignal.timeout(config.requestTimeoutMs)]);
    } else if (
      method === "notifications/cancelled" &&
      "params" in parsed.data &&
      isRecord(parsed.data.params)
    ) {
      const cancelled = binding.calls.get(JSON.stringify([session, parsed.data.params.requestId]));
      if (cancelled) {
        cancelled.controller.abort();
        if (!cancelled.dispatched) {
          res.writeHead(202).end();
          return;
        }
      }
    }
  } else if (req.method === "GET") {
    if (typeof session === "string" && session) {
      stream = { session, controller: new AbortController() };
      binding.streams.add(stream);
      signal = AbortSignal.any([signal, stream.controller.signal]);
      admission = signal;
    }
  } else if (req.method === "DELETE") {
    for (const active of binding.streams) {
      if (active.session === session) {
        active.controller.abort();
      }
    }
  } else {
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
  const canRedirect =
    allowRedirect &&
    req.headers["x-openai-agent-assertion"] === undefined &&
    allowsMcpRedirects(config.url, headers);
  const target =
    typeof req.headers["x-openclaw-mcp-url"] === "string"
      ? new URL(req.headers["x-openclaw-mcp-url"]).href
      : new URL(config.url).href;
  const key = redirectKey(target, req.method, body, req);
  const continuation = binding.redirects.get(key);
  if (target !== new URL(config.url).href && (!continuation || !canRedirect)) {
    res.writeHead(403).end();
    return;
  }
  binding.redirects.delete(key);
  const manualRedirect = req.headers["x-openclaw-mcp-redirect"] === "stop";
  let grantedScope: string | undefined;
  const token = await resolveMcpOAuthAccessToken({
    identity,
    config: config.oauth,
    expectedAuthorizationId: grant.authorizationId,
    fetchFn: authorizationFetch(config),
    onGrantedScope: (scope) => {
      grantedScope = scope;
    },
    signal: admission,
  });
  admission.throwIfAborted();
  headers.set("authorization", "Bearer " + token);
  const send = buildMcpOAuthHttpFetch({
    resourceUrl: config.url,
    sslVerify: config.sslVerify,
    clientCert: config.clientCert,
    clientKey: config.clientKey,
    requestTimeoutMs: config.requestTimeoutMs,
    maxRedirects: canRedirect ? MAX_REDIRECTS : 0,
    returnRedirectResponse: manualRedirect,
    preserveHostHeader: true,
    beforeRequest: () => {
      admission.throwIfAborted();
      grant.assertCurrent();
      if (call) {
        call.dispatched = true;
      }
    },
  });
  const response = await send(target, {
    method: req.method,
    body,
    headers,
    signal,
    mode: "same-origin",
  });
  if (manualRedirect && [301, 302, 303, 307, 308].includes(response.status)) {
    if (!allowRedirect) {
      await response.body?.cancel();
      res.writeHead(502).end();
      return;
    }
    const location = response.headers.get("location");
    const hops = (continuation?.hops ?? 0) + 1;
    if (canRedirect && location && hops <= MAX_REDIRECTS) {
      let next: URL | undefined;
      try {
        next = new URL(location, target);
      } catch {}
      if (
        next &&
        next.origin === new URL(config.url).origin &&
        !next.username &&
        !next.password &&
        !next.hash &&
        !location.includes("#")
      ) {
        const dropBody =
          response.status === 303 ||
          ([301, 302].includes(response.status) && req.method === "POST");
        const nextKey = redirectKey(
          next.href,
          dropBody ? "GET" : req.method,
          dropBody ? undefined : body,
          req,
        );
        binding.redirects.delete(nextKey);
        if (binding.redirects.size >= MAX_REDIRECTS) {
          const oldest = binding.redirects.keys().next().value;
          if (oldest !== undefined) {
            binding.redirects.delete(oldest);
          }
        }
        binding.redirects.set(nextKey, { url: next.href, hops });
      }
    }
  }
  if (
    initializing &&
    response.ok &&
    response.headers.get("mcp-session-id") === binding.expiredSession
  ) {
    delete binding.expiredSession;
  }
  if (toolSession && response.status === 404) {
    binding.expiredSession = toolSession;
    await response.body?.cancel();
    res
      .writeHead(502, { "content-type": "text/plain; charset=utf-8" })
      .end(
        "The MCP server returned 404. Check the tool outcome before reconnecting. The call was not retried.",
      );
    return;
  }
  const scopeRefusal = readScopeLimitRefusal(binding, response, grantedScope);
  if (scopeRefusal) {
    void response.body?.cancel().catch(() => undefined);
    res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }).end(scopeRefusal.message);
    return;
  }
  for (const name of [
    "content-type",
    "mcp-session-id",
    "mcp-protocol-version",
    "retry-after",
    "www-authenticate",
    ...(manualRedirect ? ["location"] : []),
  ]) {
    const value = response.headers.get(name);
    if (value) {
      res.setHeader(name, value);
    }
  }
  res.writeHead(response.status);
  if (response.body) {
    if (
      response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ===
      "text/event-stream"
    ) {
      res.flushHeaders();
    }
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
    config: config.oauth,
    preparationSignal: signal ? AbortSignal.any([signal, client]) : client,
    explainScopeLimit: true,
    assertCurrent: () => client.throwIfAborted(),
  });
  let retained = false;
  try {
    const originalToken = await resolveMcpOAuthAccessToken({
      identity,
      config: config.oauth,
      expectedAuthorizationId: grant.authorizationId,
      fetchFn: authorizationFetch(config),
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
      .update(stableStringify([config, grant.authorizationId]))
      .digest("hex");
    const previous = [...routes.values()].find(
      (binding) =>
        binding.bindingKey === connection.bindingKey &&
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
      return {
        url: origin + previous.path,
        token: previous.token,
        originalToken,
        authorizationId: grant.authorizationId,
      };
    }
    const path = "/mcp/" + randomUUID();
    const token = randomBytes(32).toString("base64url");
    registerSecretValueForRedaction(token);
    const binding: Binding = {
      path,
      redirects: new Map(),
      calls: new Map(),
      streams: new Set(),
      url: origin + path,
      preparing: new Set(scope ? [scope] : []),
      dispose() {
        routes.delete(path);
        grant.dispose();
      },
      bindingKey: connection.bindingKey,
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
    return { url: origin + path, token, originalToken, authorizationId: grant.authorizationId };
  } finally {
    if (!retained) {
      grant.dispose();
    }
  }
}
