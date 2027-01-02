import { InsufficientScopeError, type FetchLike } from "@modelcontextprotocol/client";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred, nextEventLoopTurn } from "../../test/helpers/promise.js";
import {
  captureGuardedFetchRequestAuthority,
  withGuardedFetchRequestAuthority,
} from "../infra/net/fetch-request-authority.js";
import { runWithSessionMcpRequestSignal } from "./agent-bundle-mcp-request-context.js";
import { createSessionMcpRuntime } from "./agent-bundle-mcp-runtime.js";
import { withMcpAuthProfileBearer } from "./mcp-auth-profile.js";
import { OpenClawStreamableHTTPClientTransport } from "./mcp-http-transport.js";
import { withMcpOAuthBearer } from "./mcp-oauth-fetch.js";
import { operatorMcpOAuthIdentity } from "./mcp-oauth-identity.js";
import * as mcpOAuth from "./mcp-oauth.js";

const { resolveTransport } = vi.hoisted(() => ({ resolveTransport: vi.fn() }));

const authProfileMocks = vi.hoisted(() => {
  type Manager = ReturnType<typeof import("./auth-profiles/oauth-manager.js").createOAuthManager>;
  type Params = Parameters<Manager["resolveOAuthAccess"]>[0];
  type Result = Awaited<ReturnType<Manager["resolveOAuthAccess"]>>;
  return {
    credential: undefined as import("./auth-profiles/types.js").OAuthCredential | undefined,
    resolveOAuthAccess:
      vi.fn<(params: Params, realResolve: (p: Params) => Promise<Result>) => Promise<Result>>(),
  };
});

vi.mock("./auth-profiles/store-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles/store-runtime.js")>()),
  loadAuthProfileStoreForRuntimeAsync: async () => ({
    version: 1,
    profiles: authProfileMocks.credential ? { "openai:default": authProfileMocks.credential } : {},
  }),
}));

vi.mock("./auth-profiles/oauth-manager.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles/oauth-manager.js")>();
  const realManager = actual.createOAuthManager();
  return {
    ...actual,
    createOAuthManager: () => ({
      resolveOAuthAccess: (
        params: Parameters<typeof realManager.resolveOAuthAccess>[0],
      ): ReturnType<typeof realManager.resolveOAuthAccess> =>
        authProfileMocks.resolveOAuthAccess(params, (next) => realManager.resolveOAuthAccess(next)),
    }),
  };
});

vi.mock("./auth-profiles/oauth-provider-operations.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles/oauth-provider-operations.js")>()),
  buildOAuthApiKey: async (credential: { access: string }) => credential.access,
}));

vi.mock("./mcp-transport.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mcp-transport.js")>()),
  resolveMcpTransport: resolveTransport,
}));
vi.mock("./embedded-agent-mcp.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./embedded-agent-mcp.js")>()),
  loadEmbeddedAgentMcpConfig: () => ({
    mcpServers: {
      streamable: { url: "http://mcp.invalid/mcp", transport: "streamable-http" },
    },
    diagnostics: [],
    prepareDataDirsByServer: {},
  }),
}));

afterEach(() => {
  resolveTransport.mockReset();
  vi.restoreAllMocks();
  authProfileMocks.credential = undefined;
  authProfileMocks.resolveOAuthAccess.mockReset();
});

type JsonRpcBody = {
  id?: string | number;
  method?: string;
  params?: {
    protocolVersion?: string;
    arguments?: { attempt?: string };
    uri?: string;
  };
};

