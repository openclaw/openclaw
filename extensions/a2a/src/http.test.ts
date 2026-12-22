import { EventEmitter } from "node:events";
import fs from "node:fs";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { VERSION } from "openclaw/plugin-sdk/cli-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { resetPluginRuntimeStateForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { getRuntimeConfig } from "openclaw/plugin-sdk/runtime-config-snapshot";
import {
  createMockIncomingRequest,
  createMockServerResponse,
  postRawWebhook,
  withEnv,
  withServer,
  withStateDirEnv,
} from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveA2aChannelAccount } from "./accounts.js";
import { a2aChannelPlugin } from "./channel.js";
import { createA2aGatewayFixture } from "./gateway.test-support.js";
import type { dispatchA2aInbound } from "./inbound.js";
import { getA2aChannelRuntime } from "./runtime.js";
import type { A2aTaskStore } from "./task-store.js";
import { createTerminalStoreFixture } from "./task-store.test-support.js";
import type { A2aChannelConfig } from "./types.js";

type HttpReply = { status: number; json(): Promise<unknown>; text(): Promise<string> };
async function expectReply(reply: HttpReply | Promise<HttpReply>, expected: object, status = 200) {
  const response = await reply;
  expect(response.status).toBe(status);
  await expect(response.json()).resolves.toMatchObject(expected);
  return response;
}

function taskRequest(id: string, requestId = "task", method = "GetTask") {
  return rpc(method, { id }, requestId);
}

const taskResult = (task: unknown) => ({ result: { task } });
const rpcError = (code: number, message?: unknown) => ({
  error: { code, ...(message === undefined ? {} : { message }) },
});
const rpc = (method: string, params?: unknown, id: string | number | null = "bad") => ({
  jsonrpc: "2.0",
  id,
  method,
  ...(params === undefined ? {} : { params }),
});
const rpcFailure = (id: string | null, code: number, message: unknown) => ({
  jsonrpc: "2.0",
  id,
  ...rpcError(code, message),
});
const wireHeaders = { "content-type": "application/json", authorization: "Bearer alpha-secret" };

vi.mock("node:timers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:timers")>();
  return {
    ...actual,
    setTimeout: ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
      globalThis.setTimeout(callback, delay, ...args)) as typeof actual.setTimeout,
    clearTimeout: ((timer: ReturnType<typeof globalThis.setTimeout> | undefined) =>
      globalThis.clearTimeout(timer)) as typeof actual.clearTimeout,
  };
});

const { createdStores, dispatchers } = vi.hoisted(() => ({
  createdStores: [] as A2aTaskStore[],
  dispatchers: new WeakMap<
    A2aTaskStore,
    (message: Parameters<typeof dispatchA2aInbound>[0]) => Promise<void>
  >(),
}));
vi.mock("./task-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./task-store.js")>();
  return {
    ...actual,
    A2aTaskStore: class extends actual.A2aTaskStore {
      constructor(...args: ConstructorParameters<typeof actual.A2aTaskStore>) {
        super(...args);
        createdStores.push(this);
      }
    },
  };
});
vi.mock("./inbound.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./inbound.js")>()),
  dispatchA2aInbound: async (message: Parameters<typeof dispatchA2aInbound>[0]) =>
    dispatchers.get(message.store)?.(message),
}));
const activeAccounts: Array<{ controller: AbortController; lifecycle: Promise<unknown> }> = [];

afterEach(async () => {
  for (const { controller, lifecycle } of activeAccounts.splice(0)) {
    controller.abort();
    await lifecycle;
  }
  resetPluginRuntimeStateForTest();
  vi.restoreAllMocks();
});

