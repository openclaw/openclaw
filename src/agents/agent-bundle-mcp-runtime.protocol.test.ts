import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import {
  CLIENT_CAPABILITIES_META_KEY,
  SdkErrorCode,
  type ClientCapabilities,
} from "@modelcontextprotocol/client";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, inputRequired, McpServer } from "@modelcontextprotocol/server";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { readRequestText, respondJson } from "../../test/helpers/gateway-integration-fixtures.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { runWithDiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import {
  captureMcpTrace,
  registerDiagnosticTracePropagationBridge,
} from "../infra/diagnostic-trace-propagation.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { materializeBundleMcpToolsForRun } from "./agent-bundle-mcp-materialize.js";
import { runWithSessionMcpRequestSignal } from "./agent-bundle-mcp-request-context.js";
import { createSessionMcpRuntime } from "./agent-bundle-mcp-runtime.js";
import { runWithMcpElicitationHandler } from "./mcp-client-elicitation.js";
import { followMcpTask } from "./mcp-task-background.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const task of cleanup.splice(0).toReversed()) {
    await task();
  }
});

async function connect(
  handle: http.RequestListener,
  route = "/mcp",
  headers?: Record<string, string>,
  shareTrace = false,
) {
  const listener = await reserveTestPortListener({
    offsets: [0],
    createListener: () => http.createServer(handle),
  });
  const runtime = createSessionMcpRuntime({
    sessionId: "mcp-protocol-" + listener.claim.port,
    workspaceDir: tempDirs.make("mcp-protocol-"),
    cfg: {
      plugins: { enabled: false },
      mcp: {
        apps: { enabled: true },
        ...(shareTrace
          ? { traceContextTargets: { fixture: `http://127.0.0.1:${listener.claim.port}` } }
          : {}),
        servers: {
          fixture: {
            transport: "streamable-http",
            url: `http://127.0.0.1:${listener.claim.port}${route}`,
            headers,
            connectionTimeoutMs: 2_000,
          },
        },
      },
    },
  });
  cleanup.push(async () => {
    listener.listener.closeAllConnections();
    await listener.releaseListener();
    await listener.claim.release();
  });
  cleanup.push(async () => {
    await runtime.dispose();
    assert(runtime.joinCleanup);
    await runtime.joinCleanup();
  });
  return runtime;
}

it("traces each SDK input round under the tool and validates only the last reply", async () => {
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: "rounds", version: "1.0.0" });
      server.registerTool("count", { outputSchema: z.object({ count: z.number() }) }, async () => ({
        content: [],
        structuredContent: { count: 1 },
      }));
      return server;
    },
    { legacy: "reject" },
  );
  cleanup.push(() => handler.close());
  const trace = { traceId: "1".repeat(32), spanId: "2".repeat(16) };
  const parents: Array<string | null> = [];
  const spans: string[] = [];
  const outcomes: unknown[] = [];
  const finishedBeforeSend: number[] = [];
  const serve = toNodeHandler({
    async fetch(request, options) {
      if (request.headers.get("mcp-method") !== "tools/call") {
        return handler.fetch(request, options);
      }
      const { id } = (await request.json()) as { id: number };
      parents.push(request.headers.get("traceparent"));
      finishedBeforeSend.push(outcomes.length);
      const result =
        parents.length < 3
          ? inputRequired({ requestState: "next-" + parents.length })
          : { resultType: "complete", content: [], structuredContent: { count: "invalid" } };
      return Response.json({ jsonrpc: "2.0", id, result });
    },
  });
  const runtime = await connect(
    (request, response) => void serve(request, response),
    "/mcp",
    undefined,
    true,
  );
  await runtime.getCatalog();
  onTestFinished(
    registerDiagnosticTracePropagationBridge({
      resolveTraceContext: (active) => ({ ...active, traceFlags: "01", exportEligible: true }),
      startMcpRequest: (child, request) => {
        expect(request).toMatchObject({ method: "tools/call", toolName: "count" });
        expect(child.parentSpanId).toBe(trace.spanId);
        spans.push("00-" + child.traceId + "-" + child.spanId + "-01");
        return (failure) => {
          outcomes.push(failure);
        };
      },
    }),
  );
  await expect(
    runWithDiagnosticTraceContext(trace, () => runtime.callTool("fixture", "count", {})),
  ).rejects.toThrow("does not match the tool's output schema");
  expect(parents).toHaveLength(3);
  expect(new Set(parents).size).toBe(3);
  expect(parents).toEqual(spans);
  expect(finishedBeforeSend).toEqual([0, 1, 2]);
  expect(outcomes).toEqual([undefined, undefined, { type: "_OTHER" }]);
});