function createStreamableFixture(options?: {
  capabilities?: Record<string, unknown>;
  toolListMethodNotFound?: boolean;
  pingMethodNotFound?: boolean;
  toolAnnotations?: Record<string, unknown>;
  requestTimeoutMs?: number;
  requestInit?: RequestInit;
  fetchWrapper?: (baseFetch: FetchLike) => FetchLike;
  toolCallSseResume?: {
    primingId: string;
    resultText: string;
  };
}) {
  const capabilities = options?.capabilities ?? {
    tools: { listChanged: true },
    resources: {},
  };
  const toolListMethodNotFound = options?.toolListMethodNotFound === true;
  const activeSessionIds = new Set<string>();
  const openGetStreams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  let nextSessionNumber = 0;
  let pingArrived = createDeferred<string | undefined>();
  let pingGate = createDeferred();
  let serverDiscoverArrived = createDeferred();
  let serverDiscoverGate = createDeferred();
  let toolCallRequestId: string | number | undefined;
  const toolCallPrimingEnqueued = createDeferred();
  const toolCallDisconnect = createDeferred();
  const encoder = new TextEncoder();

  const jsonResponse = (body: unknown, sessionId?: string) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: {
        "content-type": "application/json",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
    });

  const fixture = {
    offline: false,
    failNextRequest: false,
    rpcErrorNextToolCall: false,
    toolCallServerError: false,
    toolCallInsufficientScope: false,
    toolListServerError: false,
    pingServerError: false,
    pingNetworkError: false,
    pingInsufficientScope: false,
    pingMethodNotFound: options?.pingMethodNotFound === true,
    initializeErrorStatus: undefined as number | undefined,
    initializeErrorBody: "Unauthorized",
    toolListRateLimitRetryAfterSeconds: undefined as number | undefined,
    pingRateLimitRetryAfterSeconds: undefined as number | undefined,
    hangPingSessionId: undefined as string | undefined,
    holdNextPing: false,
    holdNextServerDiscover: false,
    onServerDiscover: undefined as (() => void) | undefined,
    serverDiscoverRequests: 0,
    initializeRequests: 0,
    openGetStreams,
    getRequests: [] as Array<string | undefined>,
    getLastEventIds: [] as Array<string | undefined>,
    blockedGetRequests: [] as Array<{
      sessionId: string | undefined;
      lastEventId: string | undefined;
      error: unknown;
    }>,
    initializeSessionIds: [] as string[],
    toolCalls: [] as Array<{ sessionId: string | undefined; attempt: string | undefined }>,
    postToolCalls: [] as Array<{ sessionId: string | undefined; attempt: string | undefined }>,
    postToolLists: [] as Array<string | undefined>,
    toolLists: [] as Array<string | undefined>,
    postPings: [] as Array<string | undefined>,
    pings: [] as Array<string | undefined>,
    rateLimitedPings: [] as Array<string | undefined>,
    resourceReads: [] as Array<{ sessionId: string | undefined; uri: string | undefined }>,
    restart() {
      activeSessionIds.clear();
      fixture.offline = false;
      // Keep old GET notification streams open without reporting HTTP 404.
    },
    holdPrecheckPing() {
      fixture.holdNextPing = true;
      pingArrived = createDeferred<string | undefined>();
      pingGate = createDeferred();
      return pingArrived.promise;
    },
    releasePrecheckPing() {
      pingGate.resolve();
    },
    holdServerDiscoverNext() {
      fixture.holdNextServerDiscover = true;
      serverDiscoverArrived = createDeferred();
      serverDiscoverGate = createDeferred();
      return serverDiscoverArrived.promise;
    },
    releaseServerDiscover() {
      serverDiscoverGate.resolve();
    },
    toolCallSse: {
      primingEnqueued: toolCallPrimingEnqueued.promise,
      disconnect() {
        toolCallDisconnect.resolve();
      },
    },
    fetch: async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? "GET";
      const sessionId = new Headers(init?.headers).get("mcp-session-id") ?? undefined;
      if (method === "GET") {
        const lastEventId = new Headers(init?.headers).get("last-event-id") ?? undefined;
        try {
          captureGuardedFetchRequestAuthority()?.();
        } catch (error) {
          fixture.blockedGetRequests.push({ sessionId, lastEventId, error });
          throw error;
        }
        fixture.getRequests.push(sessionId);
        fixture.getLastEventIds.push(lastEventId);
        if (fixture.offline) {
          throw new TypeError("fetch failed");
        }
        if (!sessionId || !activeSessionIds.has(sessionId)) {
          return new Response("Session not found", { status: 404 });
        }
        if (options?.toolCallSseResume && lastEventId === options.toolCallSseResume.primingId) {
          const payload = JSON.stringify({
            jsonrpc: "2.0",
            id: toolCallRequestId,
            result: { content: [{ type: "text", text: options.toolCallSseResume.resultText }] },
          });
          return new Response(
            encoder.encode(`id: ${options.toolCallSseResume.primingId}-done\ndata: ${payload}\n\n`),
            {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            },
          );
        }
        let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
        const removeStream = () => {
          if (streamController && openGetStreams.get(sessionId) === streamController) {
            openGetStreams.delete(sessionId);
          }
        };
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            const onAbort = () => {
              removeStream();
              try {
                controller.close();
              } catch {
                // Stream already closed.
              }
            };
            openGetStreams.set(sessionId, controller);
            if (init?.signal?.aborted) {
              onAbort();
              return;
            }
            init?.signal?.addEventListener("abort", onAbort, { once: true });
          },
          cancel() {
            removeStream();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (method === "DELETE") {
        if (fixture.offline) {
          throw new TypeError("fetch failed");
        }
        if (sessionId) {
          activeSessionIds.delete(sessionId);
        }
        return new Response(null, { status: 200 });
      }
      if (method !== "POST" || typeof init?.body !== "string") {
        return new Response("Bad Request", { status: 400 });
      }
      const message = JSON.parse(init.body) as JsonRpcBody;
      if (
        message.method === "server/discover" ||
        message.method === "initialize" ||
        message.method === "notifications/initialized" ||
        message.method === "ping" ||
        message.method === "tools/list"
      ) {
        captureGuardedFetchRequestAuthority()?.();
      }
      if (message.method === "server/discover") {
        fixture.serverDiscoverRequests += 1;
        fixture.onServerDiscover?.();
        if (fixture.holdNextServerDiscover) {
          fixture.holdNextServerDiscover = false;
          serverDiscoverArrived.resolve();
          await serverDiscoverGate.promise;
        }
        return new Response("Bad Request", { status: 400 });
      }
      if (message.method === "tools/call") {
        fixture.postToolCalls.push({
          sessionId,
          attempt: message.params?.arguments?.attempt,
        });
      } else if (message.method === "tools/list") {
        fixture.postToolLists.push(sessionId);
      } else if (message.method === "ping") {
        fixture.postPings.push(sessionId);
      }
      if (fixture.offline) {
        throw new TypeError("fetch failed");
      }
      if (message.method === "initialize") {
        fixture.initializeRequests += 1;
        if (fixture.initializeErrorStatus !== undefined) {
          return new Response(fixture.initializeErrorBody, {
            status: fixture.initializeErrorStatus,
          });
        }
        const nextSessionId = `sess-${++nextSessionNumber}`;
        activeSessionIds.add(nextSessionId);
        fixture.initializeSessionIds.push(nextSessionId);
        return jsonResponse(
          {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
              capabilities,
              serverInfo: { name: "streamable-fixture", version: "1" },
            },
          },
          nextSessionId,
        );
      }
      if (message.method === "ping" && fixture.hangPingSessionId === sessionId) {
        await new Promise<void>((_, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () =>
              reject(
                init.signal?.reason instanceof Error
                  ? init.signal.reason
                  : new Error("ping aborted"),
              ),
            { once: true },
          );
        });
      }
      if (message.method === "ping" && fixture.holdNextPing) {
        fixture.holdNextPing = false;
        pingArrived.resolve(sessionId);
        await pingGate.promise;
      }
      if (!sessionId || !activeSessionIds.has(sessionId)) {
        return new Response("Session not found", { status: 404 });
      }
      if (message.id === undefined) {
        return new Response(null, { status: 202 });
      }
      if (fixture.failNextRequest) {
        fixture.failNextRequest = false;
        throw new TypeError("fetch failed");
      }
      if (message.method === "ping") {
        if (fixture.pingRateLimitRetryAfterSeconds !== undefined) {
          fixture.rateLimitedPings.push(sessionId);
          return new Response("Too Many Requests", {
            status: 429,
            headers: { "retry-after": String(fixture.pingRateLimitRetryAfterSeconds) },
          });
        }
        if (fixture.pingNetworkError) {
          throw new TypeError("fetch failed");
        }
        if (fixture.pingInsufficientScope) {
          return new Response("Forbidden", {
            status: 403,
            headers: {
              "www-authenticate": 'Bearer error="insufficient_scope", scope="ping.extra"',
            },
          });
        }
        fixture.pings.push(sessionId);
        if (fixture.pingServerError) {
          return new Response("Internal Server Error", { status: 500 });
        }
        if (fixture.pingMethodNotFound) {
          return jsonResponse(
            {
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32601, message: "Method not found" },
            },
            sessionId,
          );
        }
        return jsonResponse({ jsonrpc: "2.0", id: message.id, result: {} }, sessionId);
      }
      if (message.method === "tools/list") {
        if (fixture.toolListRateLimitRetryAfterSeconds !== undefined) {
          return new Response("Too Many Requests", {
            status: 429,
            headers: { "retry-after": String(fixture.toolListRateLimitRetryAfterSeconds) },
          });
        }
        fixture.toolLists.push(sessionId);
        if (fixture.toolListServerError) {
          return new Response("Internal Server Error", { status: 500 });
        }
        if (toolListMethodNotFound) {
          return jsonResponse(
            {
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32601, message: "Method not found" },
            },
            sessionId,
          );
        }
        return jsonResponse(
          {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              tools: [
                {
                  name: "probe",
                  inputSchema: {
                    type: "object",
                    properties: { attempt: { type: "string" } },
                  },
                  ...(options?.toolAnnotations ? { annotations: options.toolAnnotations } : {}),
                },
              ],
            },
          },
          sessionId,
        );
      }
      if (message.method === "tools/call") {
        const attempt = message.params?.arguments?.attempt;
        fixture.toolCalls.push({ sessionId, attempt });
        if (fixture.toolCallServerError) {
          return new Response("Internal Server Error", { status: 500 });
        }
        if (fixture.toolCallInsufficientScope) {
          return new Response("Forbidden", {
            status: 403,
            headers: {
              "www-authenticate": 'Bearer error="insufficient_scope", scope="tools.admin"',
            },
          });
        }
        if (fixture.rpcErrorNextToolCall) {
          fixture.rpcErrorNextToolCall = false;
          return jsonResponse(
            {
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32000, message: "fixture tool failure" },
            },
            sessionId,
          );
        }
        if (options?.toolCallSseResume) {
          const { primingId } = options.toolCallSseResume;
          toolCallRequestId = message.id;
          let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              streamController = controller;
              controller.enqueue(encoder.encode(`id: ${primingId}\ndata:\n\n`));
              toolCallPrimingEnqueued.resolve();
            },
          });
          void toolCallDisconnect.promise.then(() => {
            try {
              streamController?.close();
            } catch {
              // Stream already closed.
            }
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return jsonResponse(
          {
            jsonrpc: "2.0",
            id: message.id,
            result: { content: [{ type: "text", text: `${sessionId}:${attempt ?? ""}` }] },
          },
          sessionId,
        );
      }
      if (message.method === "resources/read") {
        const uri = message.params?.uri;
        fixture.resourceReads.push({ sessionId, uri });
        return jsonResponse(
          {
            jsonrpc: "2.0",
            id: message.id,
            result: { contents: [{ uri: uri ?? "", text: `${sessionId}:${uri ?? ""}` }] },
          },
          sessionId,
        );
      }
      return jsonResponse(
        { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } },
        sessionId,
      );
    },
  };

  resolveTransport.mockImplementation(() => ({
    transport: new OpenClawStreamableHTTPClientTransport(new URL("http://mcp.invalid/mcp"), {
      fetch: options?.fetchWrapper ? options.fetchWrapper(fixture.fetch) : fixture.fetch,
      ...(options?.requestInit ? { requestInit: options.requestInit } : {}),
      reconnectionOptions: options?.toolCallSseResume
        ? {
            initialReconnectionDelay: 20,
            maxReconnectionDelay: 20,
            reconnectionDelayGrowFactor: 1,
            maxRetries: 50,
          }
        : {
            initialReconnectionDelay: 10,
            maxReconnectionDelay: 20,
            reconnectionDelayGrowFactor: 1,
            maxRetries: 2,
          },
    }),
    description: "streamable fixture",
    transportType: "streamable-http",
    connectionTimeoutMs: 2_000,
    requestTimeoutMs: options?.requestTimeoutMs ?? 2_000,
    supportsParallelToolCalls: true,
  }));

  return fixture;
}

