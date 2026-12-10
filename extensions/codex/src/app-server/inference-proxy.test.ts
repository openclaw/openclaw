import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import fs from "node:fs/promises";
import { Agent, createServer, request, type IncomingHttpHeaders } from "node:http";
import nodePath from "node:path";
import { buffer as readBody } from "node:stream/consumers";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  type ClientOptions,
  WebSocket,
  WebSocketServer,
} from "openclaw/plugin-sdk/websocket-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  captureQaCacheContinuity,
  createTempDirHarness,
  stageQaCacheObserver,
} from "../../../qa-lab/test-api.js";
import { listenOnLoopback } from "../../../test-support/hanging-loopback-server.js";
import { withCacheRoute } from "./inference-cache-route.js";
import { CODEX_INFERENCE_GENERATION_KEY } from "./inference-context.js";
import { isTerminalResponse } from "./inference-dispatch.js";
import { createCodexInferenceProxy, type CodexInferenceProxy } from "./inference-proxy.js";
import { createCodexNativeSubagentHistoryOwner } from "./native-subagent-history-owner.js";
import { isJsonObject } from "./protocol.js";
import { createCodexTestBindingStore } from "./session-binding.test-helpers.js";
import { CODEX_APP_SERVER_VERSION } from "./version.js";

const transport = vi.hoisted(() => {
  const wsAgents: unknown[] = [];
  return {
    fetch: vi.fn(),
    proxyAgent: vi.fn(),
    resolve: vi.fn(),
    upstream: "",
    dials: [] as string[],
    wsHeaders: [] as unknown[],
    wsAgents,
  };
});
vi.mock("openclaw/plugin-sdk/fetch-runtime", () => ({
  createNodeProxyAgent: transport.proxyAgent,
}));
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (original) => {
  const actual = await original<typeof import("openclaw/plugin-sdk/ssrf-runtime")>();
  return {
    fetchWithSsrFGuard: transport.fetch,
    isBlockedHostnameOrIp: actual.isBlockedHostnameOrIp,
    resolvePinnedHostnameWithPolicy: transport.resolve,
  };
});
vi.mock("openclaw/plugin-sdk/websocket-runtime", async (original) => {
  const actual = await original<typeof import("openclaw/plugin-sdk/websocket-runtime")>();
  return {
    ...actual,
    WebSocket: class extends actual.WebSocket {
      constructor(url: string | URL, options?: ClientOptions) {
        const value = String(url);
        if (value.startsWith("wss:")) {
          transport.dials.push(value);
          transport.wsAgents.push(options?.agent);
          transport.wsHeaders.push(options?.headers);
          super(transport.upstream, options);
        } else {
          super(url, options);
        }
      }
    },
  };
});
const proxies: CodexInferenceProxy[] = [];
const cleanups: Array<() => void | Promise<void>> = [];
beforeEach(() => {
  transport.fetch.mockReset();
  transport.proxyAgent.mockReset();
  transport.resolve.mockReset().mockResolvedValue({
    hostname: "api.openai.com",
    addresses: ["127.0.0.1"],
    lookup: undefined,
  });
  transport.wsAgents.length = 0;
  transport.wsHeaders.length = 0;
  transport.dials = [];
});
afterEach(async () => {
  for (const proxy of proxies.splice(0)) {
    proxy.close();
  }
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

function connect(
  proxy: CodexInferenceProxy,
  path = "/responses",
  headers?: ClientOptions["headers"],
) {
  const socket = new WebSocket(proxy.baseUrl.replace("http:", "ws:") + path, { headers });
  cleanups.push(() => socket.terminate());
  return socket;
}

function proxyAgent() {
  const agent = new Agent();
  cleanups.push(() => agent.destroy());
  return agent;
}

async function upstreamFixture(
  final: string | ((request: unknown, index: number) => string),
  headers: string[] = [],
) {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const received: unknown[] = [];
  wss.on("headers", (outgoing) => outgoing.push(...headers));
  wss.on("connection", (socket) => {
    socket.on("message", (bytes) => {
      if (!Buffer.isBuffer(bytes)) {
        throw new Error("fixture expected an uncompressed Node WebSocket buffer");
      }
      received.push(JSON.parse(bytes.toString("utf8")));
      socket.send(typeof final === "string" ? final : final(received.at(-1), received.length));
    });
  });
  cleanups.push(async () => {
    for (const socket of wss.clients) {
      socket.terminate();
    }
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });
  transport.upstream = "ws://127.0.0.1:" + (await listenOnLoopback(server));
  return received;
}

async function rejectedResponse(socket: WebSocket) {
  const [, response] = await once(socket, "unexpected-response");
  const chunks: Buffer[] = [];
  for await (const chunk of response) {
    chunks.push(Buffer.from(chunk));
  }
  return { response, text: Buffer.concat(chunks).toString() };
}

async function post(url: string, body: unknown, headers?: Record<string, string>) {
  if (new URL(url).hostname !== "127.0.0.1") {
    throw new Error("fixture requires its own loopback server");
  }
  return await new Promise<{ status: number | undefined; text: () => Promise<string> }>(
    (resolve, reject) => {
      const req = request(url, { method: "POST", headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.once("error", reject);
        res.once("end", () =>
          resolve({ status: res.statusCode, text: async () => Buffer.concat(chunks).toString() }),
        );
      });
      req.once("error", reject);
      req.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
    },
  );
}

async function fixture(
  withInstructions = true,
  contextText = "synthetic persona",
  oauth?: Parameters<typeof createCodexInferenceProxy>[0]["oauth"],
  bindModelExecution?: Parameters<typeof createCodexInferenceProxy>[0]["bindModelExecution"],
) {
  const proxy = await createCodexInferenceProxy({
    upstream: new URL("https://api.openai.com/v1"),
    assertCurrent: () => {},
    oauth,
    bindModelExecution,
  });
  proxies.push(proxy);
  const controller = new AbortController();
  const registration = await proxy.context.register({
    threadId: "root",
    text: contextText,
    signal: controller.signal,
    assertCurrent: () => {},
  });
  const body = {
    ...(withInstructions ? { instructions: "native base" } : {}),
    input: [{ role: "developer", content: "catalog" }],
    client_metadata: {
      thread_id: "root",
      "x-codex-turn-metadata": JSON.stringify({
        thread_id: "root",
        request_kind: "turn",
        [CODEX_INFERENCE_GENERATION_KEY]: registration.generation,
      }),
    },
  };
  return { proxy, controller, registration, body };
}

const providerDnsCases = [
  { address: "198.18.0.42", family: 4, allowed: true },
  { address: "fc00::42", family: 6, allowed: true },
  { address: "127.0.0.1", family: 4, allowed: false },
  { address: "10.0.0.5", family: 4, allowed: false },
  { address: "169.254.169.254", family: 4, allowed: false },
  { address: "fd00:ec2::254", family: 6, allowed: false },
] as const;

it.each(providerDnsCases)(
  "routes HTTP provider DNS $address with allowed=$allowed",
  async ({ address, family, allowed }) => {
    const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/ssrf-runtime")>(
      "openclaw/plugin-sdk/ssrf-runtime",
    );
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      await new Response(init?.body).arrayBuffer();
      return new Response("synthetic provider response");
    });
    const lookupFn = async () => [{ address, family }];
    transport.fetch.mockImplementation(
      async (params: Parameters<typeof actual.fetchWithSsrFGuard>[0]) => {
        const guarded = await actual.fetchWithSsrFGuard({
          ...params,
          lookupFn,
          dispatcherPolicy: { mode: "direct" },
          fetchImpl,
        });
        await expect(
          actual.resolvePinnedHostnameWithPolicy("other.example.com", {
            lookupFn,
            policy: params.policy,
          }),
        ).rejects.toThrow("Blocked hostname (not in allowlist)");
        return guarded;
      },
    );
    const { proxy, body } = await fixture();
    const result = await post(proxy.baseUrl + "/responses", body);
    expect(result.status).toBe(allowed ? 200 : 502);
    expect(await result.text()).toBe(
      allowed
        ? "synthetic provider response"
        : "Codex parent-local inference transport failed; retry on a fresh connection.",
    );
    expect(fetchImpl).toHaveBeenCalledTimes(allowed ? 1 : 0);
  },
);