async function startHttpHarness(options?: {
  terminalStore?: ReturnType<typeof createTerminalStoreFixture>;
  config?: OpenClawConfig;
  a2aConfig?: Partial<A2aChannelConfig>;
  onDispatch?: (message: Parameters<typeof dispatchA2aInbound>[0]) => Promise<void>;
}) {
  const { registry, controller, ctx } = createA2aGatewayFixture({
    cfg: options?.config ?? {},
    version: VERSION,
    terminalStore: options?.terminalStore,
    config: {
      peers: { alpha: { token: "alpha-secret" }, beta: { token: "beta-secret" } },
      ...options?.a2aConfig,
    },
  });
  const runtime = getA2aChannelRuntime();
  runtime.config.current = () => options?.config ?? {};
  const lifecycle = Promise.resolve(a2aChannelPlugin.gateway!.startAccount!(ctx));
  activeAccounts.push({ controller, lifecycle });
  await vi.waitFor(() =>
    expect(registry.httpRoutes.some((route) => route.path === "/a2a/v1")).toBe(true),
  );
  const taskStore = createdStores.pop();
  const handler = registry.httpRoutes.find((route) => route.path === "/a2a/v1")?.handler;
  if (!taskStore || !handler) {
    throw new Error("A2A account did not register its HTTP route");
  }
  const onDispatch = vi.fn<typeof dispatchA2aInbound>(
    options?.onDispatch ??
      (async (message) => {
        await taskStore.complete(message.taskId, `echo: ${message.text}`);
      }),
  );
  dispatchers.set(taskStore, onDispatch);
  const baseUrl = "http://gateway.example.test";

  const dispatchRequest = async (dispatch: {
    method: "GET" | "POST";
    endpoint: string;
    body?: string;
    token?: string | null;
    headers?: Record<string, string>;
    socket?: { remoteAddress?: string; encrypted?: boolean };
  }) => {
    const request = createMockIncomingRequest(dispatch.body === undefined ? [] : [dispatch.body]);
    request.method = dispatch.method;
    request.url = dispatch.endpoint;
    request.headers = {
      host: "gateway.example.test",
      ...(dispatch.body === undefined
        ? {}
        : {
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(dispatch.body)),
          }),
      ...(dispatch.token ? { authorization: `Bearer ${dispatch.token}` } : {}),
      ...dispatch.headers,
    };
    Object.defineProperty(request.socket, "remoteAddress", {
      value: dispatch.socket?.remoteAddress ?? "127.0.0.1",
    });
    if (dispatch.socket?.encrypted) {
      Object.defineProperty(request.socket, "encrypted", { value: true });
    }

    const response = createMockServerResponse();
    const events = new EventEmitter();
    response.once = events.once.bind(events) as ServerResponse["once"];
    const originalEnd = response.end.bind(response);
    response.end = ((body?: string) => {
      originalEnd(body);
      events.emit("finish");
      return response;
    }) as ServerResponse["end"];
    await handler(request, response);

    return {
      status: response.statusCode,
      json: async (): Promise<unknown> => JSON.parse(response.body ?? ""),
      text: async () => response.body ?? "",
    };
  };

  return {
    baseUrl,
    stop: async () => {
      controller.abort();
      await lifecycle;
    },
    taskStore,
    handler,
    runtime,
    onDispatch,
    get: (
      endpoint: string,
      dispatch?: Pick<Parameters<typeof dispatchRequest>[0], "headers" | "socket">,
    ) => dispatchRequest({ method: "GET", endpoint, ...dispatch }),
    post: (body: unknown, token: string | null = "alpha-secret") =>
      dispatchRequest({
        method: "POST",
        endpoint: "/a2a/v1",
        body: typeof body === "string" ? body : JSON.stringify(body),
        token,
      }),
  };
}

async function workingTask(harness: Awaited<ReturnType<typeof startHttpHarness>>) {
  const response = await harness.post(sendRequest({ returnImmediately: true }));
  const { result } = (await response.json()) as { result: { task: { id: string } } };
  return result.task.id;
}

function sendRequest({
  id = "send-1",
  text = "hello",
  returnImmediately,
  ...message
}: {
  id?: string | number;
  taskId?: string;
  contextId?: string;
  messageId?: string;
  text?: string;
  returnImmediately?: boolean;
} = {}) {
  return rpc(
    "SendMessage",
    {
      message: { ...message, role: "ROLE_USER", parts: [{ text }] },
      ...(returnImmediately ? { configuration: { returnImmediately: true } } : {}),
    },
    id,
  );
}

it("serves the same retained terminal task only to its owner after an account restarts", async () => {
  const terminalStore = createTerminalStoreFixture();
  const first = await startHttpHarness({ terminalStore });
  const sent = await first.post(
    sendRequest({ messageId: "restart-message", text: "durable answer" }),
  );
  const {
    result: { task },
  } = (await sent.json()) as { result: { task: { id: string } } };
  await first.stop();
  const reopened = await startHttpHarness({ terminalStore });
  await expectReply(reopened.post(taskRequest(task.id)), { result: task });
  await expectReply(reopened.post(taskRequest(task.id), "beta-secret"), rpcError(-32001));
  await expectReply(reopened.post(sendRequest({ messageId: "restart-message" })), taskResult(task));
});

describe("A2A message replay", () => {
  it("returns the existing task for a peer message ID before and after completion", async () => {
    const dispatch = vi.fn(async () => {});
    const harness = await startHttpHarness({ onDispatch: dispatch });
    const request = sendRequest({ messageId: "same-message", returnImmediately: true });
    const first = (await (await harness.post(request)).json()) as {
      result: { task: { id: string; contextId: string; status: { state: string } } };
    };
    const replay = await (await harness.post(request)).json();
    expect(replay).toEqual(first);
    expect(dispatch).toHaveBeenCalledTimes(1);

    await harness.taskStore.fail(first.result.task.id, "provider unavailable");
    expect(await (await harness.post(request)).json()).toMatchObject({
      result: { task: { id: first.result.task.id, status: { state: "TASK_STATE_FAILED" } } },
    });
    expect(dispatch).toHaveBeenCalledTimes(1);

    const otherPeer = (await (await harness.post(request, "beta-secret")).json()) as typeof first;
    expect(otherPeer.result.task.id).not.toBe(first.result.task.id);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });
});