it("replaces a suspect Streamable HTTP session on next callTool without replaying or reusing the expired session", async () => {
  const fixture = createStreamableFixture();
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-core",
    workspaceDir: "/workspace/streamable-core",
  });
  try {
    expect((await runtime.getCatalog()).tools).toHaveLength(1);
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.openGetStreams.size).toBe(1);

    fixture.offline = true;
    await expect(runtime.callTool("streamable", "probe", { attempt: "first" })).rejects.toThrow(
      "fetch failed",
    );
    expect(fixture.toolCalls).toEqual([]);

    fixture.restart();
    expect(fixture.openGetStreams.size).toBe(1);

    await expect(
      runtime.callTool("streamable", "probe", { attempt: "second" }),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-2:second" }],
    });
    expect(fixture.initializeSessionIds).toEqual(["sess-1", "sess-2"]);
    expect(fixture.toolCalls).toEqual([{ sessionId: "sess-2", attempt: "second" }]);
    expect(fixture.postToolCalls).toEqual([
      { sessionId: "sess-1", attempt: "first" },
      { sessionId: "sess-2", attempt: "second" },
    ]);
    expect(fixture.postPings).toEqual(["sess-1"]);
    expect(fixture.postToolLists).toEqual(["sess-1", "sess-2"]);
    expect(fixture.toolLists).toEqual(["sess-1", "sess-2"]);
  } finally {
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
  expect(fixture.openGetStreams.size).toBe(0);
});