it("reports bounded stage and cause without exposing private upstream errors", async () => {
  const debug = vi.spyOn(embeddedAgentLog, "warn").mockImplementation(() => {});
  try {
    const { proxy, body } = await fixture();
    transport.fetch.mockRejectedValue(
      new Error(`Bearer synthetic-secret at ${proxy.baseUrl}`, { cause: { code: "ECONNRESET" } }),
    );
    const result = await post(proxy.baseUrl + "/responses", body);
    expect(result.status).toBe(502);
    expect(await result.text()).toBe(
      "Codex parent-local inference transport failed; retry on a fresh connection.",
    );
    expect(debug).toHaveBeenCalledWith("codex inference HTTP relay failed", {
      stage: "upstream",
      reason: "ECONNRESET",
      responseStarted: false,
    });
    expect(JSON.stringify(debug.mock.calls)).not.toContain("synthetic-secret");
    expect(JSON.stringify(debug.mock.calls)).not.toContain(proxy.baseUrl);
  } finally {
    debug.mockRestore();
  }
});

it.each(["HTTP", "WebSocket"] as const)(
  "admits a fresh %s assignment after its listener's startup binding lease closes",
  async (kind) => {
    const startupContext = new AsyncLocalStorage<string>();
    const store = createCodexTestBindingStore();
    const identity = {
      kind: "session" as const,
      agentId: "main",
      sessionId: "synthetic-parent-session",
      sessionKey: "agent:main:synthetic-inference-context",
    };
    const binding = {
      threadId: "root",
      cwd: "/synthetic-workspace",
      appServerRuntimeFingerprint: "synthetic-runtime",
    };
    await store.mutate(identity, { kind: "set", binding });
    const owner = createCodexNativeSubagentHistoryOwner({
      parentThreadId: binding.threadId,
      sessionId: identity.sessionId,
      binding,
    });
    if (!owner) {
      throw new Error("Synthetic binding has no history owner");
    }
    const assignment = {
      runId: "codex-thread:synthetic-child:turn:synthetic-child-turn",
      childThreadId: "synthetic-child",
      nativeTurnId: "synthetic-child-turn",
      nativeParentThreadId: binding.threadId,
      owner,
    };
    let observedStartup: string | undefined;
    const release = vi.fn();
    const bindModelExecution = vi.fn(async () => {
      observedStartup = startupContext.getStore();
      expect(
        await store.mutate(
          identity,
          { kind: "record-native-subagent-assignment", owner, assignment },
          () => {},
        ),
      ).toBe(true);
      return { signal: new AbortController().signal, assertCurrent: () => {}, release };
    });
    const { next, staleWrite } = await startupContext.run("startup lease", () =>
      store.withLease(identity, async () => ({
        next: await fixture(true, undefined, undefined, bindModelExecution),
        staleWrite: AsyncResource.bind(() =>
          store.mutate(identity, {
            kind: "patch",
            threadId: binding.threadId,
            patch: { model: "stale-callback" },
          }),
        ),
      })),
    );
    await expect(staleWrite()).rejects.toThrow("Lost Codex binding lease");
    expect(store.read(identity)).toEqual(binding);
    const final = '{"type":"response.completed","response":{"id":"synthetic-assignment"}}';
    transport.fetch.mockResolvedValue({
      response: new Response(final),
      release: async () => {},
    });
    const forwarded = kind === "WebSocket" ? await upstreamFixture(final) : [];
    let response: string | undefined;
    if (kind === "WebSocket") {
      const socket = connect(next.proxy);
      await once(socket, "open");
      const received = Promise.race([
        once(socket, "message").then(([bytes]) => bytes.toString()),
        once(socket, "close").then(() => undefined),
      ]);
      socket.send(JSON.stringify({ ...next.body, type: "response.create", model: "synthetic" }));
      response = await received;
    } else {
      const result = await post(next.proxy.baseUrl + "/responses", {
        ...next.body,
        model: "synthetic",
      });
      response = await result.text();
    }
    expect(observedStartup).toBeUndefined();
    expect(response).toBe(final);
    expect(bindModelExecution).toHaveBeenCalledOnce();
    expect(await store.readNativeSubagentAssignments?.(identity, owner)).toEqual([assignment]);
    if (kind === "HTTP") {
      expect(transport.fetch).toHaveBeenCalledOnce();
    } else {
      expect(forwarded).toHaveLength(1);
    }
    await expect(staleWrite()).rejects.toThrow("Lost Codex binding lease");
    expect(store.read(identity)).toEqual(binding);
  },
);