describe("A2A HTTP agent discovery", () => {
  it("serves both public discovery paths with the canonical bounded v1.0 card", async () => {
    const hiddenDescription = "hidden-secret-description";
    const harness = await startHttpHarness({
      config: {
        agents: {
          entries: {
            hidden: { description: hiddenDescription },
            writer: { name: "Writing assistant", description: "x".repeat(500) },
            reviewer: {},
          },
        },
      },
      a2aConfig: {
        advertisedUrl: "https://agents.example.test/",
        exposeAgents: ["writer", "reviewer"],
      },
    });

    for (const endpoint of ["/.well-known/agent-card.json", "/.well-known/agent.json"]) {
      const response = await harness.get(endpoint);
      const card: unknown = await response.json();
      expect(response.status).toBe(200);
      expect(card).toEqual({
        name: "Writing assistant",
        description: expect.any(String),
        supportedInterfaces: [
          {
            url: "https://agents.example.test/a2a/v1",
            protocolBinding: "JSONRPC",
            protocolVersion: "1.0",
          },
        ],
        version: VERSION,
        capabilities: { streaming: false, pushNotifications: false },
        defaultInputModes: ["text/plain"],
        defaultOutputModes: ["text/plain"],
        skills: ["writer", "reviewer"].map((id) => ({
          id,
          name: id,
          tags: ["openclaw"],
          description: `OpenClaw agent ${id}.`,
        })),
      });
      expect(JSON.stringify(card)).not.toContain(hiddenDescription);
      expect(JSON.stringify(card)).not.toContain("x".repeat(50));
    }
  });

  it("derives the advertised interface origin from the request Host", async () => {
    const harness = await startHttpHarness({
      config: { agents: { entries: { main: {} } } },
    });
    const response = await harness.get("/.well-known/agent-card.json");
    const card = (await response.json()) as { supportedInterfaces: Array<{ url: string }> };

    expect(card.supportedInterfaces[0]?.url).toBe(`${harness.baseUrl}/a2a/v1`);
  });

  it.each([
    {
      name: "trusted proxy accepts forwarded HTTPS via CIDR",
      socket: { remoteAddress: "172.18.0.5" },
      forwardedProto: "https",
      expectedUrl: "https://gateway.example.test/a2a/v1",
    },
    {
      name: "untrusted peer cannot upgrade to HTTPS",
      socket: { remoteAddress: "203.0.113.10" },
      forwardedProto: "https",
      expectedUrl: "http://gateway.example.test/a2a/v1",
    },
    {
      name: "explicit advertised URL takes precedence over forwarded HTTPS",
      socket: { remoteAddress: "172.18.0.5" },
      forwardedProto: "https",
      a2aConfig: { advertisedUrl: "http://agents.example.test/" },
      expectedUrl: "http://agents.example.test/a2a/v1",
    },
    {
      name: "direct TLS ignores forwarded HTTP downgrade",
      socket: { remoteAddress: "172.18.0.5", encrypted: true },
      forwardedProto: "http",
      expectedUrl: "https://gateway.example.test/a2a/v1",
    },
    {
      name: "list-valued forwarded proto does not upgrade",
      socket: { remoteAddress: "172.18.0.5" },
      forwardedProto: "https, http",
      expectedUrl: "http://gateway.example.test/a2a/v1",
    },
  ])("$name", async ({ socket, forwardedProto, a2aConfig, expectedUrl }) => {
    const harness = await startHttpHarness({
      config: { gateway: { trustedProxies: ["172.18.0.0/16"] } },
      a2aConfig,
    });
    await expectReply(
      harness.get("/.well-known/agent-card.json", {
        headers: { "x-forwarded-proto": forwardedProto },
        socket,
      }),
      { supportedInterfaces: [{ url: expectedUrl }] },
    );
  });

  it("applies trusted proxy removal to the next request", async () => {
    const harness = await startHttpHarness({
      config: { gateway: { trustedProxies: ["127.0.0.1"] } },
    });
    await expectReply(
      harness.get("/.well-known/agent-card.json", { headers: { "x-forwarded-proto": " HTTPS " } }),
      { supportedInterfaces: [{ url: "https://gateway.example.test/a2a/v1" }] },
    );

    harness.runtime.config.current = () => ({});
    await expectReply(
      harness.get("/.well-known/agent-card.json", { headers: { "x-forwarded-proto": "https" } }),
      { supportedInterfaces: [{ url: "http://gateway.example.test/a2a/v1" }] },
    );
  });
});

