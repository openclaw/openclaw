import { afterEach, expect, it, vi } from "vitest";
import { createDeferred, nextEventLoopTurn } from "../../test/helpers/promise.js";
import { refreshMcpCatalog } from "./agent-bundle-mcp-recovery.test-support.js";
import { runWithSessionMcpRequestSignal } from "./agent-bundle-mcp-request-context.js";
import { createSessionMcpRuntime } from "./agent-bundle-mcp-runtime.js";
import { OpenClawStreamableHTTPClientTransport } from "./mcp-http-transport.js";

const { resolveTransport } = vi.hoisted(() => ({ resolveTransport: vi.fn() }));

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
  toolAnnotations?: Record<string, unknown>;
  requestTimeoutMs?: number;
}) {
  const capabilities = options?.capabilities ?? {
    tools: { listChanged: true },
    resources: {},
  };
  const toolListMethodNotFound = options?.toolListMethodNotFound === true;
  const activeSessionIds = new Set<string>();
  const openGetStreams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  let nextSessionNumber = 0;
  let toolListArrived = createDeferred<string | undefined>();
  let toolListGate = createDeferred();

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
    toolListRateLimitRetryAfterSeconds: undefined as number | undefined,
    hangToolListSessionId: undefined as string | undefined,
    holdNextToolList: false,
    openGetStreams,
    initializeSessionIds: [] as string[],
    toolCalls: [] as Array<{ sessionId: string | undefined; attempt: string | undefined }>,
    postToolCalls: [] as Array<{ sessionId: string | undefined; attempt: string | undefined }>,
    postToolLists: [] as Array<string | undefined>,
    toolLists: [] as Array<string | undefined>,
    resourceReads: [] as Array<{ sessionId: string | undefined; uri: string | undefined }>,
    restart() {
      activeSessionIds.clear();
      fixture.offline = false;
      // Keep old GET notification streams open without reporting HTTP 404.
    },
    holdPrecheckToolList() {
      fixture.holdNextToolList = true;
      toolListArrived = createDeferred<string | undefined>();
      toolListGate = createDeferred();
      return toolListArrived.promise;
    },
    releaseToolList() {
      toolListGate.resolve();
    },
    fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? "GET";
      const sessionId = new Headers(init?.headers).get("mcp-session-id") ?? undefined;
      if (method === "GET") {
        if (fixture.offline) {
          throw new TypeError("fetch failed");
        }
        if (!sessionId || !activeSessionIds.has(sessionId)) {
          return new Response("Session not found", { status: 404 });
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
      if (message.method === "server/discover") {
        return new Response("Bad Request", { status: 400 });
      }
      if (message.method === "tools/call") {
        fixture.postToolCalls.push({
          sessionId,
          attempt: message.params?.arguments?.attempt,
        });
      } else if (message.method === "tools/list") {
        fixture.postToolLists.push(sessionId);
      }
      if (fixture.offline) {
        throw new TypeError("fetch failed");
      }
      if (message.method === "initialize") {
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
      if (message.method === "tools/list" && fixture.hangToolListSessionId === sessionId) {
        await new Promise<void>((_, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () =>
              reject(
                init.signal?.reason instanceof Error
                  ? init.signal.reason
                  : new Error("tools/list aborted"),
              ),
            { once: true },
          );
        });
      }
      if (message.method === "tools/list" && fixture.holdNextToolList) {
        fixture.holdNextToolList = false;
        toolListArrived.resolve(sessionId);
        await toolListGate.promise;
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
      if (message.method === "tools/list") {
        if (fixture.toolListRateLimitRetryAfterSeconds !== undefined) {
          return new Response("Too Many Requests", {
            status: 429,
            headers: { "retry-after": String(fixture.toolListRateLimitRetryAfterSeconds) },
          });
        }
        fixture.toolLists.push(sessionId);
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
      fetch: fixture.fetch,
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
    // The old notification GET is still held open and has not reported 404 yet.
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
    expect(fixture.postToolLists.filter((id) => id === "sess-1")).toHaveLength(2);
    expect(fixture.toolLists).toEqual(["sess-1", "sess-2"]);
  } finally {
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
  expect(fixture.openGetStreams.size).toBe(0);
});

it("reuses sess-1 after a transient network blip when precheck tools/list succeeds", async () => {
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
    expect(fixture.toolLists).toEqual(["sess-1", "sess-1"]);
    expect(fixture.toolCalls).toEqual([{ sessionId: "sess-1", attempt: "after-blip" }]);
  } finally {
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("treats -32601 ProtocolError from precheck tools/list as a live session without tools capability", async () => {
  const fixture = createStreamableFixture({
    capabilities: { resources: {} },
    toolListMethodNotFound: true,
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
    await expect(runtime.readResource("streamable", "file:///doc.txt")).rejects.toThrow(
      "fetch failed",
    );

    await expect(runtime.readResource("streamable", "file:///doc.txt")).resolves.toMatchObject({
      contents: [{ text: "sess-1:file:///doc.txt" }],
    });
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.toolLists).toEqual(["sess-1", "sess-1"]);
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
    // Precheck failed while down: sess-1 was not retired and its GET stream is still open.
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.openGetStreams.size).toBe(1);
    expect(fixture.postToolLists.filter((id) => id === "sess-1")).toHaveLength(2);

    fixture.restart();
    await expect(
      runtime.callTool("streamable", "probe", { attempt: "after-restart" }),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-2:after-restart" }],
    });
    expect(fixture.initializeSessionIds).toEqual(["sess-1", "sess-2"]);
    expect(fixture.toolCalls).toEqual([{ sessionId: "sess-2", attempt: "after-restart" }]);
    expect(fixture.postToolLists.filter((id) => id === "sess-1")).toHaveLength(3);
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

    const precheckArrived = fixture.holdPrecheckToolList();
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
    expect(fixture.postToolLists.filter((id) => id === "sess-1")).toHaveLength(2);

    fixture.releaseToolList();
    await expect(call2).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-2:caller-2" }],
    });
    expect(fixture.initializeSessionIds).toEqual(["sess-1", "sess-2"]);
    expect(fixture.postToolLists.filter((id) => id === "sess-1")).toHaveLength(2);
    expect(fixture.toolCalls).toEqual([{ sessionId: "sess-2", attempt: "caller-2" }]);
  } finally {
    fixture.releaseToolList();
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
    await expect(runtime.readResource("streamable", "file:///a")).rejects.toThrow("fetch failed");
    fixture.restart();

    await expect(runtime.readResource("streamable", "file:///a")).resolves.toMatchObject({
      contents: [{ text: "sess-2:file:///a" }],
    });
    expect(fixture.initializeSessionIds).toEqual(["sess-1", "sess-2"]);
    expect(fixture.resourceReads).toEqual([{ sessionId: "sess-2", uri: "file:///a" }]);
    expect(fixture.postToolLists.filter((id) => id === "sess-1")).toHaveLength(2);
  } finally {
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});

it("honors shared catalog rate-limit backoff when suspect precheck gets HTTP 429", async () => {
  const fixture = createStreamableFixture();
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-precheck-rate-limit",
    workspaceDir: "/workspace/streamable-precheck-rate-limit",
  });
  try {
    await runtime.getCatalog();
    fixture.failNextRequest = true;
    await expect(runtime.callTool("streamable", "probe", { attempt: "trigger" })).rejects.toThrow(
      "fetch failed",
    );

    fixture.toolListRateLimitRetryAfterSeconds = 30;
    await expect(
      runtime.callTool("streamable", "probe", { attempt: "rate-limited" }),
    ).rejects.toThrow("HTTP 429");
    // 429 precheck kept sess-1 alive (not retired, not re-initialized) and sent no tool call.
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
    expect(fixture.openGetStreams.size).toBe(1);
    expect(fixture.postToolLists.filter((id) => id === "sess-1")).toHaveLength(2);
    expect(fixture.postToolCalls).toEqual([{ sessionId: "sess-1", attempt: "trigger" }]);

    // The following call must respect shared catalog backoff without new POSTs.
    await expect(
      runtime.callTool("streamable", "probe", { attempt: "still-rate-limited" }),
    ).rejects.toThrow("HTTP 429");
    expect(fixture.postToolLists.filter((id) => id === "sess-1")).toHaveLength(2);
    expect(fixture.postToolCalls).toEqual([{ sessionId: "sess-1", attempt: "trigger" }]);
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);
  } finally {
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
    // Precheck tools/list succeeded before attempts 2 and 3 without resetting serverBackoff.
    expect(fixture.toolLists).toEqual(["sess-1", "sess-1", "sess-1"]);
    expect(fixture.toolCalls).toHaveLength(3);
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);

    await expect(
      runtime.callTool("streamable", "probe", { attempt: "cooldown-blocked" }),
    ).rejects.toThrow("paused after repeated tool failures");
    expect(fixture.toolCalls).toHaveLength(3);
    expect(fixture.postToolLists.filter((id) => id === "sess-1")).toHaveLength(3);
  } finally {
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
    expect(fixture.toolLists).toEqual(["sess-1", "sess-1"]);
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
        runtime.readResource("streamable", "file:///ignored", { failureBackoff: "ignore" }),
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

it("recycles a suspect session after repeated precheck timeouts reach the failure threshold", async ({
  signal,
}) => {
  const fixture = createStreamableFixture({ requestTimeoutMs: 40 });
  const runtime = createSessionMcpRuntime({
    sessionId: "streamable-precheck-timeout-recycle",
    workspaceDir: "/workspace/streamable-precheck-timeout-recycle",
  });
  try {
    await runtime.getCatalog();
    fixture.failNextRequest = true;
    await expect(runtime.callTool("streamable", "probe", { attempt: "blip" })).rejects.toThrow(
      "fetch failed",
    );

    // sess-1 now hangs on tools/list while a replacement session responds normally.
    fixture.hangToolListSessionId = "sess-1";
    await expect(runtime.callTool("streamable", "probe", { attempt: "timeout-2" })).rejects.toThrow(
      /timed out/i,
    );
    expect(fixture.initializeSessionIds).toEqual(["sess-1"]);

    await expect(runtime.callTool("streamable", "probe", { attempt: "timeout-3" })).rejects.toThrow(
      /timed out/i,
    );

    // The 3rd cumulative failure recycled sess-1, so background catalog recovery connects sess-2.
    await refreshMcpCatalog(runtime, signal);
    await expect(
      runtime.callTool("streamable", "probe", { attempt: "recovered" }),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "sess-2:recovered" }],
    });
    expect(fixture.initializeSessionIds).toEqual(["sess-1", "sess-2"]);
    expect(fixture.toolCalls).toEqual([{ sessionId: "sess-2", attempt: "recovered" }]);
  } finally {
    await runtime.dispose();
    await runtime.joinCleanup?.();
  }
});