it("routes a thread URL's cache key per account from the startup prewarm handshake", async () => {
  const final = '{"type":"response.completed","response":{"id":"synthetic"}}';
  transport.fetch.mockImplementation(async () => ({
    response: new Response(final),
    release: async () => {},
  }));
  const forwarded = await upstreamFixture(final);
  const proxy = await createCodexInferenceProxy({
    upstream: new URL("https://chatgpt.com/backend-api/codex"),
    preserveCodexBackendRoutes: true,
    assertCurrent: () => {},
  });
  proxies.push(proxy);
  const controller = new AbortController();
  const cron = withCacheRoute(proxy.baseUrl, "openclaw-cron-job");
  // Codex gates its ChatGPT backend features on this suffix; the cache route never displaces it.
  expect(cron.endsWith("/backend-api/codex")).toBe(true);
  const turn = async (threadId: string) => ({
    model: "synthetic",
    input: [],
    client_metadata: {
      "x-codex-turn-metadata": JSON.stringify({
        thread_id: threadId,
        request_kind: "turn",
        [CODEX_INFERENCE_GENERATION_KEY]: (
          await proxy.context.register({
            threadId,
            text: "",
            signal: controller.signal,
            assertCurrent: () => {},
          })
        ).generation,
      }),
    },
  });
  const nativeHeaders = (threadId: string, account: string) => ({
    "session-id": threadId,
    "thread-id": threadId,
    ...(account ? { "chatgpt-account-id": account } : {}),
  });
  // Native startup prewarm dials before the run registers anything; its socket carries the turn.
  const socket = new WebSocket(cron.replace("http:", "ws:") + "/responses", {
    headers: nativeHeaders("cron-run-1", "account-a"),
  });
  cleanups.push(() => socket.terminate());
  await once(socket, "open");
  const first = (transport.wsHeaders[0] as Record<string, string>)["session-id"];
  expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(transport.dials[0]).toMatch(/^wss:\/\/chatgpt\.com\/backend-api\/codex\/responses$/);
  const answered = once(socket, "message");
  socket.send(JSON.stringify({ ...(await turn("cron-run-1")), type: "response.create" }));
  expect(String((await answered)[0])).toBe(final);
  expect([transport.dials.length, forwarded.length]).toEqual([1, 1]);

  const routedHttp = async (baseUrl: string, threadId: string, account = "account-a") => {
    const headers = { "content-type": "application/json", ...nativeHeaders(threadId, account) };
    const result = await post(baseUrl + "/responses", await turn(threadId), headers);
    expect(result.status).toBe(200);
    return transport.fetch.mock.lastCall?.[0].init.headers["session-id"];
  };
  // The next run of the same job lands on the first run's cache route.
  expect(await routedHttp(cron, "cron-run-2")).toBe(first);
  // Another account, or another agent's key, never shares it; keyless and unscoped stay native.
  expect(await routedHttp(cron, "cron-run-2", "account-b")).not.toBe(first);
  const otherAgent = withCacheRoute(proxy.baseUrl, "openclaw-cron-job-agent-b");
  expect(await routedHttp(otherAgent, "cron-run-3")).not.toBe(first);
  expect(await routedHttp(proxy.baseUrl, "chat")).toBe("chat");
  expect(await routedHttp(cron, "cron-run-2", "")).toBe("cron-run-2");
  expect(transport.fetch.mock.lastCall?.[0].url).toMatch(
    /^https:\/\/chatgpt\.com\/backend-api\/codex\/responses$/,
  );
  controller.abort();
});

it("keeps an upstream path that itself starts with a cache-shaped segment", async () => {
  transport.fetch.mockImplementation(async () => ({
    response: new Response("{}"),
    release: async () => {},
  }));
  const own = `/c-${"0".repeat(32)}`;
  const proxy = await createCodexInferenceProxy({
    upstream: new URL(`https://api.openai.com${own}`),
    assertCurrent: () => {},
  });
  proxies.push(proxy);
  const controller = new AbortController();
  const send = async (baseUrl: string, threadId: string) => {
    const { generation } = await proxy.context.register({
      threadId,
      text: "",
      signal: controller.signal,
      assertCurrent: () => {},
    });
    const metadata = { thread_id: threadId, request_kind: "turn" };
    const body = {
      model: "synthetic",
      input: [],
      client_metadata: {
        "x-codex-turn-metadata": JSON.stringify({
          ...metadata,
          [CODEX_INFERENCE_GENERATION_KEY]: generation,
        }),
      },
    };
    const headers = {
      "content-type": "application/json",
      "session-id": threadId,
      "chatgpt-account-id": "account-a",
    };
    expect((await post(baseUrl + "/responses", body, headers)).status).toBe(200);
    const sent = transport.fetch.mock.lastCall?.[0];
    return [sent?.url, sent?.init.headers["session-id"]];
  };
  expect(await send(proxy.baseUrl, "plain")).toEqual([
    `https://api.openai.com${own}/responses`,
    "plain",
  ]);
  const [url, routed] = await send(withCacheRoute(proxy.baseUrl, "job"), "keyed");
  expect(url).toBe(`https://api.openai.com${own}/responses`);
  expect(routed).not.toBe("keyed");
  controller.abort();
});