describe("A2A HTTP authentication and request limits", () => {
  it("rejects a missing bearer", async () => {
    const { post } = await startHttpHarness();
    await expectReply(
      post(sendRequest(), null),
      { error: expect.stringContaining("channels.a2a.peers") },
      401,
    );
  });

  it("limits each peer independently and admits requests when the sliding window expires", async () => {
    let now = 10_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const harness = await startHttpHarness({ a2aConfig: { rateLimitPerMinute: 2 } });
    const request = taskRequest("missing");

    await harness.post(request);
    await harness.post(request);
    await expectReply(
      harness.post(request),
      rpcError(-32000, expect.stringContaining("rate limited")),
    );

    await expectReply(harness.post(request, "beta-secret"), rpcError(-32001));

    now += 60_001;
    await expectReply(harness.post(request), rpcError(-32001));
  });

  it("allows unlimited requests when the per-peer rate limit is zero", async () => {
    const harness = await startHttpHarness({ a2aConfig: { rateLimitPerMinute: 0 } });
    const request = { ...taskRequest("missing"), id: 1 };

    const responses = await Promise.all(Array.from({ length: 35 }, () => harness.post(request)));
    for (const response of responses) {
      await expect(response.json()).resolves.toMatchObject(rpcError(-32001));
    }
  });

  it.each([false, true])(
    "flushes rejection before closing (partial upload: %s)",
    async (partial) => {
      const harness = await startHttpHarness();
      const requestReceived = createDeferred<void>();
      await withServer(
        (req, res) => {
          void harness.handler(req, res);
          if (partial) {
            req.once("data", () => requestReceived.resolve());
          }
        },
        async (baseUrl) => {
          if (partial) {
            vi.useFakeTimers();
          }
          try {
            const resultPromise = postRawWebhook({
              url: `${baseUrl}/a2a/v1`,
              body: partial ? "{" : "x".repeat(1024 * 1024 + 1),
              ...(partial ? { contentLength: 2, idleTimeoutMs: 60_000 } : {}),
              headers: wireHeaders,
            });
            if (partial) {
              await requestReceived.promise;
              await vi.advanceTimersByTimeAsync(31_000);
            }
            const result = await resultPromise;
            expect(result).toMatchObject({
              statusLine: partial ? "HTTP/1.1 200 OK" : "HTTP/1.1 413 Payload Too Large",
              headers: { connection: "close" },
              closedByServer: true,
            });
            expect(JSON.parse(result.body)).toEqual(
              partial
                ? rpcFailure(null, -32000, "Request body could not be read")
                : { error: "Request body exceeds the 1 MiB limit" },
            );
          } finally {
            vi.useRealTimers();
          }
        },
      );
    },
  );

  it("rejects oversized batches with one bounded error", async () => {
    const harness = await startHttpHarness();
    const response = await expectReply(harness.post(Array.from({ length: 1_000 }, () => null)), {
      id: null,
      ...rpcError(-32000, expect.stringContaining("batch")),
    });
    expect(Buffer.byteLength(await response.text())).toBeLessThan(1_024);
  });

  it("charges schema-invalid requests to the peer rate limit", async () => {
    const harness = await startHttpHarness({ a2aConfig: { rateLimitPerMinute: 1 } });

    await expectReply(harness.post({ jsonrpc: "2.0", id: "invalid" }), rpcError(-32600));
    await expectReply(harness.post(taskRequest("missing", "limited")), {
      id: "limited",
      ...rpcError(-32000, expect.stringContaining("rate limited")),
    });
  });

  it("keeps the overflow fallback bounded when its request ID cannot fit", async () => {
    const harness = await startHttpHarness();
    const requestBody = JSON.stringify({
      jsonrpc: "2.0",
      id: "i".repeat(1024 * 1024 - 25),
    });
    expect(Buffer.byteLength(requestBody)).toBeLessThanOrEqual(1024 * 1024);

    const response = await expectReply(harness.post(requestBody), {
      id: null,
      ...rpcError(-32000, expect.stringContaining("response")),
    });
    expect(Buffer.byteLength(await response.text())).toBeLessThan(1_024);
  });

  it("preserves batch response IDs when aggregate results exceed the response limit", async () => {
    const harness = await startHttpHarness();
    const taskA = harness.taskStore.create("ctx-large-a", "alpha", "large-a");
    const taskB = harness.taskStore.create("ctx-large-b", "alpha", "large-b");
    await harness.taskStore.complete(taskA.id, "a".repeat(600 * 1024));
    await harness.taskStore.complete(taskB.id, "b".repeat(600 * 1024));
    const stringifySpy = vi.spyOn(JSON, "stringify");

    const response = await harness.post([
      taskRequest(taskA.id, "large-a"),
      taskRequest(taskB.id, "large-b"),
    ]);

    expect(stringifySpy).not.toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ result: taskA })]),
    );

    await expect(response.json()).resolves.toEqual([
      rpcFailure("large-a", -32000, expect.stringContaining("response")),
      rpcFailure("large-b", -32000, expect.stringContaining("response")),
    ]);
    expect(Buffer.byteLength(await response.text())).toBeLessThan(1_024);
  });
});