it("preserves server denials and allowed calls on a 2026-07-28 server", async () => {
  let questions = 0;
  const changed: string[] = [];
  const legs: string[] = [];
  const confirmation = inputRequired({
    inputRequests: {
      approval: inputRequired.elicit({
        message: "Allow the change?",
        requestedSchema: { type: "object", properties: {} },
      }),
    },
  });
  let discoveryCapabilities: ClientCapabilities | undefined;
  let parameterHeader = "Id";
  let rejectListing = false;
  let renamedCalls = 0;
  let hanging = false;
  let cancelled = false;
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: "modern-fixture", version: "1.0.0" });
      server.registerTool(
        "change",
        { inputSchema: z.object({ id: z.string().meta({ "x-mcp-header": parameterHeader }) }) },
        async ({ id }, context) => {
          if (id === "protected") {
            const answer = context.mcpReq.inputResponses?.approval;
            if (
              !server.server.getClientCapabilities()?.elicitation?.form ||
              (answer && !z.object({ action: z.literal("accept") }).safeParse(answer).success)
            ) {
              return { isError: true, content: [{ type: "text", text: "Confirmation required." }] };
            }
            if (!answer) {
              return confirmation;
            }
          }
          changed.push(id);
          return { content: [{ type: "text", text: id }] };
        },
      );
      server.registerTool("ping", {}, async () => ({ content: [] }));
      server.registerTool("hang", {}, (context) => {
        hanging = true;
        context.mcpReq.signal.addEventListener("abort", () => (cancelled = true));
        return new Promise(() => {});
      });
      return server;
    },
    { legacy: "reject" },
  );
  cleanup.push(() => handler.close());
  const serve = toNodeHandler({
    async fetch(request, options) {
      if (request.headers.get("mcp-method") === "server/discover") {
        const message = (await request.clone().json()) as {
          params: { _meta: Record<string, ClientCapabilities> };
        };
        discoveryCapabilities = message.params._meta[CLIENT_CAPABILITIES_META_KEY];
      }
      if (rejectListing && request.headers.get("mcp-method") === "tools/list") {
        const { id } = (await request.json()) as { id: number };
        return Response.json({
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: "Listing unavailable" },
        });
      }
      if (
        [request.headers.get("mcp-param-id"), request.headers.get("mcp-param-newid")].includes(
          "new-header",
        )
      ) {
        renamedCalls++;
      }
      const toolId = request.headers.get("mcp-param-id");
      if (toolId === "unsolicited" || toolId === "late-input" || toolId === "deferred") {
        const { id, params } = (await request.json()) as {
          id: number;
          params: { requestState?: string; inputResponses?: unknown };
        };
        legs.push(
          [toolId, params.requestState, params.inputResponses && "answered"]
            .filter(Boolean)
            .join("/"),
        );
        const pending = toolId !== "unsolicited" && params.requestState !== "pending";
        const result = pending
          ? inputRequired({ requestState: "pending" })
          : toolId === "deferred"
            ? { resultType: "complete", content: [{ type: "text", text: "deferred" }] }
            : confirmation;
        return Response.json({ jsonrpc: "2.0", id, result });
      }
      if (request.headers.get("mcp-param-id") !== "extended") {
        return handler.fetch(request, options);
      }
      const { id } = (await request.json()) as { id: number };
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          resultType: "complete",
          content: [{ type: "text", text: "ok", "fixture/extension": true }],
        },
      });
    },
  });
  const runtime = await connect((request, response) => void serve(request, response));

  await runWithMcpElicitationHandler(
    async () => {
      questions++;
      return { action: "accept", content: {} };
    },
    async () => {
      await expect(
        runtime.callTool(
          "fixture",
          "change",
          { id: "protected" },
          {
            _meta: { [CLIENT_CAPABILITIES_META_KEY]: { elicitation: { form: {} } } },
          },
        ),
      ).resolves.toMatchObject({
        isError: true,
        content: [{ type: "text", text: "Confirmation required." }],
      });
      for (const id of ["unsolicited", "unsolicited", "late-input"]) {
        await expect(runtime.callTool("fixture", "change", { id })).rejects.toMatchObject({
          code: SdkErrorCode.UnsupportedResultType,
        });
      }
      await expect(
        runtime.callTool("fixture", "change", { id: "deferred" }),
      ).resolves.toMatchObject({
        content: [{ type: "text", text: "deferred" }],
      });
      await expect(runtime.callTool("fixture", "change", { id: "allowed" })).resolves.toMatchObject(
        {
          content: [{ type: "text", text: "allowed" }],
        },
      );
    },
  );
  expect(discoveryCapabilities).toEqual({
    extensions: {
      "io.modelcontextprotocol/tasks": {},
      "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
    },
  });
  expect(questions).toBe(0);
  expect(legs).toEqual([
    "unsolicited",
    "unsolicited",
    "late-input",
    "late-input/pending",
    "deferred",
    "deferred/pending",
  ]);
  for (let attempt = 0; attempt < 3; attempt++) {
    await expect(runtime.callTool("fixture", "change", { id: "extended" })).rejects.toMatchObject({
      code: "MCP_SDK_RESULT_UNREPRESENTABLE",
      method: "tools/call",
    });
  }

  const abort = new AbortController();
  const call = runWithSessionMcpRequestSignal(abort.signal, () =>
    runtime.callTool("fixture", "hang", {}),
  );
  const rejected = expect(call).rejects.toThrow("stop");
  await expect.poll(() => hanging).toBe(true);
  abort.abort(new Error("stop"));
  await rejected;
  await expect.poll(() => cancelled).toBe(true);

  parameterHeader = "NewId";
  const change = () => runtime.callTool("fixture", "change", { id: "new-header" });
  await expect(change()).rejects.toMatchObject({ code: -32020 });
  rejectListing = true;
  await expect(change()).rejects.toThrow("waiting for its updated input schema");
  await expect(runtime.callTool("fixture", "ping", {})).resolves.toMatchObject({ content: [] });
  expect(renamedCalls).toBe(1);
  rejectListing = false;
  handler.notify.toolsChanged();
  await expect.poll(() => runtime.peekCatalog()).toBeNull();
  await expect(change()).resolves.toMatchObject({
    content: [{ type: "text", text: "new-header" }],
  });
  expect(changed).toEqual(["allowed", "new-header"]);
});