describe("private inference HTTP relay", () => {
  it("resolves host OAuth only for admitted Responses requests and refreshes once after 401", async () => {
    const observations: unknown[] = [];
    const observed = channel("openclaw.provider.responses");
    const receive = (value: unknown) => observations.push(value);
    observed.subscribe(receive);
    cleanups.push(() => observed.unsubscribe(receive));
    const resolve = vi.fn(async (forceRefresh: boolean) => ({
      token: forceRefresh ? "synthetic-refreshed" : "synthetic-access",
      assertCurrent: () => {},
    }));
    const { proxy, body } = await fixture(true, undefined, { resolve });
    transport.fetch.mockImplementation(async (args) => {
      args.beforeRequest();
      const bytes = await new Response(args.init.body).text();
      expect(JSON.parse(bytes).instructions).toBe("native base\n\nsynthetic persona");
      const first = args.init.headers.authorization === "Bearer synthetic-access";
      expect(args.init.headers).not.toHaveProperty("chatgpt-account-id");
      expect(args.init.headers).not.toHaveProperty("openai-organization");
      expect(args.init.headers).not.toHaveProperty("openai-project");
      return {
        response: new Response(first ? "expired" : "data: completed\n\n", {
          status: first ? 401 : 200,
        }),
        release: async () => {},
      };
    });
    for (const path of ["/models", "/responses/compact", "/responses?other=1"]) {
      expect((await post(proxy.baseUrl + path, body)).status).toBe(502);
    }
    const catalog = await fetch(
      `${proxy.baseUrl}/models?client_version=${CODEX_APP_SERVER_VERSION}`,
    );
    expect(catalog.status).toBe(502);
    await catalog.text();
    expect(transport.fetch).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    const result = await post(proxy.baseUrl + "/responses", body, {
      authorization: "Bearer local-placeholder",
      "chatgpt-account-id": "native-account",
      "openai-project": "native-project",
      "openai-organization": "native-org",
      "X-OpenAI-ChatPass-Test": "stale",
    });
    expect(result.status).toBe(200);
    expect(await result.text()).toBe("data: completed\n\n");
    expect(observations).toMatchObject([
      { kind: "request", id: expect.any(String) },
      { kind: "rejected", id: expect.any(String), status: 401 },
      { kind: "end" },
      { kind: "request", id: expect.any(String) },
      { kind: "response-chunk", chunk: "data: completed\n\n" },
      { kind: "end" },
    ]);
    const [first, rejected, ended, retry] = observations as Array<{ id: string }>;
    expect(rejected?.id).toBe(first?.id);
    expect(ended?.id).toBe(first?.id);
    expect(retry?.id).not.toBe(first?.id);
    expect(JSON.stringify(observations)).not.toMatch(
      /synthetic-access|synthetic-refreshed|native-account|native-project|native-org/u,
    );
    expect(resolve.mock.calls).toEqual([[false], [true]]);
    expect(transport.fetch).toHaveBeenCalledTimes(2);
    expect(
      transport.fetch.mock.calls.map(([args]) => args.init.headers["x-openai-chatpass-test"]),
    ).toEqual(["codex-direct", "codex-direct"]);
    expect(transport.fetch.mock.calls[1]?.[0].init.headers.authorization).toBe(
      "Bearer synthetic-refreshed",
    );
  });

  it.each(["OAuth grant", "empty context"])(
    "revalidates %s after asynchronous transport preparation",
    async (owner) => {
      const grant = new AbortController();
      const resolve = vi.fn(async () => ({
        token: "synthetic-access",
        assertCurrent: () => grant.signal.throwIfAborted(),
      }));
      const oauth = owner === "OAuth grant";
      const { proxy, controller, body } = await fixture(
        true,
        oauth ? undefined : "",
        oauth ? { resolve } : undefined,
      );
      let writes = 0;
      transport.fetch.mockImplementation(async (args) => {
        (oauth ? grant : controller).abort();
        args.beforeRequest();
        writes++;
        throw new Error("unexpected upstream write");
      });
      expect((await post(proxy.baseUrl + "/responses", body)).status).toBe(502);
      expect(transport.fetch).toHaveBeenCalledTimes(1);
      expect(writes).toBe(0);
    },
  );

  it("rejects unadmitted native prewarm for OAuth", async () => {
    const resolve = vi.fn();
    const { proxy } = await fixture(true, undefined, { resolve });
    const body = {
      generate: false,
      client_metadata: { "x-codex-turn-metadata": JSON.stringify({ request_kind: "prewarm" }) },
    };
    expect((await post(proxy.baseUrl + "/responses", body)).status).toBe(502);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("authorizes automatic compaction only with the current admitted generation", async () => {
    const resolve = vi.fn(async () => ({ token: "synthetic-access", assertCurrent: () => {} }));
    const { proxy, body, registration } = await fixture(true, undefined, { resolve });
    const compaction = {
      ...body,
      client_metadata: {
        thread_id: "root",
        "x-codex-turn-metadata": JSON.stringify({
          thread_id: "root",
          request_kind: "compaction",
          [CODEX_INFERENCE_GENERATION_KEY]: registration.generation,
        }),
      },
    };
    transport.fetch.mockImplementation(async (args) => {
      args.beforeRequest();
      expect(JSON.parse(await new Response(args.init.body).text()).instructions).toBe(
        "native base",
      );
      return { response: new Response("data: summary\n\n"), release: async () => {} };
    });
    expect((await post(proxy.baseUrl + "/responses", compaction)).status).toBe(200);
    registration.release();
    expect((await post(proxy.baseUrl + "/responses", compaction)).status).toBe(502);
    expect(resolve).toHaveBeenCalledOnce();
  });
  it("rejects missing private route authority and stale admitted generation without an upstream call", async () => {
    const { proxy, registration, body } = await fixture();
    const unknownRoute = new URL(proxy.baseUrl).origin + "/responses";
    const response = await post(unknownRoute, body);
    expect(response.status).toBe(502);
    registration.release();
    const stale = await post(proxy.baseUrl + "/responses", body);
    expect(stale.status).toBe(502);
    expect(await stale.text()).not.toContain("synthetic persona");
    expect(transport.fetch).not.toHaveBeenCalled();
  });

  it("passes native unauthorized responses through for native auth recovery", async () => {
    const { proxy, body } = await fixture();
    transport.fetch.mockResolvedValue({
      response: new Response("native unauthorized", { status: 401 }),
      release: async () => {},
    });
    const response = await post(proxy.baseUrl + "/responses", body);
    expect(transport.fetch).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(401);
    expect(await response.text()).toBe("native unauthorized");
  });
});

describe("private inference WebSocket relay", () => {
  it("does not decode ordinary deltas while preserving terminal JSON semantics", () => {
    const parse = vi.spyOn(JSON, "parse");
    try {
      for (const type of ["response.output_text.delta", "response.function_call_arguments.delta"]) {
        const frame = Buffer.from(JSON.stringify({ type, delta: "synthetic 🦞" }));
        const decode = vi.spyOn(frame, "toString");
        expect(isTerminalResponse(frame)).toBe(false);
        expect(decode).not.toHaveBeenCalled();
      }
      expect(parse).not.toHaveBeenCalled();
      for (const [wire, terminal] of [
        ['{"type":"response.completed","response":{"id":"synthetic"}}', true],
        ['{"type":"response.failed"}', true],
        ['{"type":"response.incomplete"}', true],
        [
          `{"metadata":"${"response.function_call_arguments.delta ".repeat(128)}","type":"response.incomplete"}`,
          true,
        ],
        ['{"type":"response.completed"}', false],
        ['{"type":"response.completed","response":{"id":1}}', false],
        ['{"type":"response.failed"', false],
        ['{"type":"response.failed","type":"response.output_text.delta"}', false],
        ['{"nested":{"type":"response.failed"}}', false],
        ['{"type":"delta","delta":"response.failed"}', false],
        ['{"type":"response.completed.extra","response":{"id":"synthetic"}}', false],
        ['{"type":"response.f"}', false],
        ['{"type":"response.', false],
        ['{"ty\\u0070e":"response.fa\\u0069led"}', true],
        ['{"type":"response.completed","response":{"id":"\\u0061"}}', true],
      ] as const) {
        expect(isTerminalResponse(Buffer.from(wire)), wire).toBe(terminal);
      }
    } finally {
      parse.mockRestore();
    }
  });

  it("rejects WebSocket OAuth without resolving a bearer or dialing upstream", async () => {
    const resolve = vi.fn();
    const { proxy } = await fixture(true, undefined, { resolve });
    const socket = connect(proxy);
    socket.on("error", () => {});
    await once(socket, "error");
    expect(resolve).not.toHaveBeenCalled();
    expect(transport.resolve).not.toHaveBeenCalled();
    expect(transport.dials).toEqual([]);
  });
  it.each(providerDnsCases)(
    "routes direct WebSocket provider DNS $address with allowed=$allowed",
    async ({ address, family, allowed }) => {
      const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/ssrf-runtime")>(
        "openclaw/plugin-sdk/ssrf-runtime",
      );
      const lookupFn = async () => [{ address, family }];
      transport.resolve.mockImplementation(
        async (
          hostname: string,
          options: Parameters<typeof actual.resolvePinnedHostnameWithPolicy>[1],
        ) => {
          const pinned = await actual.resolvePinnedHostnameWithPolicy(hostname, {
            ...options,
            lookupFn,
          });
          await expect(
            actual.resolvePinnedHostnameWithPolicy("other.example.com", {
              lookupFn,
              policy: options?.policy,
            }),
          ).rejects.toThrow("Blocked hostname (not in allowlist)");
          return pinned;
        },
      );
      const final = '{"type":"response.completed","response":{"id":"synthetic-response"}}';
      const received = allowed ? await upstreamFixture(final) : [];
      const { proxy, body } = await fixture();
      const socket = connect(proxy);
      if (allowed) {
        await once(socket, "open");
        const response = once(socket, "message");
        socket.send(JSON.stringify({ ...body, type: "response.create" }));
        expect((await response)[0].toString()).toBe(final);
        expect(received).toHaveLength(1);
        expect(transport.dials).toEqual(["wss://api.openai.com/v1/responses"]);
        return;
      }
      socket.on("error", () => {});
      const { response, text } = await rejectedResponse(socket);
      expect(response.statusCode).toBe(502);
      expect(text).toBe(
        "Codex parent-local inference transport failed; retry on a fresh connection.",
      );
      expect(transport.resolve).toHaveBeenCalledOnce();
      expect(transport.proxyAgent).toHaveBeenCalledOnce();
      expect(transport.dials).toEqual([]);
    },
  );

  it("rejects blocked hostnames before proxy or DNS work", async () => {
    const agent = proxyAgent();
    transport.proxyAgent.mockReturnValue(agent);
    const proxy = await createCodexInferenceProxy({
      upstream: new URL("https://service.internal/v1"),
      assertCurrent: () => {},
    });
    proxies.push(proxy);
    const socket = connect(proxy);
    await once(socket, "error");
    expect(transport.proxyAgent).not.toHaveBeenCalled();
    expect(transport.resolve).not.toHaveBeenCalled();
    expect(transport.dials).toEqual([]);
  });

  it.each([
    { proxied: false, localDnsUnavailable: false, withInstructions: true },
    { proxied: true, localDnsUnavailable: true, withInstructions: false },
  ])(
    "preserves WS deltas (proxy=$proxied, local DNS unavailable=$localDnsUnavailable, instructions=$withInstructions)",
    async ({ proxied, localDnsUnavailable, withInstructions }) => {
      const agent = proxyAgent();
      const destroy = vi.spyOn(agent, "destroy");
      transport.proxyAgent.mockReturnValue(proxied ? agent : undefined);
      if (localDnsUnavailable) {
        transport.resolve.mockRejectedValue(
          Object.assign(new Error("synthetic local DNS unavailable"), { code: "ENOTFOUND" }),
        );
      }
      const final = '{"type":"response.completed","response":{"id":"synthetic-response"}}';
      const received = await upstreamFixture(final, [
        "x-codex-turn-state: synthetic-turn-state",
        "x-reasoning-included: true",
        "openai-model: fixture-model",
      ]);
      const { proxy, registration, body } = await fixture(withInstructions);
      const socket = connect(proxy);
      let responseHeaders: IncomingHttpHeaders | undefined;
      socket.on("upgrade", (response) => {
        responseHeaders = response.headers;
      });
      await once(socket, "open");
      expect(responseHeaders).toMatchObject({
        "x-codex-turn-state": "synthetic-turn-state",
        "x-reasoning-included": "true",
        "openai-model": "fixture-model",
      });
      for (const input of [body.input, []]) {
        const response = Promise.race([
          once(socket, "message"),
          once(socket, "close").then(() => {
            throw new Error("inference relay closed before its response");
          }),
        ]);
        const wire = JSON.stringify(
          {
            ...body,
            type: "response.create",
            input,
            previous_response_id: "previous",
          },
          null,
          2,
        );
        const compose = vi.spyOn(AbortSignal, "any");
        try {
          socket.send(wire);
          expect((await response)[0].toString()).toBe(final);
          // Dispatch composes cancellation once; forwarding reuses the admitted signal.
          expect(compose).toHaveBeenCalledTimes(1);
        } finally {
          compose.mockRestore();
        }
      }
      const expected = {
        ...body,
        instructions: withInstructions ? "native base\n\nsynthetic persona" : "synthetic persona",
        type: "response.create",
        previous_response_id: "previous",
      };
      expect(received).toEqual([expected, { ...expected, input: [] }]);
      expect(transport.dials).toEqual(["wss://api.openai.com/v1/responses"]);
      expect(transport.resolve).toHaveBeenCalledTimes(proxied ? 0 : 1);
      if (proxied) {
        expect(transport.wsAgents[0] === agent).toBe(true);
      }
      const closed = once(socket, "close");
      registration.release();
      await closed;
      if (proxied) {
        expect(destroy).toHaveBeenCalled();
      }
    },
  );
});

it("preserves WebSocket connection error headers and body for native auth recovery", async () => {
  const body = JSON.stringify({
    error: { code: "synthetic_auth_expired", message: "refresh native auth" },
  });
  const server = createServer();
  server.on("upgrade", (_req, socket) => {
    socket.end(
      "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nWWW-Authenticate: Bearer synthetic-challenge\r\nRetry-After: 5\r\nContent-Length: " +
        Buffer.byteLength(body) +
        "\r\nConnection: close\r\n\r\n" +
        body,
    );
  });
  transport.upstream = "ws://127.0.0.1:" + (await listenOnLoopback(server));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });
  const { proxy } = await fixture();
  const socket = connect(proxy);
  socket.on("error", () => {});
  const { response, text } = await rejectedResponse(socket);
  expect(response.statusCode).toBe(401);
  expect(response.headers).toMatchObject({
    "www-authenticate": "Bearer synthetic-challenge",
    "retry-after": "5",
    "content-type": "application/json",
  });
  expect(text).toBe(body);
});