describe("A2A JSON-RPC protocol boundary", () => {
  it.each([
    ["malformed JSON", "{", -32700],
    ["empty batch", "[]", -32600],
  ])("maps %s to its JSON-RPC error with HTTP 200", async (_label, body, errorCode) => {
    const harness = await startHttpHarness();
    await expectReply(harness.post(body), {
      jsonrpc: "2.0",
      id: null,
      error: { code: errorCode },
    });
  });

  it.each([
    ["unknown method", rpc("tasks/send"), -32601],
    ["missing message parts", rpc("SendMessage", { message: { role: "user" } }), -32602],
    [
      "invalid context id",
      rpc("SendMessage", {
        message: { role: "user", contextId: "../../secret", parts: [{ text: "hi" }] },
      }),
      -32602,
    ],
    [
      "file-only message",
      rpc("SendMessage", {
        message: { role: "user", parts: [{ url: "https://example.test/file" }] },
      }),
      -32602,
    ],
    ["missing task id", rpc("GetTask", {}), -32602],
  ])("rejects %s", async (_label, request, errorCode) => {
    const harness = await startHttpHarness();
    await expectReply(harness.post(request), { id: "bad", error: { code: errorCode } });
  });

  it.each([
    ["CreateTaskPushNotificationConfig", -32003],
    ["SetTaskPushNotificationConfig", -32003],
    ["GetTaskPushNotificationConfig", -32003],
    ["ListTaskPushNotificationConfig", -32003],
    ["ListTaskPushNotificationConfigs", -32003],
    ["DeleteTaskPushNotificationConfig", -32003],
    ["SendStreamingMessage", -32004],
    ["SubscribeToTask", -32004],
    ["GetExtendedAgentCard", -32004],
    ["UnknownTaskPushNotificationConfig", -32601],
  ])("rejects %s with capability-specific error %s", async (method, code) => {
    const onDispatch = vi.fn(async () => {});
    const harness = await startHttpHarness({ onDispatch });
    const createTask = vi.spyOn(harness.taskStore, "create");
    const response = await harness.post(rpc(method, undefined, "capability"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(
      rpcFailure("capability", code, expect.any(String)),
    );
    expect(onDispatch).not.toHaveBeenCalled();
    expect(createTask).not.toHaveBeenCalled();
  });

  it("executes batch notifications without returning notification response entries", async () => {
    const harness = await startHttpHarness();
    const notification = sendRequest({
      contextId: "notify-context",
      messageId: "batch-notification",
      text: "notify",
      returnImmediately: true,
    });
    const { id: _notificationId, ...withoutId } = notification;
    const response = await harness.post([
      withoutId,
      sendRequest({ id: "visible", text: "visible" }),
      42,
    ]);

    expect(response.status).toBe(200);
    const results = (await response.json()) as Array<{ id: string | null }>;
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({
      id: "visible",
      result: { task: { artifacts: [{ parts: [{ text: "echo: visible" }] }] } },
    });
    expect(results[1]).toMatchObject({ id: null, error: { code: -32600 } });

    await vi.waitFor(() => expect(harness.onDispatch).toHaveBeenCalledTimes(2));
    const notificationCalls = harness.onDispatch.mock.calls.filter(
      ([message]) => message.messageId === "batch-notification",
    );
    expect(notificationCalls).toHaveLength(1);
    const call = notificationCalls[0]!;
    expect(call[0]).toMatchObject({
      taskId: expect.any(String),
      contextId: "notify-context",
      messageId: "batch-notification",
      peerName: "alpha",
      text: "notify",
    });
    const result = harness.onDispatch.mock.results[harness.onDispatch.mock.calls.indexOf(call)]!;
    expect(result.type).toBe("return");
    await expect(result.value).resolves.toBeUndefined();
    expect(harness.taskStore.get(call[0].taskId, "alpha")).toMatchObject({
      status: { state: "TASK_STATE_COMPLETED" },
      artifacts: [{ parts: [{ text: "echo: notify" }] }],
    });
  });

  it("responds to notification-only requests with HTTP 200 and an empty body", async () => {
    const harness = await startHttpHarness();
    const { id: _notificationId, ...notification } = sendRequest({
      contextId: "notification-context",
      messageId: "notification-only",
      returnImmediately: true,
    });
    const response = await harness.post(notification);

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("");

    await vi.waitFor(() => expect(harness.onDispatch).toHaveBeenCalledTimes(1));
    const [message] = harness.onDispatch.mock.calls[0]!;
    expect(message).toMatchObject({
      taskId: expect.any(String),
      contextId: "notification-context",
      messageId: "notification-only",
      peerName: "alpha",
      text: "hello",
    });
    const result = harness.onDispatch.mock.results[0]!;
    expect(result.type).toBe("return");
    await expect(result.value).resolves.toBeUndefined();
    expect(harness.taskStore.get(message.taskId, "alpha")).toMatchObject({
      status: { state: "TASK_STATE_COMPLETED" },
      artifacts: [{ parts: [{ text: "echo: hello" }] }],
    });
  });

  it("rejects task inspection from a different configured peer", async () => {
    const harness = await startHttpHarness({ onDispatch: async () => {} });
    const id = await workingTask(harness);
    await expectReply(harness.post(taskRequest(id, "GetTask"), "beta-secret"), {
      id: "GetTask",
      ...rpcError(-32001, "Task not found"),
    });
  });

  it("refuses cancellation instead of reporting a terminal state it cannot enforce", async () => {
    const harness = await startHttpHarness({ onDispatch: async () => {} });
    const id = await workingTask(harness);

    await expectReply(harness.post(taskRequest(id, "cancel", "tasks/cancel")), rpcError(-32004));
    await expectReply(harness.post(taskRequest(id, "after")), {
      result: { status: { state: "TASK_STATE_WORKING" } },
    });
  });

  it("transitions the task to FAILED when inbound dispatch throws", async () => {
    const harness = await startHttpHarness({
      onDispatch: async () => {
        throw new Error("dispatch unavailable");
      },
    });
    await expectReply(
      harness.post(sendRequest()),
      taskResult({
        status: {
          state: "TASK_STATE_FAILED",
          message: { parts: [{ text: "dispatch unavailable" }] },
        },
      }),
    );
  });
});

describe("A2A SendMessage task references", () => {
  it.each([
    ["unknown", -32001],
    ["foreign", -32001],
    ["owned", -32004],
    ["conflicting context", -32602],
  ])("rejects %s task references without new work", async (kind, code) => {
    const onDispatch = vi.fn(async () => {});
    const harness = await startHttpHarness({ onDispatch });
    const referenced =
      kind === "unknown"
        ? undefined
        : harness.taskStore.create(
            "existing-context",
            kind === "foreign" ? "beta" : "alpha",
            "existing-message",
          );
    const before = referenced && structuredClone(referenced);
    const create = vi.spyOn(harness.taskStore, "create");

    const response = await harness.post(
      sendRequest({
        taskId: referenced?.id ?? "missing",
        contextId: kind === "conflicting context" ? "other-context" : undefined,
        returnImmediately: true,
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ error: { code } });
    expect(create).not.toHaveBeenCalled();
    expect(onDispatch).not.toHaveBeenCalled();
    if (referenced) {
      expect(harness.taskStore.get(referenced.id, kind === "foreign" ? "beta" : "alpha")).toEqual(
        before,
      );
    }
  });

  it("accepts a context-only follow-up as a new task", async () => {
    const harness = await startHttpHarness();
    const original = harness.taskStore.create("shared-context", "alpha", "original-message");
    await harness.taskStore.complete(original.id, "original reply");

    await expectReply(
      harness.post(sendRequest({ contextId: original.contextId, text: "follow up" })),
      taskResult({
        id: expect.not.stringMatching(original.id),
        contextId: original.contextId,
        status: { state: "TASK_STATE_COMPLETED" },
        artifacts: [{ parts: [{ text: "echo: follow up" }] }],
      }),
    );
    expect(harness.taskStore.get(original.id, "alpha")?.artifacts[0]?.parts).toEqual([
      { text: "original reply" },
    ]);
  });
});

describe("A2A HTTP authentication with unresolved token references", () => {
  const PLACEHOLDER = "${OPENCLAW_A2A_HTTP_TEST_UNSET}";

  it("rejects the literal placeholder as a bearer and never dispatches a task", async () => {
    await withStateDirEnv("a2a-http-unresolved-", async ({ stateDir }) => {
      const configPath = path.join(stateDir, "openclaw.json");
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          channels: {
            a2a: {
              peers: {
                lost: { token: PLACEHOLDER },
                kept: { token: "${OPENCLAW_A2A_HTTP_TEST_SET}" },
              },
            },
          },
        }),
      );
      const cfg = withEnv(
        {
          OPENCLAW_CONFIG_PATH: configPath,
          OPENCLAW_A2A_HTTP_TEST_UNSET: undefined,
          OPENCLAW_A2A_HTTP_TEST_SET: "kept-secret-value",
        },
        () => getRuntimeConfig({ pin: false }),
      );
      expect(cfg.channels?.a2a?.peers?.lost?.token).toBe(PLACEHOLDER);

      const dispatched: string[] = [];
      const harness = await startHttpHarness({
        a2aConfig: resolveA2aChannelAccount({ cfg }).config,
        onDispatch: async (message) => {
          dispatched.push(message.peerName);
        },
      });

      await expectReply(
        harness.post(sendRequest({ returnImmediately: true }), PLACEHOLDER),
        {
          error: expect.stringContaining("channels.a2a.peers"),
        },
        401,
      );
      await expectReply(
        harness.post(sendRequest({ returnImmediately: true }), "kept-secret-value"),
        taskResult({ status: { state: "TASK_STATE_WORKING" } }),
      );
      expect(dispatched).toEqual(["kept"]);
    });
  });
});