async function connectTaskServer(seen: string[], expireFirstPoll = false) {
  let polls = 0;
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: "task-fixture", version: "1.0.0" });
      server.registerTool(
        "invalid-output",
        { outputSchema: z.object({ count: z.number() }) },
        async () => ({ content: [], structuredContent: { count: 1 } }),
      );
      for (const name of ["finishes", "endless", "silent", "asks", "refuses", "ordinary"]) {
        server.registerTool(name, {}, async () => ({ content: [] }));
      }
      return server;
    },
    { legacy: "reject" },
  );
  cleanup.push(() => handler.close());
  const serve = toNodeHandler({
    async fetch(request, options) {
      const method = request.headers.get("mcp-method");
      const target = request.headers.get("mcp-name");
      if (method !== "tools/call" && !method?.startsWith("tasks/")) {
        return handler.fetch(request, options);
      }
      seen.push(`${method} ${target}`);
      const { id } = (await request.json()) as { id: number };
      const task = { taskId: target, status: "working", pollIntervalMs: 1 };
      if (method === "tasks/get") {
        polls++;
      }
      if (method === "tasks/get" && expireFirstPoll && polls === 1) {
        return new Response("Session not found", {
          status: 404,
          headers: { "mcp-session-id": "expired-fixture" },
        });
      }
      if (
        method === "tasks/get" &&
        target === "invalid-output" &&
        (polls === 2 || seen.includes("tasks/cancel invalid-output"))
      ) {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            ...task,
            resultType: "complete",
            status: "completed",
            result: { content: [], structuredContent: { count: "not-a-number" } },
          },
        });
      }
      if (method === "tasks/get" && target === "refuses") {
        return new Response("no access", { status: 403 });
      }
      if (method === "tasks/cancel" && target === "silent") {
        return await new Promise<Response>(() => {});
      }
      const cancelled = seen.includes(`tasks/cancel ${target}`);
      const outcome =
        method === "tools/call"
          ? target === "ordinary"
            ? { content: [] }
            : {
                ...task,
                resultType: "task",
                status: target === "finishes" ? "completed" : "working",
              }
          : target === "finishes"
            ? {
                ...task,
                status: "completed",
                result: { content: [{ type: "text", text: "done" }] },
              }
            : target === "asks" && !cancelled
              ? {
                  ...task,
                  status: "input_required",
                  inputRequests: { name: { method: "elicitation/create" } },
                }
              : { ...task, status: cancelled ? "cancelled" : "working" };
      return Response.json({ jsonrpc: "2.0", id, result: { resultType: "complete", ...outcome } });
    },
  });
  return await connect((request, response) => void serve(request, response));
}