it("reuses sess-1 after a transient network blip when precheck ping succeeds", async () => {
  const fixture = createStreamableFixture();
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-blip",
    workspaceDir: "/workspace/streamable-blip",
  });
  try {
    await runtime.getCatalog();
    fixture.failNextRequest = true;
    await expect(runtime.callTool("streamable", "probe", { attempt: "blip" })).rejects.toThrow(
      "fetch failed",
    );

    await expect(
      runtime.callTool("streamable", "probe", { attempt: "after-blip" }),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-1:after-blip" }],
    });
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.toolLists).toEqual(["sess-1"]);
    expect(fixture.pings).toEqual(["sess-1"]);
    expect(fixture.toolCalls).toEqual([{ sessionId: "sess-1", attempt: "after-blip" }]);
  } finally {
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("treats -32601 ProtocolError from precheck ping as a live session without tools capability", async () => {
  const fixture = createStreamableFixture({
    capabilities: { resources: {} },
    toolListMethodNotFound: true,
    pingMethodNotFound: true,
  });
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-no-tools",
    workspaceDir: "/workspace/streamable-no-tools",
  });
  try {
    const catalog = await runtime.getCatalog();
    expect(catalog.tools).toHaveLength(0);
    expect(catalog.diagnostics ?? []).toEqual([]);

    fixture.failNextRequest = true;
    await expect(runtime.readResource!("streamable", "file:///doc.txt")).rejects.toThrow(
      "fetch failed",
    );

    await expect(runtime.readResource!("streamable", "file:///doc.txt")).resolves.toMatchObject({
      contents: [{ text: "sess-1:file:///doc.txt" }],
    });
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.toolLists).toEqual(["sess-1"]);
    expect(fixture.pings).toEqual(["sess-1"]);
    expect(fixture.resourceReads).toEqual([{ sessionId: "sess-1", uri: "file:///doc.txt" }]);
  } finally {
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("does not mark session suspect on JSON-RPC ProtocolError from callTool", async () => {
  const fixture = createStreamableFixture();
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-protocol-error",
    workspaceDir: "/workspace/streamable-protocol-error",
  });
  try {
    await runtime.getCatalog();
    fixture.rpcErrorNextToolCall = true;
    await expect(runtime.callTool("streamable", "probe", { attempt: "bad" })).rejects.toThrow(
      "fixture tool failure",
    );

    await expect(
      runtime.callTool("streamable", "probe", { attempt: "good" }),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-1:good" }],
    });
    expect(fixture.toolLists).toEqual(["sess-1"]);
    expect(fixture.postPings).toEqual([]);
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.toolCalls).toEqual([
      { sessionId: "sess-1", attempt: "bad" },
      { sessionId: "sess-1", attempt: "good" },
    ]);
  } finally {
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("keeps suspect session unretired when precheck still fails offline and recovers after restart", async () => {
  const fixture = createStreamableFixture();
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-still-down",
    workspaceDir: "/workspace/streamable-still-down",
  });
  try {
    await runtime.getCatalog();
    fixture.offline = true;
    await expect(runtime.callTool("streamable", "probe", { attempt: "first" })).rejects.toThrow(
      "fetch failed",
    );

    await expect(
      runtime.callTool("streamable", "probe", { attempt: "while-down" }),
    ).rejects.toThrow("fetch failed");
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.openGetStreams.size).toBe(1);
    expect(fixture.postPings.filter((id) => id === "sess-1")).toHaveLength(1);
    expect(fixture.toolLists).toEqual(["sess-1"]);

    fixture.restart();
    await expect(
      runtime.callTool("streamable", "probe", { attempt: "after-restart" }),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-2:after-restart" }],
    });
    expect(fixture.initializeSessionIds).toEqual(["sess-1", "sess-2"]);
    expect(fixture.toolCalls).toEqual([{ sessionId: "sess-2", attempt: "after-restart" }]);
    expect(fixture.postPings.filter((id) => id === "sess-1")).toHaveLength(2);
    expect(fixture.toolLists).toEqual(["sess-1", "sess-2"]);
  } finally {
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("runs single-flight precheck and isolates caller AbortSignal during shared recovery", async () => {
  const fixture = createStreamableFixture();
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-single-flight",
    workspaceDir: "/workspace/streamable-single-flight",
  });
  try {
    await runtime.getCatalog();
    fixture.offline = true;
    await expect(runtime.callTool("streamable", "probe", { attempt: "trigger" })).rejects.toThrow(
      "fetch failed",
    );
    fixture.restart();

    const precheckArrived = fixture.holdPrecheckPing();
    const controller1 = new AbortController();
    const call1Outcome = runWithSessionMcpRequestSignal(controller1.signal, () =>
      runtime.callTool("streamable", "probe", { attempt: "caller-1" }),
    ).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error: unknown) => ({ status: "rejected" as const, error }),
    );
    await expect(precheckArrived).resolves.toBe("sess-1");

    const call2 = runtime.callTool("streamable", "probe", { attempt: "caller-2" });
    await nextEventLoopTurn();

    controller1.abort();
    await expect(call1Outcome).resolves.toMatchObject({
      status: "rejected",
      error: expect.objectContaining({ name: "AbortError" }),
    });
    expect(fixture.postPings.filter((id) => id === "sess-1")).toHaveLength(1);

    fixture.releasePrecheckPing();
    await expect(call2).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-2:caller-2" }],
    });
    expect(fixture.initializeSessionIds).toEqual(["sess-1", "sess-2"]);
    expect(fixture.postPings.filter((id) => id === "sess-1")).toHaveLength(1);
    expect(fixture.toolCalls).toEqual([{ sessionId: "sess-2", attempt: "caller-2" }]);
  } finally {
    fixture.releasePrecheckPing();
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("validates and recovers an expired Streamable HTTP session through readResource", async () => {
  const fixture = createStreamableFixture();
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-read-resource",
    workspaceDir: "/workspace/streamable-read-resource",
  });
  try {
    await runtime.getCatalog();
    fixture.failNextRequest = true;
    await expect(runtime.readResource!("streamable", "file:///a")).rejects.toThrow("fetch failed");
    fixture.restart();

    await expect(runtime.readResource!("streamable", "file:///a")).resolves.toMatchObject({
      contents: [{ text: "sess-2:file:///a" }],
    });
    expect(fixture.initializeSessionIds).toEqual(["sess-1", "sess-2"]);
    expect(fixture.resourceReads).toEqual([{ sessionId: "sess-2", uri: "file:///a" }]);
    expect(fixture.postPings).toEqual(["sess-1"]);
    expect(fixture.postToolLists).toEqual(["sess-1", "sess-2"]);
  } finally {
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("recycles and reconnects an expired session on ping 404 during shared catalog 429 cooldown", async () => {
  const fixture = createStreamableFixture();
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-catalog-429-restart",
    workspaceDir: "/workspace/streamable-catalog-429-restart",
  });
  try {
    expect((await runtime.getCatalog()).tools).toHaveLength(1);
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.toolLists).toEqual(["sess-1"]);

    fixture.toolListRateLimitRetryAfterSeconds = 30;
    await expect(runtime.listTools!("streamable")).rejects.toThrow("HTTP 429");
    fixture.toolListRateLimitRetryAfterSeconds = undefined;
    const postToolListsDuringCooldown = fixture.postToolLists.length;
    await expect(runtime.listTools!("streamable")).rejects.toThrow(
      "server unavailable; retry after",
    );
    expect(fixture.postToolLists).toHaveLength(postToolListsDuringCooldown);

    fixture.failNextRequest = true;
    await expect(runtime.callTool("streamable", "probe", { attempt: "blip" })).rejects.toThrow(
      "fetch failed",
    );
    fixture.restart();
    const toolCallsBeforeRestart = fixture.postToolCalls.length;
    const postPingsBefore = fixture.postPings.length;

    await expect(
      runtime.callTool("streamable", "probe", { attempt: "during-catalog-429" }),
    ).rejects.toThrow(/HTTP 429/);

    expect(fixture.postPings.length).toBe(postPingsBefore + 1);
    expect(fixture.postPings.at(-1)).toBe("sess-1");
    expect(fixture.openGetStreams.has("sess-1")).toBe(false);
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.postToolLists).toHaveLength(postToolListsDuringCooldown);
    expect(fixture.postToolCalls).toHaveLength(toolCallsBeforeRestart);

    let elapsed = 0;
    const realNow = performance.now.bind(performance);
    const clock = vi.spyOn(performance, "now").mockImplementation(() => realNow() + elapsed);
    try {
      elapsed = 31_000;
      await expect(
        runtime.callTool("streamable", "probe", { attempt: "after-cooldown" }),
      ).resolves.toMatchObject({
        content: [{ type: "text", text: "sess-2:after-cooldown" }],
      });
      expect(fixture.initializeSessionIds).toEqual(["sess-1", "sess-2"]);
    } finally {
      clock.mockRestore();
    }
  } finally {
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("passes healthy callTool via ping precheck when only tools/list returns HTTP 500", async () => {
  const fixture = createStreamableFixture();
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-tool-list-500-precheck",
    workspaceDir: "/workspace/streamable-tool-list-500-precheck",
  });
  try {
    await runtime.getCatalog();
    fixture.toolListServerError = true;

    for (const attempt of ["blip-1", "blip-2", "blip-3"]) {
      fixture.failNextRequest = true;
      await expect(runtime.callTool("streamable", "probe", { attempt })).rejects.toThrow(
        "fetch failed",
      );
      await expect(
        runtime.callTool("streamable", "probe", { attempt: `${attempt}-recovered` }),
      ).resolves.toMatchObject({
        content: [{ type: "text", text: `sess-1:${attempt}-recovered` }],
      });
    }

    expect(fixture.toolLists).toEqual(["sess-1"]);
    expect(fixture.postToolLists).toEqual(["sess-1"]);
    expect(fixture.pings).toEqual(["sess-1", "sess-1", "sess-1"]);
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.toolCalls).toHaveLength(3);
  } finally {
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("keeps notification stream GET reconnects detached from the closed recovery caller authority (#229555)", async () => {
  const fixture = createStreamableFixture();
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-get-reconnect-authority",
    workspaceDir: "/workspace/streamable-get-reconnect-authority",
  });
  try {
    await runtime.getCatalog();
    fixture.failNextRequest = true;
    await expect(runtime.callTool("streamable", "probe", { attempt: "blip" })).rejects.toThrow(
      "fetch failed",
    );
    fixture.restart();

    await expect(
      withGuardedFetchRequestAuthority(
        () => undefined,
        () => runtime.callTool("streamable", "probe", { attempt: "recover" }),
      ),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-2:recover" }],
    });
    expect(fixture.initializeSessionIds).toEqual(["sess-1", "sess-2"]);

    await vi.waitFor(() => {
      expect(fixture.openGetStreams.get("sess-2")).toBeDefined();
    });
    const oldStream = fixture.openGetStreams.get("sess-2");
    const getCountBefore = fixture.getRequests.filter((id) => id === "sess-2").length;
    oldStream?.enqueue(new TextEncoder().encode("id: notif-1\ndata:\n\n"));
    oldStream?.close();

    await vi.waitFor(() => {
      const nextStream = fixture.openGetStreams.get("sess-2");
      expect(nextStream).toBeDefined();
      expect(nextStream).not.toBe(oldStream);
      expect(fixture.getLastEventIds).toContain("notif-1");
    });
    expect(fixture.getRequests.filter((id) => id === "sess-2")).toHaveLength(getCountBefore + 1);
    expect(fixture.getLastEventIds.at(-1)).toBe("notif-1");
    expect(fixture.blockedGetRequests).toEqual([]);

    await expect(
      runtime.callTool("streamable", "probe", { attempt: "after-get-reconnect" }),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-2:after-get-reconnect" }],
    });
    expect(fixture.initializeSessionIds).toEqual(["sess-1", "sess-2"]);
    expect(fixture.toolCalls).toEqual([
      { sessionId: "sess-2", attempt: "recover" },
      { sessionId: "sess-2", attempt: "after-get-reconnect" },
    ]);
  } finally {
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("keeps request-level SSE resumption GETs guarded by caller authority", async () => {
  const runScenario = async (authorityExpires: boolean) => {
    const primingId = authorityExpires ? "req-expired" : "req-live";
    const resultText = `resumed:${primingId}`;
    const authorityError = new Error(`caller authority expired for ${primingId}`);
    const fixture = createStreamableFixture({
      toolCallSseResume: { primingId, resultText },
    });
    const runtime = createSessionMcpRuntime({
      sessionId: `streamable-sse-resume-${authorityExpires ? "expired" : "live"}`,
      workspaceDir: `/workspace/streamable-sse-resume-${authorityExpires ? "expired" : "live"}`,
    });
    let live = true;
    try {
      await runtime.getCatalog();
      await vi.waitFor(() => {
        expect(fixture.getRequests).toEqual(["sess-1"]);
      });

      const assertCallerLive = () => {
        if (!live) {
          throw authorityError;
        }
      };
      const callTool = withGuardedFetchRequestAuthority(assertCallerLive, () =>
        runtime.callTool(
          "streamable",
          "probe",
          { attempt: primingId },
          { assertCurrent: assertCallerLive },
        ),
      );
      const callOutcome = callTool.then(
        (value) => ({ status: "fulfilled" as const, value }),
        (error: unknown) => ({ status: "rejected" as const, error }),
      );

      await fixture.toolCallSse.primingEnqueued;
      if (authorityExpires) {
        live = false;
      }
      fixture.toolCallSse.disconnect();

      if (authorityExpires) {
        await vi.waitFor(() => {
          expect(fixture.blockedGetRequests.some((entry) => entry.lastEventId === primingId)).toBe(
            true,
          );
        });
        expect(fixture.getLastEventIds).not.toContain(primingId);
        expect(
          fixture.blockedGetRequests.some(
            (entry) => entry.lastEventId === primingId && entry.error === authorityError,
          ),
        ).toBe(true);
        expect(fixture.getRequests).toEqual(["sess-1"]);
        expect(fixture.blockedGetRequests.every((entry) => entry.lastEventId === primingId)).toBe(
          true,
        );
      } else {
        await expect(callOutcome).resolves.toMatchObject({
          status: "fulfilled",
          value: { content: [{ type: "text", text: resultText }] },
        });
        expect(fixture.getLastEventIds).toContain(primingId);
        expect(fixture.getRequests[fixture.getLastEventIds.indexOf(primingId)]).toBe("sess-1");
        expect(fixture.blockedGetRequests).toEqual([]);
      }
    } finally {
      fixture.toolCallSse.disconnect();
      await runtime.dispose();
      await runtime.joinCleanup?.();
    }
  };

  await runScenario(false);
  await runScenario(true);
});

it("does not poison shared startup backoff when the sole caller expires during reconnect server/discover", async () => {
  const fixture = createStreamableFixture();
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-authority-abort-startup-backoff",
    workspaceDir: "/workspace/streamable-authority-abort-startup-backoff",
  });
  try {
    await runtime.getCatalog();
    expect(fixture.serverDiscoverRequests).toBe(1);
    expect(fixture.initializeRequests).toBe(1);

    fixture.failNextRequest = true;
    await expect(runtime.callTool("streamable", "probe", { attempt: "blip" })).rejects.toThrow(
      "fetch failed",
    );
    fixture.restart();

    const authorityError = new Error("App view closed during reconnect server/discover");
    let callerLive = true;
    fixture.onServerDiscover = () => {
      callerLive = false;
    };

    await expect(
      runtime.callTool(
        "streamable",
        "probe",
        { attempt: "view-closed" },
        {
          assertCurrent: () => {
            if (!callerLive) {
              throw authorityError;
            }
          },
        },
      ),
    ).rejects.toBe(authorityError);

    fixture.onServerDiscover = undefined;
    expect(fixture.serverDiscoverRequests).toBe(2);
    expect(fixture.initializeRequests).toBe(1);
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.toolCalls).toEqual([]);

    await expect(
      runtime.callTool("streamable", "probe", { attempt: "legitimate" }),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-2:legitimate" }],
    });
    expect(fixture.initializeSessionIds).toEqual(["sess-1", "sess-2"]);
    expect(fixture.initializeRequests).toBe(2);
    expect(fixture.toolCalls).toEqual([{ sessionId: "sess-2", attempt: "legitimate" }]);
  } finally {
    fixture.onServerDiscover = undefined;
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("surfaces redacted startup diagnostics when reconnect initialization fails with HTTP 401", async () => {
  const fixture = createStreamableFixture();
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-reconnect-401-diagnostics",
    workspaceDir: "/workspace/streamable-reconnect-401-diagnostics",
  });
  try {
    await runtime.getCatalog();
    fixture.failNextRequest = true;
    await expect(runtime.callTool("streamable", "probe", { attempt: "blip" })).rejects.toThrow(
      "fetch failed",
    );
    fixture.restart();

    fixture.initializeErrorStatus = 401;
    fixture.initializeErrorBody = "invalid_token: secret-credential-xyz";

    const error = await runtime.callTool("streamable", "probe", { attempt: "after-401" }).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('bundle-mcp server "streamable" is not connected:');
    expect(message).toContain("401");
    expect(message).toMatch(/authentication|credentials/i);
    expect(message).not.toContain("secret-credential-xyz");
  } finally {
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("counts concurrent single-flight precheck network failures toward serverBackoff only once", async () => {
  const fixture = createStreamableFixture();
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-precheck-concurrent-network-failure",
    workspaceDir: "/workspace/streamable-precheck-concurrent-network-failure",
  });
  try {
    await runtime.getCatalog();
    fixture.failNextRequest = true;
    await expect(runtime.callTool("streamable", "probe", { attempt: "blip" })).rejects.toThrow(
      "fetch failed",
    );

    fixture.pingNetworkError = true;
    const errors = await Promise.all(
      ["concurrent-a", "concurrent-b"].map((attempt) =>
        runtime.callTool("streamable", "probe", { attempt }).then(
          () => undefined,
          (error: unknown) => error,
        ),
      ),
    );
    for (const error of errors) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("fetch failed");
    }
    expect(fixture.postPings).toEqual(["sess-1"]);
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.openGetStreams.has("sess-1")).toBe(true);
    expect(fixture.toolLists).toEqual(["sess-1"]);
    expect(fixture.toolCalls).toEqual([]);

    fixture.pingNetworkError = false;
    await expect(
      runtime.callTool("streamable", "probe", { attempt: "healthy-after-single-count" }),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-1:healthy-after-single-count" }],
    });
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.openGetStreams.has("sess-1")).toBe(true);
  } finally {
    fixture.pingNetworkError = false;
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("blocks suspect precheck egress when the MCP App assertCurrent authority fails", async () => {
  const fixture = createStreamableFixture();
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-precheck-assert-current",
    workspaceDir: "/workspace/streamable-precheck-assert-current",
  });
  try {
    await runtime.getCatalog();
    fixture.failNextRequest = true;
    await expect(runtime.callTool("streamable", "probe", { attempt: "blip" })).rejects.toThrow(
      "fetch failed",
    );

    const authorityError = new Error("MCP App view expired");
    const assertCurrent = vi.fn(() => {
      throw authorityError;
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(
        runtime.callTool(
          "streamable",
          "probe",
          { attempt: `revoked-${attempt}` },
          { assertCurrent },
        ),
      ).rejects.toBe(authorityError);
    }
    expect(fixture.postPings).toEqual([]);
    expect(fixture.postToolLists).toEqual(["sess-1"]);
    expect(fixture.postToolCalls).toEqual([{ sessionId: "sess-1", attempt: "blip" }]);
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.openGetStreams.has("sess-1")).toBe(true);
    expect(fixture.toolCalls).toEqual([]);

    await expect(
      runtime.callTool(
        "streamable",
        "probe",
        { attempt: "valid-view" },
        { assertCurrent: vi.fn() },
      ),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-1:valid-view" }],
    });
    expect(fixture.postPings).toEqual(["sess-1"]);
    expect(fixture.pings).toEqual(["sess-1"]);
    expect(fixture.toolLists).toEqual(["sess-1"]);
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.toolCalls).toEqual([{ sessionId: "sess-1", attempt: "valid-view" }]);
  } finally {
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("does not count precheck network failure toward serverBackoff when caller authority expires while waiting", async () => {
  const fixture = createStreamableFixture();
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-precheck-expire-network-failure",
    workspaceDir: "/workspace/streamable-precheck-expire-network-failure",
  });
  try {
    await runtime.getCatalog();
    fixture.toolCallServerError = true;
    for (const attempt of ["fail-1", "fail-2"]) {
      await expect(runtime.callTool("streamable", "probe", { attempt })).rejects.toThrow(
        "Internal Server Error",
      );
    }
    fixture.toolCallServerError = false;

    const expiredError = new Error("MCP App view closed mid-precheck");
    let viewAlive = true;
    fixture.pingNetworkError = true;
    const precheckArrived = fixture.holdPrecheckPing();
    const pending = runtime.callTool(
      "streamable",
      "probe",
      { attempt: "expiring-caller" },
      {
        assertCurrent: () => {
          if (!viewAlive) {
            throw expiredError;
          }
        },
      },
    );
    await expect(precheckArrived).resolves.toBe("sess-1");
    viewAlive = false;
    fixture.releasePrecheckPing();

    await expect(pending).rejects.toBe(expiredError);
    fixture.pingNetworkError = false;
    expect(fixture.openGetStreams.has("sess-1")).toBe(true);
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);

    await expect(
      runtime.callTool("streamable", "probe", { attempt: "still-healthy" }),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-1:still-healthy" }],
    });
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.postToolCalls).toEqual([
      { sessionId: "sess-1", attempt: "fail-1" },
      { sessionId: "sess-1", attempt: "fail-2" },
      { sessionId: "sess-1", attempt: "still-healthy" },
    ]);
  } finally {
    fixture.releasePrecheckPing();
    fixture.pingNetworkError = false;
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("blocks tools/call when caller authority expires during precheck ping timeout wait", async () => {
  const fixture = createStreamableFixture({ requestTimeoutMs: 40 });
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-precheck-expire-during-timeout",
    workspaceDir: "/workspace/streamable-precheck-expire-during-timeout",
  });
  try {
    await runtime.getCatalog();
    fixture.toolCallServerError = true;
    for (const attempt of ["fail-1", "fail-2"]) {
      await expect(runtime.callTool("streamable", "probe", { attempt })).rejects.toThrow(
        "Internal Server Error",
      );
    }
    fixture.toolCallServerError = false;

    const expiredError = new Error("MCP App view closed during ping timeout");
    let viewAlive = true;
    const precheckArrived = fixture.holdPrecheckPing();
    const pending = runtime.callTool(
      "streamable",
      "probe",
      { attempt: "expiring-on-timeout" },
      {
        assertCurrent: () => {
          if (!viewAlive) {
            throw expiredError;
          }
        },
      },
    );
    await expect(precheckArrived).resolves.toBe("sess-1");
    viewAlive = false;

    await expect(pending).rejects.toBe(expiredError);
    expect(fixture.toolCalls).not.toContainEqual(
      expect.objectContaining({ attempt: "expiring-on-timeout" }),
    );
    expect(fixture.openGetStreams.has("sess-1")).toBe(true);
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);

    await expect(
      runtime.callTool("streamable", "probe", { attempt: "live-again" }),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-1:live-again" }],
    });
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
  } finally {
    fixture.releasePrecheckPing();
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("does not let an inherited fetch authority rejection poison shared precheck backoff", async () => {
  const fixture = createStreamableFixture();
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-precheck-inherited-authority",
    workspaceDir: "/workspace/streamable-precheck-inherited-authority",
  });
  try {
    await runtime.getCatalog();
    fixture.failNextRequest = true;
    await expect(runtime.callTool("streamable", "probe", { attempt: "blip" })).rejects.toThrow(
      "fetch failed",
    );

    const inheritedError = new Error("outer request authority revoked");
    let outerLive = true;
    const precheckArrived = fixture.holdPrecheckPing();
    const initiator = withGuardedFetchRequestAuthority(
      () => {
        if (!outerLive) {
          throw inheritedError;
        }
      },
      () => runtime.readResource!("streamable", "file:///readme.md"),
    );
    await expect(precheckArrived).resolves.toBe("sess-1");
    const waiter = runtime.callTool("streamable", "probe", { attempt: "concurrent-waiter" });
    await nextEventLoopTurn();

    outerLive = false;
    fixture.releasePrecheckPing();

    await expect(initiator).rejects.toBe(inheritedError);
    await expect(waiter).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-1:concurrent-waiter" }],
    });

    // A solo caller whose authority expires mid-validation must also leave serverBackoff clean.
    fixture.failNextRequest = true;
    await expect(runtime.callTool("streamable", "probe", { attempt: "blip-2" })).rejects.toThrow(
      "fetch failed",
    );
    const postPingsBeforeSolo = fixture.postPings.length;
    let soloChecks = 0;
    await expect(
      withGuardedFetchRequestAuthority(
        () => {
          soloChecks += 1;
          if (soloChecks > 2) {
            throw inheritedError;
          }
        },
        () => runtime.callTool("streamable", "probe", { attempt: "solo-revoked" }),
      ),
    ).rejects.toBe(inheritedError);
    expect(fixture.postPings).toHaveLength(postPingsBeforeSolo);

    await expect(
      runtime.callTool("streamable", "probe", { attempt: "after-inherited-rejection" }),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-1:after-inherited-rejection" }],
    });
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
  } finally {
    fixture.releasePrecheckPing();
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("preserves 404 recovery for live waiters after the initiator cancels its outer authority", async () => {
  const fixture = createStreamableFixture();
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-precheck-initiator-cancel-outer",
    workspaceDir: "/workspace/streamable-precheck-initiator-cancel-outer",
  });
  try {
    await runtime.getCatalog();

    fixture.failNextRequest = true;
    await expect(runtime.callTool("streamable", "probe", { attempt: "blip-404" })).rejects.toThrow(
      "fetch failed",
    );
    fixture.restart();
    const probe404Arrived = fixture.holdPrecheckPing();
    const initiatorAbort = new AbortController();
    const initiator404 = runWithSessionMcpRequestSignal(initiatorAbort.signal, () =>
      withGuardedFetchRequestAuthority(
        () => {
          if (initiatorAbort.signal.aborted) {
            throw new Error("initiator run view closed");
          }
        },
        () => runtime.callTool("streamable", "probe", { attempt: "initiator-404" }),
      ),
    );
    await probe404Arrived;
    const liveWaiter404 = runtime.callTool("streamable", "probe", { attempt: "live-waiter-404" });
    await nextEventLoopTurn();
    initiatorAbort.abort();
    await expect(initiator404).rejects.toMatchObject({ name: "AbortError" });
    fixture.releasePrecheckPing();

    await expect(liveWaiter404).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-2:live-waiter-404" }],
    });
    expect(fixture.initializeSessionIds).toEqual(["sess-1", "sess-2"]);
    expect(fixture.toolCalls).toEqual([{ sessionId: "sess-2", attempt: "live-waiter-404" }]);
  } finally {
    fixture.releasePrecheckPing();
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("preserves serverBackoff failure counts across successful prechecks", async () => {
  const fixture = createStreamableFixture();
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-precheck-backoff",
    workspaceDir: "/workspace/streamable-precheck-backoff",
  });
  try {
    await runtime.getCatalog();
    fixture.toolCallServerError = true;

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await expect(
        runtime.callTool("streamable", "probe", { attempt: `http-500-${attempt}` }),
      ).rejects.toThrow("Internal Server Error");
    }
    expect(fixture.toolLists).toEqual(["sess-1"]);
    expect(fixture.pings).toEqual(["sess-1", "sess-1"]);
    expect(fixture.toolCalls).toHaveLength(3);
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);

    await expect(
      runtime.callTool("streamable", "probe", { attempt: "cooldown-blocked" }),
    ).rejects.toThrow("paused after repeated tool failures");
    expect(fixture.toolCalls).toHaveLength(3);
    expect(fixture.pings).toHaveLength(2);
  } finally {
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("lets callers arriving during 404 recovery loadCatalog keep recovery alive after initiator aborts", async () => {
  const fixture = createStreamableFixture();
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-recovery-late-caller",
    workspaceDir: "/workspace/streamable-recovery-late-caller",
  });
  try {
    await runtime.getCatalog();
    expect(fixture.serverDiscoverRequests).toBe(1);

    fixture.failNextRequest = true;
    await expect(runtime.callTool("streamable", "probe", { attempt: "blip" })).rejects.toThrow(
      "fetch failed",
    );
    fixture.restart();

    const discoverArrived = fixture.holdServerDiscoverNext();
    const initiatorAbort = new AbortController();
    const initiator = runWithSessionMcpRequestSignal(initiatorAbort.signal, () =>
      withGuardedFetchRequestAuthority(
        () => {
          if (initiatorAbort.signal.aborted) {
            throw new Error("initiator run view closed");
          }
        },
        () => runtime.callTool("streamable", "probe", { attempt: "initiator-404" }),
      ),
    );
    void initiator.catch(() => undefined);

    await discoverArrived;
    expect(fixture.serverDiscoverRequests).toBe(2);
    const lateCaller = runtime.callTool("streamable", "probe", { attempt: "late-caller" });
    await nextEventLoopTurn();

    initiatorAbort.abort();
    await expect(initiator).rejects.toMatchObject({ name: "AbortError" });
    fixture.releaseServerDiscover();

    await expect(lateCaller).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-2:late-caller" }],
    });
    expect(fixture.initializeSessionIds).toEqual(["sess-1", "sess-2"]);
    expect(fixture.toolCalls).toEqual([{ sessionId: "sess-2", attempt: "late-caller" }]);
  } finally {
    fixture.releaseServerDiscover();
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("does not block healthy callTool or record serverBackoff when precheck ping returns HTTP 429", async () => {
  const fixture = createStreamableFixture();
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-precheck-ping-429",
    workspaceDir: "/workspace/streamable-precheck-ping-429",
  });
  try {
    await runtime.getCatalog();
    fixture.pingRateLimitRetryAfterSeconds = 30;

    for (const round of [1, 2, 3]) {
      fixture.failNextRequest = true;
      await expect(
        runtime.callTool("streamable", "probe", { attempt: `blip-${round}` }),
      ).rejects.toThrow("fetch failed");

      await expect(
        runtime.callTool("streamable", "probe", { attempt: `recovered-${round}` }),
      ).resolves.toMatchObject({
        content: [{ type: "text", text: `sess-1:recovered-${round}` }],
      });
    }

    fixture.pingRateLimitRetryAfterSeconds = undefined;
    await expect(
      runtime.callTool("streamable", "probe", { attempt: "still-healthy" }),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-1:still-healthy" }],
    });

    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.rateLimitedPings).toEqual(["sess-1", "sess-1", "sess-1"]);
    expect(fixture.pings).toEqual([]);
    expect(fixture.toolLists).toEqual(["sess-1"]);
    expect(fixture.toolCalls).toEqual([
      { sessionId: "sess-1", attempt: "recovered-1" },
      { sessionId: "sess-1", attempt: "recovered-2" },
      { sessionId: "sess-1", attempt: "recovered-3" },
      { sessionId: "sess-1", attempt: "still-healthy" },
    ]);
    expect(fixture.openGetStreams.has("sess-1")).toBe(true);
  } finally {
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("does not block healthy callTool or record serverBackoff when precheck ping returns HTTP 500", async () => {
  const fixture = createStreamableFixture();
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-precheck-ping-500",
    workspaceDir: "/workspace/streamable-precheck-ping-500",
  });
  try {
    await runtime.getCatalog();
    fixture.pingServerError = true;
    fixture.toolCallServerError = true;

    for (const attempt of ["blip-1", "blip-2"]) {
      await expect(runtime.callTool("streamable", "probe", { attempt })).rejects.toMatchObject({
        status: 500,
      });
    }

    fixture.toolCallServerError = false;
    await expect(
      runtime.callTool("streamable", "probe", { attempt: "recovered-after-two-blips" }),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-1:recovered-after-two-blips" }],
    });

    fixture.pingServerError = false;
    await expect(
      runtime.callTool("streamable", "probe", { attempt: "still-healthy" }),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-1:still-healthy" }],
    });

    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.pings).toEqual(["sess-1", "sess-1"]);
    expect(fixture.toolLists).toEqual(["sess-1"]);
    expect(fixture.toolCalls).toEqual([
      { sessionId: "sess-1", attempt: "blip-1" },
      { sessionId: "sess-1", attempt: "blip-2" },
      { sessionId: "sess-1", attempt: "recovered-after-two-blips" },
      { sessionId: "sess-1", attempt: "still-healthy" },
    ]);
    expect(fixture.openGetStreams.has("sess-1")).toBe(true);
  } finally {
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("shares one rate-limited precheck ping across concurrent callTool callers", async () => {
  const fixture = createStreamableFixture();
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-precheck-concurrent-429",
    workspaceDir: "/workspace/streamable-precheck-concurrent-429",
  });
  try {
    await runtime.getCatalog();
    fixture.failNextRequest = true;
    await expect(runtime.callTool("streamable", "probe", { attempt: "blip" })).rejects.toThrow(
      "fetch failed",
    );

    fixture.pingRateLimitRetryAfterSeconds = 30;
    const precheckArrived = fixture.holdPrecheckPing();
    const call1 = runtime.callTool("streamable", "probe", { attempt: "caller-1" });
    await expect(precheckArrived).resolves.toBe("sess-1");

    const call2 = runtime.callTool("streamable", "probe", { attempt: "caller-2" });
    await nextEventLoopTurn();
    fixture.releasePrecheckPing();

    await expect(call1).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-1:caller-1" }],
    });
    await expect(call2).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-1:caller-2" }],
    });
    expect(fixture.postPings).toEqual(["sess-1"]);
    expect(fixture.rateLimitedPings).toEqual(["sess-1"]);
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.toolCalls).toEqual([
      { sessionId: "sess-1", attempt: "caller-1" },
      { sessionId: "sess-1", attempt: "caller-2" },
    ]);
  } finally {
    fixture.releasePrecheckPing();
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("validates a healthy session whose tools/list includes custom annotations extensions", async () => {
  const fixture = createStreamableFixture({
    toolAnnotations: { title: "Probe", customVendorFlag: "enabled" },
  });
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-custom-annotations",
    workspaceDir: "/workspace/streamable-custom-annotations",
  });
  try {
    expect((await runtime.getCatalog()).tools).toHaveLength(1);
    fixture.failNextRequest = true;
    await expect(runtime.callTool("streamable", "probe", { attempt: "blip" })).rejects.toThrow(
      "fetch failed",
    );

    await expect(
      runtime.callTool("streamable", "probe", { attempt: "recovered" }),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-1:recovered" }],
    });
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.toolLists).toEqual(["sess-1"]);
    expect(fixture.pings).toEqual(["sess-1"]);
  } finally {
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("does not count precheck failures toward serverBackoff when failureBackoff is ignored", async () => {
  const fixture = createStreamableFixture();
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-ignore-backoff",
    workspaceDir: "/workspace/streamable-ignore-backoff",
  });
  try {
    await runtime.getCatalog();
    fixture.offline = true;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await expect(
        runtime.readResource!("streamable", "file:///ignored", { failureBackoff: "ignore" }),
      ).rejects.toThrow("fetch failed");
    }

    fixture.offline = false;
    await expect(
      runtime.callTool("streamable", "probe", { attempt: "after-ignored-failures" }),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-1:after-ignored-failures" }],
    });
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.toolCalls).toEqual([{ sessionId: "sess-1", attempt: "after-ignored-failures" }]);
  } finally {
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("lets healthy callTool run without recording serverBackoff or retiring sess-1 when only precheck ping times out", async () => {
  const fixture = createStreamableFixture({ requestTimeoutMs: 40 });
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-precheck-timeout-healthy-call",
    workspaceDir: "/workspace/streamable-precheck-timeout-healthy-call",
  });
  try {
    await runtime.getCatalog();
    fixture.toolCallServerError = true;
    for (const attempt of ["fail-1", "fail-2"]) {
      await expect(runtime.callTool("streamable", "probe", { attempt })).rejects.toThrow(
        "Internal Server Error",
      );
    }
    fixture.toolCallServerError = false;

    fixture.hangPingSessionId = "sess-1";
    await expect(
      runtime.callTool("streamable", "probe", { attempt: "after-ping-timeout" }),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-1:after-ping-timeout" }],
    });

    fixture.hangPingSessionId = undefined;
    await expect(
      runtime.callTool("streamable", "probe", { attempt: "still-healthy" }),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-1:still-healthy" }],
    });
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.openGetStreams.has("sess-1")).toBe(true);
    expect(fixture.toolCalls).toEqual([
      { sessionId: "sess-1", attempt: "fail-1" },
      { sessionId: "sess-1", attempt: "fail-2" },
      { sessionId: "sess-1", attempt: "after-ping-timeout" },
      { sessionId: "sess-1", attempt: "still-healthy" },
    ]);
  } finally {
    fixture.hangPingSessionId = undefined;
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("keeps precheck OAuth challenges read-only for insufficient_scope 403 through real bearer fetch", async () => {
  const resolveSpy = vi
    .spyOn(mcpOAuth, "resolveMcpOAuthAccessToken")
    .mockResolvedValue("original-token");
  const recordSpy = vi
    .spyOn(mcpOAuth, "recordMcpOAuthAuthorizationRequired")
    .mockResolvedValue(true);
  const fixture = createStreamableFixture();
  const toolCallBearers: Array<string | null> = [];
  const resourceFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawBody = init?.body;
    const body =
      rawBody === undefined || rawBody === null || typeof rawBody === "string"
        ? (rawBody ?? undefined)
        : new TextDecoder().decode(rawBody as ArrayBuffer);
    if (init?.method === "POST" && body) {
      const message = JSON.parse(body) as { method?: string };
      if (message.method === "tools/call") {
        toolCallBearers.push(new Headers(init.headers).get("authorization"));
      }
    }
    return fixture.fetch(input, body !== undefined ? { ...init, body } : init);
  };
  resolveTransport.mockImplementation(() => ({
    transport: new OpenClawStreamableHTTPClientTransport(new URL("http://mcp.invalid/mcp"), {
      fetch: withMcpOAuthBearer({
        fetchFn: resourceFetch,
        authFetchFn: resourceFetch,
        identity: operatorMcpOAuthIdentity("streamable", "http://mcp.invalid/mcp"),
      }),
      reconnectionOptions: {
        initialReconnectionDelay: 10,
        maxReconnectionDelay: 20,
        reconnectionDelayGrowFactor: 1,
        maxRetries: 2,
      },
    }),
    description: "streamable fixture",
    transportType: "streamable-http",
    connectionTimeoutMs: 2_000,
    requestTimeoutMs: 2_000,
    supportsParallelToolCalls: true,
  }));
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-precheck-readonly-oauth-challenge",
    workspaceDir: "/workspace/streamable-precheck-readonly-oauth-challenge",
  });
  try {
    await runtime.getCatalog();
    fixture.failNextRequest = true;
    await expect(runtime.callTool("streamable", "probe", { attempt: "blip" })).rejects.toThrow(
      "fetch failed",
    );

    fixture.pingInsufficientScope = true;
    await expect(
      runtime.callTool("streamable", "probe", { attempt: "after-scope-challenge" }),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-1:after-scope-challenge" }],
    });

    expect(resolveSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ authorizationChallenge: true }),
    );
    expect(recordSpy).not.toHaveBeenCalled();
    expect(toolCallBearers).toEqual(["Bearer original-token", "Bearer original-token"]);
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.openGetStreams.has("sess-1")).toBe(true);
  } finally {
    resolveSpy.mockRestore();
    recordSpy.mockRestore();
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("does not mark session suspect after InsufficientScopeError on static bearer tool call", async () => {
  const fixture = createStreamableFixture({
    requestInit: { headers: { authorization: "Bearer static-token" } },
  });
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-insufficient-scope-static-bearer",
    workspaceDir: "/workspace/streamable-insufficient-scope-static-bearer",
  });
  try {
    await runtime.getCatalog();
    fixture.toolCallInsufficientScope = true;
    const scopeError = await runtime
      .callTool("streamable", "probe", { attempt: "scope-denied" })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(scopeError).toBeInstanceOf(InsufficientScopeError);

    fixture.toolCallInsufficientScope = false;
    await expect(
      runtime.callTool("streamable", "probe", { attempt: "after-scope" }),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-1:after-scope" }],
    });
    expect(fixture.postPings).toEqual([]);
    expect(fixture.pings).toEqual([]);
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.toolCalls).toEqual([
      { sessionId: "sess-1", attempt: "scope-denied" },
      { sessionId: "sess-1", attempt: "after-scope" },
    ]);
  } finally {
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it.each(["native-oauth", "auth-profile"])(
  "treats probe credential misses as inconclusive and refreshes only outside probe on %s",
  async (mode) => {
    let callerAlive = true;
    let revokeOnNextProbe = false;
    let refreshRound = 0;
    const events: string[] = [];
    const toolCallBearers: Array<string | null> = [];

    let nativeToken: string | undefined = "native-token-1";
    let profileNeedsRefresh = false;
    const makeProfileCredential = (access: string, expires: number) => ({
      type: "oauth" as const,
      provider: "openai",
      access,
      refresh: "refresh-token",
      expires,
    });
    const expireCredentials = () => {
      if (mode === "native-oauth") {
        nativeToken = undefined;
      } else {
        profileNeedsRefresh = true;
        authProfileMocks.credential = makeProfileCredential("profile-token-1", Date.now() + 60_000);
      }
    };

    const fixture = createStreamableFixture({
      fetchWrapper: (baseFetch) => {
        const resourceFetch: FetchLike = async (input, init) => {
          const rawBody = init?.body;
          const body =
            rawBody === undefined || rawBody === null || typeof rawBody === "string"
              ? (rawBody ?? undefined)
              : new TextDecoder().decode(rawBody as ArrayBuffer);
          if (init?.method === "POST" && body) {
            const message = JSON.parse(body) as { method?: string };
            if (message.method === "tools/call") {
              toolCallBearers.push(new Headers(init.headers).get("authorization"));
            }
          }
          return baseFetch(input, body !== undefined ? { ...init, body } : init);
        };
        return mode === "native-oauth"
          ? withMcpOAuthBearer({
              fetchFn: resourceFetch,
              authFetchFn: resourceFetch,
              identity: operatorMcpOAuthIdentity("streamable", "http://mcp.invalid/mcp"),
            })
          : withMcpAuthProfileBearer({
              fetchFn: resourceFetch,
              serverName: "streamable",
              resourceUrl: "http://mcp.invalid/mcp",
              authProfileId: "openai:default",
              cfg: {},
            });
      },
    });

    if (mode === "native-oauth") {
      vi.spyOn(mcpOAuth, "resolveMcpOAuthAccessToken").mockImplementation((async (params: {
        readOnly?: boolean;
      }) => {
        if (params.readOnly === true) {
          events.push("probe-read");
          if (nativeToken === undefined && revokeOnNextProbe) {
            callerAlive = false;
          }
          return nativeToken;
        }
        if (nativeToken === undefined) {
          refreshRound += 1;
          nativeToken = `native-token-${refreshRound + 1}`;
          events.push("refresh");
        }
        return nativeToken;
      }) as typeof mcpOAuth.resolveMcpOAuthAccessToken);
      vi.spyOn(mcpOAuth, "recordMcpOAuthAuthorizationRequired").mockResolvedValue(true);
    } else {
      authProfileMocks.credential = makeProfileCredential("profile-token-1", Date.now() + 600_000);
      authProfileMocks.resolveOAuthAccess
        .mockReset()
        .mockImplementation(async (params, realResolve) => {
          if (params.allowRefresh === false) {
            events.push("probe-read");
            const resolved = await realResolve(params);
            if (!resolved && revokeOnNextProbe) {
              callerAlive = false;
            }
            return resolved;
          }
          if (profileNeedsRefresh) {
            refreshRound += 1;
            profileNeedsRefresh = false;
            const refreshed = makeProfileCredential(
              `profile-token-${refreshRound + 1}`,
              Date.now() + 600_000,
            );
            authProfileMocks.credential = refreshed;
            events.push("refresh");
            return { apiKey: refreshed.access, credential: refreshed };
          }
          return realResolve(params);
        });
    }

    const runtime = createSessionMcpRuntime({
      sessionId: `streamable-probe-credential-miss-${mode}`,
      workspaceDir: `/workspace/streamable-probe-credential-miss-${mode}`,
    });
    const authorityError = new Error(`caller view expired during ${mode} probe`);
    const assertCallerLive = () => {
      if (!callerAlive) {
        throw authorityError;
      }
    };
    try {
      await runtime.getCatalog();
      fixture.failNextRequest = true;
      await expect(
        runtime.callTool("streamable", "probe", { attempt: "seed-blip" }),
      ).rejects.toThrow("fetch failed");
      expect(fixture.postPings).toEqual([]);

      expireCredentials();
      await expect(
        runtime.callTool("streamable", "probe", { attempt: "after-inconclusive" }),
      ).resolves.toMatchObject({
        content: [{ type: "text", text: "sess-1:after-inconclusive" }],
      });
      expect(events).toEqual(["probe-read", "refresh"]);
      expect(fixture.postPings).toEqual([]);
      expect(fixture.pings).toEqual([]);
      expect(fixture.toolCalls).toEqual([{ sessionId: "sess-1", attempt: "after-inconclusive" }]);
      expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
      expect(fixture.openGetStreams.has("sess-1")).toBe(true);
      expect(toolCallBearers.at(-1)).toBe(
        mode === "native-oauth" ? "Bearer native-token-2" : "Bearer profile-token-2",
      );

      await runtime.callTool("streamable", "probe", { attempt: "after-suspect-cleared" });
      expect(fixture.postPings).toEqual([]);
      expect(events).toEqual(["probe-read", "refresh"]);

      fixture.failNextRequest = true;
      await expect(
        runtime.callTool("streamable", "probe", { attempt: "seed-blip-2" }),
      ).rejects.toThrow("fetch failed");
      expireCredentials();
      events.length = 0;
      revokeOnNextProbe = true;
      const toolPostsBefore = fixture.postToolCalls.length;

      await expect(
        runtime.callTool(
          "streamable",
          "probe",
          { attempt: "revoked-caller" },
          {
            assertCurrent: assertCallerLive,
          },
        ),
      ).rejects.toBe(authorityError);

      expect(events).toEqual(["probe-read"]);
      expect(fixture.postPings).toEqual([]);
      expect(fixture.postToolCalls).toHaveLength(toolPostsBefore);
      expect(fixture.toolCalls).not.toContainEqual(
        expect.objectContaining({ attempt: "revoked-caller" }),
      );
      expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
      expect(fixture.openGetStreams.has("sess-1")).toBe(true);

      callerAlive = false;
      await expect(
        runtime.callTool(
          "streamable",
          "probe",
          { attempt: "already-revoked" },
          {
            assertCurrent: assertCallerLive,
          },
        ),
      ).rejects.toBe(authorityError);
      expect(events).toEqual(["probe-read"]);
      expect(fixture.postToolCalls).toHaveLength(toolPostsBefore);
    } finally {
      revokeOnNextProbe = false;
      callerAlive = true;
      await runtime.dispose();
      await runtime.joinCleanup?.();
    }
  },
);