it("lists only peer-owned tasks with filters, bounded history, artifacts, and scoped pagination", async () => {
  const harness = await startHttpHarness({ onDispatch: async () => {} });
  const ids: string[] = [];
  for (const [messageId, peer, contextId] of [
    ["one", "alpha-secret", "listed"],
    ["two", "alpha-secret", "listed"],
    ["foreign", "beta-secret", "listed"],
    ["separate", "alpha-secret", "elsewhere"],
  ]) {
    const response = await harness.post(
      sendRequest({ messageId, contextId, returnImmediately: true }),
      peer,
    );
    const { result } = (await response.json()) as { result: { task: { id: string } } };
    ids.push(result.task.id);
  }
  await harness.taskStore.complete(ids[0]!, "first result");
  const completed = harness.taskStore.get(ids[0]!, "alpha")!;
  completed.status.timestamp = "2026-01-01T10:00:00.000Z";
  completed.history = [
    { messageId: "h1", role: "ROLE_USER", parts: [{ text: "first" }] },
    { messageId: "h2", role: "ROLE_AGENT", parts: [{ text: "last" }] },
  ];
  harness.taskStore.get(ids[1]!, "alpha")!.status.timestamp = "2026-01-02T10:00:00.000Z";
  const first = await harness.post(rpc("ListTasks", { contextId: "listed", pageSize: 1 }));
  const { result: page } = (await first.json()) as {
    result: {
      tasks: { id: string; artifacts?: unknown[] }[];
      nextPageToken: string;
      pageSize: number;
      totalSize: number;
    };
  };
  expect(page).toMatchObject({ tasks: [{ id: ids[1] }], pageSize: 1, totalSize: 2 });
  expect(page.nextPageToken).not.toBe("");
  expect(page.tasks[0]).not.toHaveProperty("artifacts");
  const defaults = await harness.post(rpc("ListTasks"));
  const defaultPage = (await defaults.json()) as { result: { tasks: unknown[]; pageSize: number } };
  expect(defaultPage.result.pageSize).toBe(50);
  for (const task of defaultPage.result.tasks) expect(task).not.toHaveProperty("artifacts");
  await expectReply(
    harness.post(
      rpc("ListTasks", { contextId: "listed", pageSize: 1, pageToken: page.nextPageToken }),
    ),
    { result: { tasks: [{ id: ids[0] }], nextPageToken: "", totalSize: 2 } },
  );
  await expectReply(
    harness.post(
      rpc("ListTasks", {
        contextId: "listed",
        status: "TASK_STATE_COMPLETED",
        includeArtifacts: true,
        historyLength: 1,
      }),
    ),
    {
      result: {
        tasks: [
          {
            id: ids[0],
            artifacts: [{ parts: [{ text: "first result" }] }],
            history: [{ messageId: "h2" }],
          },
        ],
        totalSize: 1,
      },
    },
  );
  await expectReply(
    harness.post(
      rpc("ListTasks", { contextId: "listed", statusTimestampAfter: "2026-01-02T10:00:00Z" }),
    ),
    { result: { tasks: [{ id: ids[1] }], totalSize: 1 } },
  );
  await expectReply(harness.post(rpc("ListTasks", { contextId: "listed" }), "beta-secret"), {
    result: { tasks: [{ id: ids[2] }], totalSize: 1 },
  });
  await expectReply(
    harness.post(rpc("ListTasks", { contextId: "elsewhere", pageToken: page.nextPageToken })),
    rpcError(-32602),
  );
  await expectReply(
    harness.post(
      rpc("ListTasks", { contextId: "listed", pageToken: page.nextPageToken }),
      "beta-secret",
    ),
    rpcError(-32602),
  );
  for (const params of [
    { pageSize: 0 },
    { pageSize: 101 },
    { status: "invalid" },
    { historyLength: -1 },
    { statusTimestampAfter: "yesterday" },
  ]) {
    await expectReply(harness.post(rpc("ListTasks", params)), rpcError(-32602));
  }
});