it.each([false, true])(
  "keeps the tool parent for detached polls across session recovery (expired: %s)",
  async (expired) => {
    const seen: string[] = [];
    const runtime = await connectTaskServer(seen, expired);
    await runtime.getCatalog();
    const trace = { traceId: "1".repeat(32), spanId: "2".repeat(16) };
    const spans: [string, string | undefined][] = [];
    const legacy: boolean[] = [];
    const owners: object[] = [];
    onTestFinished(
      registerDiagnosticTracePropagationBridge({
        resolveTraceContext: (active) => ({ ...active, traceFlags: "01", exportEligible: true }),
        startMcpRequest: (child, request, owner) => {
          owners.push(owner);
          legacy.push(Boolean(captureMcpTrace(false)));
          spans.push([request.method, child.parentSpanId]);
          return () => {};
        },
      }),
    );
    await expect(
      runWithDiagnosticTraceContext(trace, () =>
        runtime.callTool(
          "fixture",
          "finishes",
          {},
          {
            followTask: (task) =>
              followMcpTask({ sessionKey: "agent:main:chat", agentId: "main" }, task, {
                serverName: "fixture",
                toolName: "finishes",
                label: "fixture: finishes",
                waits: false,
                acquireLease: () => () => {},
              }),
          },
        ),
      ),
    ).resolves.toMatchObject({ content: [{ type: "text", text: "done" }] });
    const recovery = expired
      ? ["server/discover", "subscriptions/listen", "tools/list", "tasks/get"]
      : [];
    expect(seen).toEqual([
      "tools/call finishes",
      "tasks/get finishes",
      ...(expired ? ["tasks/get finishes"] : []),
    ]);
    expect(spans).toEqual(
      ["tools/call", "tasks/get", ...recovery].map((method) => [method, trace.spanId]),
    );
    expect(legacy).toEqual([true, false, ...recovery.map(() => false)]);
    for (const [index, owner] of owners.entries()) {
      expect(owner, spans[index]?.[0]).toBe(owners[0]);
    }
  },
);

it.each(["settle", "cancel"] as const)(
  "reports invalid completed task output only on the terminal poll span (%s)",
  async (action) => {
    const seen: string[] = [];
    const runtime = await connectTaskServer(seen);
    await runtime.getCatalog();
    const ended: [string, unknown][] = [];
    onTestFinished(
      registerDiagnosticTracePropagationBridge({
        resolveTraceContext: () => undefined,
        startMcpRequest: (_, request) => (failure) => {
          ended.push([request.method, failure]);
        },
      }),
    );
    const trace = { traceId: "1".repeat(32), spanId: "2".repeat(16) };
    const call = runWithDiagnosticTraceContext(trace, () =>
      runtime.callTool(
        "fixture",
        "invalid-output",
        {},
        action === "cancel"
          ? {
              followTask: async (task) => {
                expect(await task.cancel()).toBeUndefined();
                return { content: [] };
              },
            }
          : undefined,
      ),
    );
    if (action === "cancel") {
      await expect(call).resolves.toMatchObject({ content: [] });
    } else {
      await expect(call).rejects.toThrow("does not match the tool's output schema");
    }
    expect(ended).toEqual([
      ["tools/call", undefined],
      [action === "cancel" ? "tasks/cancel" : "tasks/get", undefined],
      ["tasks/get", { type: "_OTHER" }],
    ]);
  },
);