const nativeTerminal = JSON.stringify({
  type: "response.completed",
  response: {
    id: "result",
    status: "completed",
    output: [],
    usage: {
      input_tokens: 100,
      output_tokens: 5,
      total_tokens: 105,
      input_tokens_details: { cached_tokens: 90 },
    },
  },
});

const nativeEvidenceCases = [
  "previous-response",
  "unknown-500",
  "images",
  "guardian",
  "streamed-history",
  "excluded-error",
  "late-rejection",
  "query",
  "ws-warmup",
  "ws-error",
  "prewarm-scope",
] as const;
it.each(nativeEvidenceCases)(
  "captures final native evidence without changing transport settlement: %s",
  async (kind) => {
    const observer = channel("openclaw.provider.responses");
    const events: Array<Record<string, unknown>> = [];
    const receive = (value: unknown) => {
      if (isJsonObject(value)) {
        events.push(value);
      }
    };
    observer.subscribe(receive);
    cleanups.push(() => observer.unsubscribe(receive));
    const { proxy, body, registration, controller } = await fixture();
    if (
      [
        "streamed-history",
        "excluded-error",
        "late-rejection",
        "ws-warmup",
        "ws-error",
        "prewarm-scope",
      ].includes(kind)
    ) {
      const dirs = createTempDirHarness();
      const dir = await dirs.makeTempDir("native-stream-history-");
      const recorder: { startQaCacheObserver: (file: string) => () => void } = await import(
        await stageQaCacheObserver(dir)
      );
      const file = nodePath.join(dir, "wire.jsonl");
      const stop = recorder.startQaCacheObserver(file);
      cleanups.push(() => dirs.cleanup(), stop);
      const proof = (billed = 2) =>
        captureQaCacheContinuity({
          evidencePath: file,
          runtime: "codex",
          sessionIds: ["session"],
          expectedUsage: {
            inputTokens: billed * 10,
            outputTokens: billed * 5,
            totalTokens: billed * 105,
            cacheRead: billed * 90,
            cacheWrite: 0,
          },
        });
      if (kind === "ws-warmup" || kind === "ws-error" || kind === "prewarm-scope") {
        const turn = {
          ...body,
          model: "fixture-model",
          input: [{ role: "user", content: "retained warmup" }],
        };
        const warmup = {
          ...turn,
          generate: false,
          client_metadata: {
            thread_id: "root",
            "x-codex-turn-metadata": JSON.stringify({
              thread_id: "root",
              request_kind: "prewarm",
              [CODEX_INFERENCE_GENERATION_KEY]: registration.generation,
            }),
          },
        };
        await upstreamFixture((payload, index) => {
          if (isJsonObject(payload) && payload.generate === false) {
            return JSON.stringify(
              kind === "prewarm-scope"
                ? isJsonObject(payload.client_metadata) &&
                  payload.client_metadata.thread_id === "other"
                  ? { type: "error", status: 429, error: { message: "private-unrelated-error" } }
                  : { type: "response.created", response: { id: "warm" } }
                : kind !== "ws-error"
                  ? { type: "response.completed", response: { id: "warm" } }
                  : {
                      type: "error",
                      status: index === 1 ? 401 : 429,
                      error: { message: "private-provider-error" },
                    },
            );
          }
          const terminal = JSON.parse(nativeTerminal);
          terminal.response.id = "paid-" + index;
          if (kind === "ws-warmup" && index === 4) {
            delete terminal.response.usage;
          }
          return JSON.stringify(terminal);
        });
        let socket = connect(proxy);
        await once(socket, "open");
        const send = async (payload: object) => {
          const reply = once(socket, "message");
          socket.send(JSON.stringify({ type: "response.create", ...payload }));
          if (["error", "response.created"].includes(JSON.parse(String((await reply)[0])).type)) {
            const closed = once(socket, "close");
            socket.close();
            await closed;
            socket = connect(proxy);
            await once(socket, "open");
          }
        };
        observer.publish({ kind: "binding", id: registration.generation, sessionId: "session" });
        if (kind === "prewarm-scope") {
          const other = await proxy.context.register({
            threadId: "other",
            text: "synthetic persona",
            signal: controller.signal,
            assertCurrent: () => {},
          });
          observer.publish({ kind: "binding", id: other.generation, sessionId: "other-session" });
          await send({
            ...warmup,
            client_metadata: {
              thread_id: "other",
              "x-codex-turn-metadata": JSON.stringify({
                thread_id: "other",
                request_kind: "prewarm",
                [CODEX_INFERENCE_GENERATION_KEY]: other.generation,
              }),
            },
          });
          await send(turn);
          await send(turn);
          expect
            .soft(await proof(2))
            .toEqual({ comparisons: 1, evidenceComplete: true, failures: [] });
          await send(warmup);
          expect.soft(await proof(2)).toMatchObject({ evidenceComplete: false });
          expect(await fs.readFile(file, "utf8")).not.toContain("private-unrelated-error");
          return;
        }
        await send(warmup);
        await send(
          kind === "ws-warmup" ? { ...turn, input: [], previous_response_id: "warm" } : turn,
        );
        if (kind === "ws-warmup") {
          expect(await proof(1)).toEqual({ comparisons: 0, evidenceComplete: true, failures: [] });
          await send({ ...turn, input: [], previous_response_id: "paid-2" });
          expect(await proof(2)).toEqual({ comparisons: 1, evidenceComplete: true, failures: [] });
          await send({ ...turn, input: [], previous_response_id: "paid-3" });
          expect(await proof(2)).toMatchObject({ evidenceComplete: false });
        } else {
          await send(turn);
          expect(await proof(2)).toEqual({ comparisons: 1, evidenceComplete: true, failures: [] });
          await send(warmup);
          await send(turn);
          expect(await proof(3)).toMatchObject({ evidenceComplete: false });
          expect(await fs.readFile(file, "utf8")).not.toContain("private-provider-error");
        }
        return;
      }
      const item = {
        id: "rs_native",
        type: "reasoning",
        encrypted_content: "retained-ciphertext",
        summary: [],
      };
      const replay =
        kind === "streamed-history"
          ? {
              type: item.type,
              id: item.id,
              summary: item.summary,
              encrypted_content: item.encrypted_content,
              content: null,
            }
          : { ...item, content: null };
      let calls = 0;
      transport.fetch.mockImplementation(async (args) => {
        args.beforeRequest();
        calls++;
        const terminal = JSON.parse(nativeTerminal);
        terminal.response.id =
          kind === "excluded-error" && calls === 1 ? "excluded" : "native-" + calls;
        delete terminal.response.output;
        const frames =
          kind === "late-rejection" && [3, 5].includes(calls)
            ? [
                ...(calls === 5
                  ? [{ type: "response.output_text.delta", delta: "paid output" }]
                  : []),
                { type: "error", status: 400, error: { code: "previous_response_not_found" } },
              ]
            : kind !== "streamed-history" || calls <= 3
              ? [{ type: "response.output_item.done", output_index: 0, item }, terminal]
              : [terminal];
        const bytes = frames.map((event) => "data: " + JSON.stringify(event) + "\n\n").join("");
        return {
          response: new Response(bytes, {
            status: kind === "excluded-error" && calls === 1 ? 500 : 200,
          }),
          release: async () => {},
        };
      });
      const sendHistory = (input: unknown[], extra = {}) =>
        post(proxy.baseUrl + "/responses", { ...body, model: "fixture-model", input, ...extra });
      if (kind === "excluded-error") {
        const child = {
          ...body,
          model: "fixture-model",
          client_metadata: {
            thread_id: "child",
            "x-codex-turn-metadata": JSON.stringify({
              thread_id: "child",
              parent_thread_id: "root",
              request_kind: "turn",
            }),
          },
        };
        expect((await post(proxy.baseUrl + "/responses", child)).status).toBe(500);
        const childError = JSON.stringify({
          type: "error",
          status: 429,
          error: { message: "private-child-error" },
        });
        await upstreamFixture(childError);
        const socket = connect(proxy);
        await once(socket, "open");
        const response = once(socket, "message");
        socket.send(JSON.stringify({ ...child, type: "response.create" }));
        expect(String((await response)[0])).toBe(childError);
        const closed = once(socket, "close");
        socket.close();
        await closed;
      }
      for (const input of [[], [replay]]) {
        expect((await sendHistory(input)).status).toBe(200);
      }
      expect(await proof()).toMatchObject({ evidenceComplete: false });
      observer.publish({ kind: "binding", id: registration.generation, sessionId: "session" });
      expect(await proof()).toEqual({ comparisons: 1, evidenceComplete: true, failures: [] });
      if (kind === "late-rejection") {
        await sendHistory([], { previous_response_id: "native-2" });
        expect(await proof()).toEqual({ comparisons: 1, evidenceComplete: true, failures: [] });
        await sendHistory([replay, replay]);
        expect(await proof(3)).toEqual({ comparisons: 2, evidenceComplete: true, failures: [] });
        await sendHistory([], { previous_response_id: "native-4" });
      } else if (kind === "excluded-error") {
        expect((await sendHistory([], { previous_response_id: "excluded" })).status).toBe(200);
      } else {
        const evidence = await fs.readFile(file, "utf8");
        expect(evidence).not.toContain(registration.generation);
        for (const value of [item, replay]) {
          expect(evidence).toContain(
            createHash("sha256").update(JSON.stringify(value)).digest("hex"),
          );
        }
        const changed = { ...replay, encrypted_content: "changed-reasoning" };
        expect((await sendHistory([replay, changed])).status).toBe(200);
        expect(await proof(3)).toMatchObject({
          evidenceComplete: true,
          failures: ["Previous provider history was rewritten."],
        });
        expect((await sendHistory([replay, changed, replay])).status).toBe(200);
      }
      expect(await proof(3)).toMatchObject({
        evidenceComplete: false,
        failures: ["Provider request or receipt observation was incomplete."],
      });
      return;
    }
    const reply =
      kind === "previous-response"
        ? JSON.stringify({
            type: "error",
            status: 400,
            error: { code: "previous_response_not_found" },
          })
        : nativeTerminal;
    const modes =
      kind === "query"
        ? ["http", "ws"]
        : [kind === "previous-response" || kind === "guardian" ? "ws" : "http"];
    const queries = [
      "?route=private-one&credential=synthetic",
      "?route=private-one&credential=synthetic",
      "?route=private-two&credential=synthetic",
      "?route=private-two&credential=synthetic",
    ];
    const paths =
      kind === "guardian"
        ? ["/guardian", "/guardian-classifier"]
        : kind === "query"
          ? queries.map((query) => "/responses" + query)
          : [kind === "images" ? "/images/generations" : "/responses"];
    const upstream = modes.includes("ws") ? await upstreamFixture(reply) : [];
    const forwarded: unknown[] = [],
      targets: string[] = [],
      hints: (string | null)[] = [];
    const expectedHints = queries.map(
      (_, index) => "model=fixture-model;tier=" + (index === 3 ? "default" : "priority"),
    );
    transport.fetch.mockImplementation(async (args) => {
      args.beforeRequest();
      forwarded.push(JSON.parse(zstdDecompressSync(await readBody(args.init.body)).toString()));
      targets.push(String(args.url));
      hints.push(new Headers(args.init.headers).get("x-codex-routing-hint"));
      return {
        response: new Response(reply, { status: kind === "unknown-500" ? 500 : 200 }),
        release: async () => {},
      };
    });
    for (const mode of modes) {
      for (const [index, path] of paths.entries()) {
        const headers: Record<string, string> =
          kind === "query" ? { "x-codex-routing-hint": expectedHints[index]! } : {};
        if (mode === "http") {
          const response = await post(
            proxy.baseUrl + path,
            zstdCompressSync(JSON.stringify(body)),
            { ...headers, "content-encoding": "zstd", authorization: "Bearer native-secret" },
          );
          expect(await response.text()).toBe(reply);
        } else {
          const socket = connect(proxy, path, headers);
          await once(socket, "open");
          const received = once(socket, "message");
          socket.send(JSON.stringify({ ...body, type: "response.create" }));
          expect(String((await received)[0])).toBe(reply);
        }
      }
    }
    if (kind === "images" || kind === "guardian") {
      expect(events).toEqual([]);
      return;
    }
    const requests = events.filter((e) => e.kind === "request");
    expect(requests.map((e) => JSON.parse(String(e.body)))).toEqual([...forwarded, ...upstream]);
    for (const [index, event] of requests.entries()) {
      expect(event).toMatchObject({ runtime: "codex", generation: expect.any(String) });
      const output = events.filter((e) => e.id === event.id);
      expect(
        index < forwarded.length
          ? output
              .filter((e) => e.kind === "response-chunk")
              .map((e) => e.chunk)
              .join("")
          : output.find((e) => e.kind === "response")?.body,
      ).toBe(reply);
    }
    expect(events.some((e) => e.kind === "rejected")).toBe(false);
    expect(events.some((e) => e.kind === "error")).toBe(kind === "unknown-500");
    expect(JSON.stringify(events)).not.toMatch(/private-one|private-two|credential|native-secret/);
    if (kind === "query") {
      expect(targets.map((url) => new URL(url).search)).toEqual(queries);
      expect(transport.dials.map((url) => new URL(url).search)).toEqual(queries);
      expect(hints).toEqual(expectedHints);
      expect(
        transport.wsHeaders.map((headers) =>
          isJsonObject(headers) ? headers["x-codex-routing-hint"] : undefined,
        ),
      ).toEqual(expectedHints);
      for (const offset of [0, queries.length]) {
        expect(requests[offset]?.affinity).toBe(requests[offset + 1]?.affinity);
        expect(requests[offset + 1]?.affinity).not.toBe(requests[offset + 2]?.affinity);
        expect(requests[offset + 2]?.affinity).not.toBe(requests[offset + 3]?.affinity);
      }
      expect(requests[0]?.affinity).toBe(requests[queries.length]?.affinity);
      expect(JSON.stringify(events)).not.toContain(expectedHints[0]);
    }
  },
);