it("lists large retained results using the full RPC budget and preserves overflow fallback", async () => {
  const harness = await startHttpHarness({ onDispatch: async () => {} });
  const first = harness.taskStore.create("budget", "alpha", "big");
  await harness.taskStore.complete(first.id, "x".repeat(960 * 1024));
  first.status.timestamp = "2026-01-02T00:00:00.000Z";
  const second = harness.taskStore.create("budget", "alpha", "small");
  await harness.taskStore.complete(second.id, "y".repeat(60 * 1024));
  second.status.timestamp = "2026-01-01T00:00:00.000Z";
  const params = { contextId: "budget", includeArtifacts: true };
  await expectReply(harness.post(taskRequest(first.id)), { result: { id: first.id } });
  await expectReply(harness.post(rpc("ListTasks", params)), {
    result: { tasks: [{ id: first.id }, { id: second.id }], nextPageToken: "" },
  });
  const response = await harness.post(rpc("ListTasks", params, "i".repeat(8192)));
  const page = (await response.json()) as { result: { tasks: unknown[]; nextPageToken: string } };
  expect(page.result.tasks).toHaveLength(1);
  expect(page.result.nextPageToken).not.toBe("");
  expect(Buffer.byteLength(await response.text())).toBeLessThanOrEqual(1024 * 1024);
  await expectReply(
    harness.post(rpc("ListTasks", { ...params, pageToken: page.result.nextPageToken })),
    {
      result: { tasks: [{ id: second.id }], nextPageToken: "" },
    },
  );
  await expectReply(
    harness.post([
      rpc("ListTasks", { ...params, pageSize: 1 }, "a"),
      rpc("ListTasks", { ...params, pageSize: 1 }, "b"),
    ]),
    [
      rpcFailure("a", -32000, expect.stringContaining("response")),
      rpcFailure("b", -32000, expect.stringContaining("response")),
    ],
  );
  first.artifacts = [{ artifactId: "oversized", parts: [{ text: "x".repeat(1024 * 1024) }] }];
  await expectReply(
    harness.post(rpc("ListTasks", params)),
    rpcFailure("bad", -32000, "A2A response exceeds the 1 MiB limit"),
  );
});