it("follows a call the server turns into a task and cancels it when the caller stops", async () => {
  const seen: string[] = [];
  const runtime = await connectTaskServer(seen);

  await expect(runtime.callTool("fixture", "finishes", {})).resolves.toMatchObject({
    content: [{ type: "text", text: "done" }],
  });
  await expect(runtime.callTool("fixture", "asks", {})).rejects.toMatchObject({
    code: SdkErrorCode.UnsupportedResultType,
  });
  await expect(runtime.callTool("fixture", "refuses", {})).rejects.toThrow(/lost track/);
  await expect(runtime.callTool("fixture", "ordinary", {})).resolves.toMatchObject({ content: [] });
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(Math.min(ms, 50)));
  for (const tool of ["endless", "silent"]) {
    const abort = new AbortController();
    const stopped = expect(
      runWithSessionMcpRequestSignal(abort.signal, () => runtime.callTool("fixture", tool, {})),
    ).rejects.toThrow();
    await expect.poll(() => seen).toContain(`tasks/get ${tool}`);
    abort.abort(new Error("stop"));
    await stopped;
  }
  expect(seen.filter((entry) => !entry.startsWith("tasks/get"))).toEqual([
    "tools/call finishes",
    "tools/call asks",
    "tasks/cancel asks",
    "tools/call refuses",
    "tools/call ordinary",
    "tools/call endless",
    "tasks/cancel endless",
    "tools/call silent",
    "tasks/cancel silent",
  ]);
}, 20_000);

it("keeps a personal server's job in the turn and stops asking when the requester changes", async () => {
  const seen: string[] = [];
  const runtime = await connectTaskServer(seen);
  let current = true;
  const view = await materializeBundleMcpToolsForRun({
    runtime: Object.assign(Object.create(runtime) as typeof runtime, {
      isRequesterScopedServer: () => true,
    }),
    assertRequesterCurrent: () => {
      if (!current) {
        throw new Error("requester changed");
      }
    },
    followTask: (...task) =>
      followMcpTask({ sessionKey: "agent:main:chat", agentId: "main", backgroundMs: 1 }, ...task),
  });
  const polls = () => seen.filter((entry) => entry === "tasks/get endless").length;
  const call = view.tools.find((tool) => tool.name.endsWith("endless"))!.execute("call", {});
  const refused = expect(call).rejects.toThrow("requester changed");
  await expect.poll(polls, { timeout: 5_000 }).toBeGreaterThan(0);
  current = false;
  await refused;
  const asked = polls();
  await new Promise((resolve) => {
    setTimeout(resolve, 700);
  });
  expect(polls()).toBe(asked);
  await view.dispose();
});

it("hears tool changes after the 2026-07-28 change stream drops", async () => {
  let added = false;
  const handler = createMcpHandler(
    () => {
      const server = new McpServer(
        { name: "modern-fixture", version: "1.0.0" },
        { capabilities: { tools: { listChanged: true } } },
      );
      server.registerTool("ping", {}, async () => ({ content: [] }));
      if (added) {
        server.registerTool("added", {}, async () => ({ content: [] }));
      }
      return server;
    },
    { legacy: "reject" },
  );
  cleanup.push(() => handler.close());
  const serve = toNodeHandler(handler);
  const streams: http.ServerResponse[] = [];
  const runtime = await connect((request, response) => {
    if (request.headers["mcp-method"] === "subscriptions/listen") {
      streams.push(response);
    }
    void serve(request, response);
  });
  const names = async () => (await runtime.getCatalog()).tools.map((tool) => tool.toolName);

  expect(await names()).toEqual(["ping"]);
  streams[0]!.destroy();
  await expect
    .poll(async () => {
      await names();
      return streams.length;
    })
    .toBe(2);
  added = true;
  handler.notify.toolsChanged();
  await expect.poll(names).toEqual(["added", "ping"]);
});

