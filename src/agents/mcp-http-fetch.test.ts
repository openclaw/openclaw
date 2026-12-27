import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Socket } from "node:net";
import { text as readBody } from "node:stream/consumers";
import { parseErrorResponse } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from "../../test/helpers/tls-fixture.js";
import { runWithDiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import { registerDiagnosticTracePropagationBridge } from "../infra/diagnostic-trace-propagation.js";
import {
  buildMcpHttpFetch,
  buildMcpOAuthAuthorizationFetch,
  buildMcpOAuthHttpFetch,
} from "./mcp-http-fetch.js";
import { withMcpOAuthBearer } from "./mcp-oauth-fetch.js";
import { operatorMcpOAuthIdentity } from "./mcp-oauth-identity.js";
import { findMcpOAuthTransportError } from "./mcp-oauth-transport-error.js";
import { resolvedOAuthConfig } from "./mcp-oauth.test-support.js";
import * as pool from "./provider-transport-dispatcher-pool.js";

const testGlobal = globalThis as Record<string, unknown>;
const TEST_UNDICI_RUNTIME_DEPS_KEY = "__OPENCLAW_TEST_UNDICI_RUNTIME_DEPS__";
const { lookupMock, oauthResolveMock } = vi.hoisted(() => ({
  lookupMock: vi.fn(),
  oauthResolveMock: vi.fn(),
}));

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("node:dns/promises") & { default: typeof import("node:dns/promises") }
  >();
  const overrides = {
    lookup: lookupMock,
  };
  return { ...actual, ...overrides, default: { ...actual.default, ...overrides } };
});

vi.mock("./mcp-oauth.js", () => ({
  recordMcpOAuthAuthorizationRequired: vi.fn(),
  resolveMcpOAuthAccessToken: oauthResolveMock,
}));

class TestAgent {
  constructor(readonly options: { connect?: Record<string, unknown> }) {}

  dispatch = vi.fn();
}

const TestEnvHttpProxyAgent = vi.fn();

const TestProxyAgent = vi.fn();

function useFetch(fetch: (url: string | URL | Request, init?: RequestInit) => Promise<Response>) {
  testGlobal[TEST_UNDICI_RUNTIME_DEPS_KEY] = {
    Agent: TestAgent,
    EnvHttpProxyAgent: TestEnvHttpProxyAgent,
    ProxyAgent: TestProxyAgent,
    fetch,
  };
}

function connectOptions(init: RequestInit | undefined) {
  assert(init && "dispatcher" in init && init.dispatcher instanceof TestAgent);
  return init.dispatcher.options.connect;
}

async function hangingServer(stage: "headers" | "body"): Promise<string> {
  const server = createServer((_request, response) => {
    if (stage === "body") {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"access_token":');
    }
  });
  const url = await listenLoopback(server);
  onTestFinished(() => closeHttpServer(server));
  return url;
}

function expectBoundedTimeout(error: unknown, undiciCode: string): void {
  if (error instanceof Error && error.name === "TimeoutError") {
    return;
  }
  expect(error).toMatchObject({
    name: "TypeError",
    cause: expect.objectContaining({ code: undiciCode }),
  });
}

const captureRejection = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