it("preserves sub-millisecond cutoffs and binds cursors to their exact instant", async () => {
  const harness = await startHttpHarness({ onDispatch: async () => {} });
  const older = harness.taskStore.create("precision", "alpha", "older");
  const newer = harness.taskStore.create("precision", "alpha", "newer");
  older.status.timestamp = "2026-01-02T10:00:00.000Z";
  newer.status.timestamp = "2026-01-02T10:00:00.001Z";
  for (const cutoff of [
    "2026-01-02T10:00:00.000001Z",
    "2026-01-02T11:00:00.000001+01:00",
    "2026-01-02T10:00:00.000000000001Z",
  ]) {
    await expectReply(
      harness.post(rpc("ListTasks", { contextId: "precision", statusTimestampAfter: cutoff })),
      {
        result: { tasks: [{ id: newer.id }], totalSize: 1 },
      },
    );
  }
  const params = {
    contextId: "precision",
    pageSize: 1,
    statusTimestampAfter: "2026-01-02T10:00:00.000Z",
  };
  const first = await harness.post(rpc("ListTasks", params));
  const { result } = (await first.json()) as { result: { nextPageToken: string } };
  await expectReply(
    harness.post(
      rpc("ListTasks", {
        ...params,
        pageToken: result.nextPageToken,
        statusTimestampAfter: "2026-01-02T11:00:00.000000+01:00",
      }),
    ),
    {
      result: { tasks: [{ id: older.id }], totalSize: 2 },
    },
  );
  await expectReply(
    harness.post(
      rpc("ListTasks", {
        ...params,
        pageToken: result.nextPageToken,
        statusTimestampAfter: "2026-01-02T10:00:00.000001Z",
      }),
    ),
    rpcError(-32602),
  );
});

it("omits unrequested history without changing the retained history", async () => {
  const harness = await startHttpHarness({ onDispatch: async () => {} });
  const task = harness.taskStore.create("history", "alpha", "history");
  task.history = [{ messageId: "message", role: "ROLE_USER", parts: [{ text: "retained" }] }];
  const response = await harness.post(rpc("ListTasks", { historyLength: 0 }));
  const { result } = (await response.json()) as { result: { tasks: unknown[] } };
  expect(result.tasks).toHaveLength(1);
  expect(result.tasks[0]).not.toHaveProperty("history");
  await expectReply(harness.post(taskRequest(task.id)), { result: { history: task.history } });
});

it.each([
  [{ includeArtifacts: "private-value" }, "includeArtifacts", "boolean"],
  [{ pageSize: 101 }, "pageSize", "100"],
  [{ historyLength: -1 }, "historyLength", "0"],
  [{ statusTimestampAfter: "private-value" }, "statusTimestampAfter", "datetime"],
] as const)(
  "identifies invalid ListTasks parameters without echoing their values: %j",
  async (params, field, expected) => {
    const harness = await startHttpHarness();
    const response = await harness.post(rpc("ListTasks", params));
    const body = (await response.json()) as { error: { code: number; message: string } };
    expect(body.error.code).toBe(-32602);
    expect(body.error.message).toContain(field);
    expect(body.error.message).toContain(expected);
    expect(body.error.message).not.toContain("private-value");
  },
);