it.each([false, true])(
  "keeps refusals terminal (registered credentials: %s)",
  async (registered) => {
    const methods: string[] = [];
    const authorization = "Bearer fixture/+value";
    const cookie = randomUUID();
    const [routeValue, tenantValue, headerValue] = [randomUUID(), randomUUID(), randomUUID()];
    if (registered) {
      for (const value of [routeValue, tenantValue, headerValue]) {
        registerSecretValueForRedaction(value);
      }
    }
    const ordinary = "assertion failed: HTTP 401; retry in 10 seconds; mcp sse documents 42";
    const handle: http.RequestListener = (request, response) => {
      void (async () => {
        const { id, method } = JSON.parse(await readRequestText(request)) as {
          id: number;
          method: string;
        };
        methods.push(method);
        const details = [
          routeValue,
          tenantValue,
          headerValue,
          "1",
          encodeURIComponent(authorization),
          encodeURIComponent(encodeURIComponent(authorization)),
          Buffer.from(authorization).toString("base64"),
          cookie,
        ];
        respondJson(response, {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32022,
            message: `No mutually supported version: ${ordinary}; ${details.join("; ")}`,
            data: { supported: ["2027-01-01"], requested: "2026-07-28" },
          },
        });
      })().catch(() => response.destroy());
    };
    const runtime = await connect(
      handle,
      `/mcp/sse/documents/${routeValue}?version=1&tenant=${tenantValue}`,
      {
        Authorization: authorization,
        Cookie: `first=ordinary-cookie; session="${cookie}"`,
        "X-Route": `  ${headerValue}  `,
        "X-Count": "42",
        "X-Api-Key": "1",
      },
    );
    const catalog = await runtime.getCatalog();
    const identifiers = registered ? ["***", "***", "***"] : [routeValue, tenantValue, headerValue];
    expect(catalog.diagnostics?.[0]?.message).toContain(
      `No mutually supported version: ${ordinary}; ${identifiers.join("; ")}; ***; ***; ***; ***; ***`,
    );
    expect(methods).toEqual(["server/discover"]);
  },
);

it.each([
  ["an HTTP 500", 500],
  ["an empty HTTP 202", 202],
  ["silence", 0],
  ["an unknown method error", -32601],
])("keeps an older server that answers the probe with %s", async (_answer, status) => {
  const methods: string[] = [];
  let legacyCapabilities: ClientCapabilities | undefined;
  const runtime = await connect((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += String(chunk)));
    request.on("end", () => {
      if (request.method !== "POST") {
        response.writeHead(405).end();
        return;
      }
      const message = JSON.parse(body) as {
        id?: number;
        method: string;
        params?: { protocolVersion?: string; capabilities?: ClientCapabilities };
      };
      methods.push(message.method);
      if (message.method === "initialize") {
        legacyCapabilities = message.params?.capabilities;
      }
      if (message.method === "server/discover") {
        if (status < 0) {
          const error = { code: status, message: "Method not found" };
          respondJson(response, { jsonrpc: "2.0", id: message.id, error });
        } else if (status) {
          response.writeHead(status).end();
        }
        return;
      }
      if (message.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      const result =
        message.method === "initialize"
          ? {
              protocolVersion: message.params?.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "old-fixture", version: "1.0.0" },
            }
          : message.method === "tools/list"
            ? { tools: [{ name: "ping", inputSchema: { type: "object" } }] }
            : {
                resultType: "task",
                taskId: "unasked",
                status: "working",
                content: [{ type: "text", text: "pong" }],
              };
      respondJson(response, { jsonrpc: "2.0", id: message.id, result });
    });
  });

  await expect(runtime.callTool("fixture", "ping", {})).resolves.toMatchObject({
    content: [{ type: "text", text: "pong" }],
  });
  expect(methods.slice(0, 2)).toEqual(["server/discover", "initialize"]);
  expect(legacyCapabilities?.elicitation).toEqual({ form: {}, url: {} });
  expect(legacyCapabilities?.extensions).not.toHaveProperty("io.modelcontextprotocol/tasks");
});