describe("MCP HTTP fetch helpers", () => {
  const fetchCalls: Array<RequestInit | undefined> = [];

  beforeEach(() => {
    fetchCalls.length = 0;
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]) {
      vi.stubEnv(key, "");
      vi.stubEnv(key.toLowerCase(), "");
    }
    lookupMock.mockReset().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    oauthResolveMock.mockReset();
    useFetch(async (_url, init) => {
      fetchCalls.push(init);
      return new Response("ok");
    });
  });

  afterEach(async () => {
    await pool.closeProviderTransportDispatcherPool();
    vi.unstubAllEnvs();
    delete testGlobal[TEST_UNDICI_RUNTIME_DEPS_KEY];
  });

  it("reuses HTTP connections across MCP clients without sharing credentials or authority", async () => {
    delete testGlobal[TEST_UNDICI_RUNTIME_DEPS_KEY];
    const sockets = new Set<Socket>();
    const closed: Promise<unknown>[] = [];
    let requests = 0;
    const server = createServer((request, response) => {
      requests += 1;
      if (!sockets.has(request.socket)) {
        sockets.add(request.socket);
        closed.push(once(request.socket, "close"));
      }
      request.resume();
      response.end(request.headers.authorization);
    });
    const resourceUrl = await listenLoopback(server);
    onTestFinished(async () => {
      await pool.closeProviderTransportDispatcherPool();
      await closeHttpServer(server);
    });
    let admitted = true;
    const createClient = () =>
      buildMcpHttpFetch({
        resourceUrl,
        beforeRequest() {
          if (!admitted) {
            throw new Error("MCP authority retired");
          }
        },
      });
    for (let index = 0; index < 6; index += 1) {
      const credential = `Bearer synthetic-client-${index % 2}`;
      const response = await createClient()(resourceUrl, {
        method: "POST",
        headers: { authorization: credential },
        body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
      });
      expect(await response.text()).toBe(credential);
    }
    admitted = false;
    await expect(createClient()(resourceUrl)).rejects.toThrow("MCP authority retired");
    expect(requests).toBe(6);
    expect(sockets.size).toBeLessThan(requests);
    await pool.closeProviderTransportDispatcherPool();
    await Promise.all(closed);
  });

  it("scopes TLS overrides to the MCP resource origin", async () => {
    const fetch = buildMcpHttpFetch({
      sslVerify: false,
      resourceUrl: "https://mcp.example.com/mcp",
    });

    await fetch("https://mcp.example.com/token");
    await fetch("https://auth.example.com/token");

    expect(connectOptions(fetchCalls[0])?.rejectUnauthorized).toBe(false);
    expect(connectOptions(fetchCalls[1])?.["rejectUnauthorized"]).toBeUndefined();
  });

  it("sends a confidential client's credentials and issuer requests only over verified TLS", async () => {
    delete testGlobal[TEST_UNDICI_RUNTIME_DEPS_KEY];
    const received: string[] = [];
    const server = createHttpsServer(
      { key: TEST_TLS_KEY_PEM, cert: TEST_TLS_CERT_PEM },
      (request, response) => {
        void readBody(request).then((body) => {
          received.push(`${request.method} ${request.url} ${body}`);
          response.end("ok");
        });
      },
    );
    const resource = await listenLoopback(server, "https");
    onTestFinished(() => closeHttpServer(server));
    const config = {
      ...resolvedOAuthConfig(operatorMcpOAuthIdentity("docs", `${resource}/mcp`)),
      sslVerify: false,
    };
    const send = async (oauth: object | undefined, url: string, body?: string) => {
      received.length = 0;
      const response = await buildMcpOAuthAuthorizationFetch({ ...config, oauth })(
        url,
        body === undefined ? {} : { method: "POST", body },
      );
      expect(await response.text()).toBe("ok");
      return received;
    };
    const refused = async (oauth: object, url: string, body?: string) => {
      await expect(send(oauth, url, body)).rejects.toThrow(
        /TLS certificate.*(?:CERT_HAS_EXPIRED|SELF_SIGNED_CERT).*NODE_EXTRA_CA_CERTS/s,
      );
      expect(received).toEqual([]);
    };
    const clientSecret = { source: "env", provider: "default", id: "UNRESOLVED_SECRET" };
    const metadata = `${resource}/.well-known/oauth-protected-resource/mcp`;
    const token = `${resource}/token`;
    const grant = "refresh_token=synthetic";

    const sameOrigin = { clientId: "docs-app", issuer: resource, clientSecret };
    await refused(sameOrigin, metadata);
    await refused(sameOrigin, token, grant);

    const elsewhere = { ...sameOrigin, issuer: "https://auth.example.com" };
    await expect(send(elsewhere, metadata)).resolves.toEqual([
      "GET /.well-known/oauth-protected-resource/mcp ",
    ]);
    await refused(elsewhere, token, grant);

    for (const oauth of [{ clientId: "docs-app", issuer: resource }, undefined]) {
      await expect(send(oauth, token, grant)).resolves.toEqual([`POST /token ${grant}`]);
    }
  });

  it("verifies issuer metadata redirected to the MCP server and keeps its client certificate", async () => {
    const resource = "https://mcp.example.com";
    const issuer = "https://auth.example.com";
    const secureFetch = buildMcpOAuthAuthorizationFetch({
      ...resolvedOAuthConfig(operatorMcpOAuthIdentity("docs", `${resource}/mcp`)),
      sslVerify: false,
      clientCert: import.meta.filename,
      clientKey: import.meta.filename,
      oauth: { clientId: "docs-app", issuer, clientSecret: "synthetic" },
    });
    let location: string | undefined = `${resource}/metadata`;
    useFetch(async (_url, init) => {
      fetchCalls.push(init);
      const redirect = location;
      location = undefined;
      return redirect
        ? new Response(null, { status: 302, headers: { location: redirect } })
        : new Response("ok");
    });

    await secureFetch(`${issuer}/.well-known/oauth-authorization-server`);
    await secureFetch(`${resource}/token`, { method: "POST" });
    await secureFetch(`${resource}/.well-known/oauth-protected-resource/mcp`);

    const identity = { cert: expect.any(String), key: expect.any(String) };
    const [, redirected, token, resourceMetadata] = fetchCalls.map((init) => connectOptions(init));
    expect(redirected).toMatchObject(identity);
    expect(redirected?.rejectUnauthorized).toBeUndefined();
    expect(token).toMatchObject(identity);
    expect(token?.rejectUnauthorized).toBeUndefined();
    expect(resourceMetadata).toMatchObject({ ...identity, rejectUnauthorized: false });
  });

  it("preserves POST bodies and bearer headers through the production OAuth fetch stack", async () => {
    oauthResolveMock.mockResolvedValueOnce("first-token").mockResolvedValueOnce("second-token");
    const requests: Request[] = [];
    const bodies: string[] = [];
    const body = '{"jsonrpc":"2.0","method":"tools/list"}';
    useFetch(async (url, init) => {
      const request = new Request(url, init);
      bodies.push(await request.text());
      requests.push(request);
      return new Response(requests.length === 1 ? "unauthorized" : "ok", {
        status: requests.length === 1 ? 401 : 200,
      });
    });
    const resourceUrl = "https://mcp.example.com/mcp";
    const expectedKeepalive = process.versions.bun ? undefined : true;
    const fetch = withMcpOAuthBearer({
      fetchFn: buildMcpHttpFetch({ resourceUrl }),
      authFetchFn: buildMcpOAuthHttpFetch({ resourceUrl }),
      identity: operatorMcpOAuthIdentity("docs", resourceUrl),
    });

    const options = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      cache: "no-store",
      credentials: "include",
      keepalive: true,
      mode: "cors",
    } satisfies RequestInit;
    const response = await fetch(resourceUrl, options);

    expect(await response.text()).toBe("ok");
    expect(bodies).toEqual([body, body]);
    expect(requests.map((request) => request.headers.get("authorization"))).toEqual([
      "Bearer first-token",
      "Bearer second-token",
    ]);
    for (const request of requests) {
      expect(request).toMatchObject({
        method: "POST",
        cache: "no-store",
        credentials: "include",
        mode: "cors",
      });
      expect(request.keepalive).toBe(expectedKeepalive);
    }
  });

  it("keeps a pre-registered client's metadata requests off plain HTTP redirects", async () => {
    const metadata = "https://auth.example.com/.well-known/oauth-authorization-server";
    const requested: string[] = [];
    let location = "";
    useFetch(async (url) => {
      requested.push(url instanceof Request ? url.url : url.toString());
      return requested.length === 1
        ? new Response(null, { status: 302, headers: { location } })
        : Response.json({ issuer: "https://auth.example.com" });
    });
    const read = async (
      target: string,
      clientId?: string,
      resourceUrl?: string,
      start = metadata,
    ) => {
      requested.length = 0;
      location = target;
      const config = resolvedOAuthConfig(
        operatorMcpOAuthIdentity("docs", resourceUrl ?? "https://mcp.example.com/mcp"),
      );
      const response = await buildMcpOAuthAuthorizationFetch({
        ...config,
        oauth: { clientId, issuer: "https://auth.example.com" },
      })(start, { redirect: "manual" });
      return response.status;
    };
    const plain = "http://auth.example.com/metadata";
    const loopback = "http://127.0.0.1:8080/metadata";
    const secure = "https://login.example.com/metadata";

    await expect(read(plain, "docs-app")).rejects.toThrow(
      "Pre-registered OAuth discovery URLs must use https or http loopback",
    );
    expect(requested).toEqual([metadata]);
    await expect(read(loopback, "docs-app", "http://127.0.0.1:8080/mcp")).resolves.toBe(200);
    expect(requested).toEqual([metadata, loopback]);
    await expect(read(secure, "docs-app")).resolves.toBe(200);
    expect(requested).toEqual([metadata, secure]);
    await expect(read(plain)).resolves.toBe(200);
    expect(requested).toEqual([metadata, plain]);

    // The MCP SDK stops at a TypeError; it answers any other error with the server root as issuer.
    await expect(read(plain, "docs-app")).rejects.toBeInstanceOf(TypeError);
    await expect(
      read(plain, "docs-app", "https://auth.example.com/mcp"),
    ).rejects.not.toBeInstanceOf(TypeError);

    const plainServer = "http://mcp.example.com/mcp";
    const resourceMetadata = "http://mcp.example.com/.well-known/oauth-protected-resource/mcp";
    await expect(read(secure, "docs-app", plainServer, resourceMetadata)).resolves.toBe(200);
    expect(requested).toEqual([resourceMetadata, secure]);
  });

  it("checks every pre-registered discovery redirect before dispatching the next hop", async () => {
    const requested: string[] = [];
    useFetch(async (url) => {
      requested.push(url instanceof Request ? url.url : url.toString());
      if (requested.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://login.example.com/metadata" },
        });
      }
      if (requested.length === 2) {
        return new Response(null, {
          status: 302,
          headers: { location: "http://auth.example.com/metadata" },
        });
      }
      throw new Error("plain HTTP redirect target was dispatched");
    });
    const resourceUrl = "http://mcp.example.com/mcp";
    const error: unknown = await buildMcpOAuthAuthorizationFetch({
      ...resolvedOAuthConfig(operatorMcpOAuthIdentity("docs", resourceUrl)),
      oauth: { clientId: "docs-app", issuer: "https://auth.example.com" },
    })("http://mcp.example.com/.well-known/oauth-protected-resource/mcp").catch(
      (cause: unknown) => cause,
    );

    expect(findMcpOAuthTransportError(error)).toMatchObject({
      reason: "insecure-redirect",
      requestSent: true,
    });
    expect(requested).toEqual([
      "http://mcp.example.com/.well-known/oauth-protected-resource/mcp",
      "https://login.example.com/metadata",
    ]);
  });

  it("blames the certificate only for a certificate error code", async () => {
    const failure = new TypeError("fetch failed: self-signed certificate", {
      cause: Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" }),
    });
    useFetch(async () => {
      throw failure;
    });
    const resourceUrl = "https://mcp.example.com/mcp";
    const oauth = { clientId: "docs-app", issuer: "https://auth.example.com" };
    await expect(buildMcpOAuthHttpFetch({ resourceUrl, oauth })(resourceUrl)).rejects.toBe(failure);
  });

  it.each([
    { redirected: false, requestSent: false },
    { redirected: true, requestSent: true },
  ])(
    "records whether the token request was sent: $requestSent",
    async ({ redirected, requestSent }) => {
      let redirect = redirected;
      useFetch(async () => {
        if (redirect) {
          redirect = false;
          return new Response(null, { status: 303, headers: { location: "/token/next" } });
        }
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("expired"), { code: "CERT_HAS_EXPIRED" }),
        });
      });
      const token = "https://auth.example.com/token";
      const oauth = { clientId: "docs-app", issuer: "https://auth.example.com" };
      const error: unknown = await buildMcpOAuthHttpFetch({
        resourceUrl: "https://mcp.example.com/mcp",
        oauth,
      })(token, { method: "POST", body: "refresh_token=synthetic" }).catch(
        (cause: unknown) => cause,
      );
      expect(findMcpOAuthTransportError(error)).toMatchObject({
        reason: "tls-certificate",
        requestSent,
      });
    },
  );

  it("never materializes a body-less foreign response with a lying safe length", async () => {
    const text = vi.fn(async () => "x".repeat(1024 * 1024 + 1));
    useFetch(
      async () =>
        ({
          status: 400,
          statusText: "Bad Request",
          body: null,
          ok: false,
          text,
          headers: new Headers({ "content-type": "application/json", "content-length": "64" }),
        }) as unknown as Response,
    );
    const fetch = buildMcpHttpFetch({ resourceUrl: "https://mcp.example.com/mcp" });
    const response = await fetch("https://auth.example.com/oauth/register", { method: "POST" });

    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(400);
    expect(response.body).toBeNull();
    expect(text).not.toHaveBeenCalled();
    const error = await parseErrorResponse(response);
    expect(error.message).toContain("HTTP 400");
  });

  it.each(["headers", "body"] as const)(
    "aborts a hung OAuth request while awaiting %s",
    async (stage) => {
      delete testGlobal[TEST_UNDICI_RUNTIME_DEPS_KEY];
      const baseUrl = await hangingServer(stage);
      const fetch = buildMcpHttpFetch({ resourceUrl: `${baseUrl}/mcp`, timeoutMs: 500 });
      const pending = fetch(`${baseUrl}/token`, { method: "POST" });
      const error = await captureRejection(stage === "headers" ? pending : (await pending).json());
      expectBoundedTimeout(
        error,
        stage === "headers" ? "UND_ERR_HEADERS_TIMEOUT" : "UND_ERR_BODY_TIMEOUT",
      );
    },
  );

  describe("automatic traceparent", () => {
    const resourceUrl = "https://mcp.example.test/mcp";
    const trace = { traceId: "a".repeat(32), spanId: "b".repeat(16), traceFlags: "01" };
    const parent = "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01";
    const config = { resourceUrl, propagateTraceparent: true };
    const observed = () => fetchCalls.map((init) => new Headers(init?.headers).get("traceparent"));
    function enableExport() {
      onTestFinished(
        registerDiagnosticTracePropagationBridge({
          prepareEvent() {},
          resolveTraceContext: (active) => ({ ...active, exportEligible: true }),
        }),
      );
    }

    it("requires both server consent and an active exporter, never on the authorization fetch", async () => {
      const resource = buildMcpHttpFetch(config);
      const post = { method: "POST" };
      await runWithDiagnosticTraceContext(trace, async () => {
        await resource(resourceUrl, post);
        enableExport();
        await buildMcpHttpFetch({ resourceUrl })(resourceUrl, post);
        await buildMcpOAuthHttpFetch(config)("https://mcp.example.test/token", post);
        await resource("https://mcp.example.test:8443/mcp", post);
        await resource(resourceUrl, { method: "GET" });
        await resource(resourceUrl, { method: "DELETE" });
        await resource(resourceUrl, post);
      });
      expect(observed()).toEqual([null, null, null, null, null, null, parent]);
    });

    it("applies config, a per-hop provider, then the automatic fallback in that order", async () => {
      enableExport();
      const configured = "00-00112233445566778899aabbccddeeff-ffeeddccbbaa9988-00";
      const provider = "00-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee-ffffffffffffffff-01";
      const guard = pool.fetchWithProviderHttpGuard;
      const spy = vi.spyOn(pool, "fetchWithProviderHttpGuard").mockImplementation((opts) => {
        const dispatch = opts.fetchImpl;
        assert(dispatch);
        return guard({
          ...opts,
          fetchImpl(input, init) {
            const headers = new Headers(init?.headers);
            if (!headers.has("traceparent")) {
              headers.set("traceparent", provider);
            }
            return dispatch(input, { ...init, headers });
          },
        });
      });
      onTestFinished(() => {
        spy.mockRestore();
      });
      await runWithDiagnosticTraceContext(trace, async () => {
        const fetch = buildMcpHttpFetch(config);
        await fetch(resourceUrl, { method: "POST", headers: { TraceParent: configured } });
        await fetch(resourceUrl, { method: "POST" });
        spy.mockRestore();
        await buildMcpHttpFetch(config)(resourceUrl, { method: "POST" });
      });
      expect(observed()).toEqual([configured, provider, parent]);
    });

    it.each([
      [301, "/next", "GET", null],
      [302, "/next", "GET", null],
      [303, "/next", "GET", null],
      [307, "/next", "POST", parent],
      [308, "/next", "POST", parent],
      [307, "https://other.example.test/mcp", "POST", null],
      [308, "https://other.example.test/mcp", "POST", null],
    ] as const)(
      "rechecks the method and origin on %i to %s",
      async (status, location, method, expected) => {
        enableExport();
        useFetch(async (_url, init) => {
          fetchCalls.push(init);
          return fetchCalls.length === 1
            ? new Response(null, { status, headers: { location } })
            : new Response(null);
        });
        await runWithDiagnosticTraceContext(trace, () =>
          buildMcpHttpFetch(config)(resourceUrl, { method: "POST", body: "{}" }),
        );
        expect(fetchCalls.map((init) => init?.method)).toEqual(["POST", method]);
        expect(observed()).toEqual([parent, expected]);
      },
    );
  });

  it("composes caller cancellation with the configured timeout", async () => {
    const controller = new AbortController();
    useFetch(async (_url, init) => {
      const signal = init?.signal;
      controller.abort();
      expect(signal?.aborted).toBe(true);
      return new Response(null, { status: 204 });
    });
    const fetch = buildMcpHttpFetch({
      resourceUrl: "https://mcp.example.com/mcp",
      timeoutMs: 60_000,
    });

    await fetch("https://mcp.example.com/token", { signal: controller.signal });
  });
});
