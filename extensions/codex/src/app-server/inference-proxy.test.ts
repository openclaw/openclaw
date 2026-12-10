import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import { once } from "node:events";
import { Agent, createServer, request, type IncomingHttpHeaders } from "node:http";
import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import type { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import {
  type ClientOptions,
  WebSocket,
  WebSocketServer,
} from "openclaw/plugin-sdk/websocket-runtime";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { listenOnLoopback } from "../../../test-support/hanging-loopback-server.js";
import { withCacheRoute } from "./inference-cache-route.js";
import { CODEX_INFERENCE_GENERATION_KEY } from "./inference-context.js";
import { isTerminalResponse } from "./inference-dispatch.js";
import { REQUEST_TIMEOUT_MS } from "./inference-proxy-http.js";
import { createCodexInferenceProxy, type CodexInferenceProxy } from "./inference-proxy.js";
import { createCodexNativeSubagentHistoryOwner } from "./native-subagent-history-owner.js";
import { createCodexTestBindingStore } from "./session-binding.test-helpers.js";
import { CODEX_APP_SERVER_VERSION } from "./version.js";

const waitForPublication = vi.hoisted(() =>
  vi.fn<(error: unknown, options: { signal: AbortSignal }) => Promise<boolean>>(),
);
vi.mock("openclaw/plugin-sdk/provider-auth-runtime", async (original) => ({
  ...(await original<typeof import("openclaw/plugin-sdk/provider-auth-runtime")>()),
  waitForAuthProfileCredentialPublication: waitForPublication,
}));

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
  waitForPublication.mockReset().mockResolvedValue(false);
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

function connect(proxy: CodexInferenceProxy) {
  const socket = new WebSocket(proxy.baseUrl.replace("http:", "ws:") + "/responses");
  cleanups.push(() => socket.terminate());
  return socket;
}

function proxyAgent() {
  const agent = new Agent();
  cleanups.push(() => agent.destroy());
  return agent;
}

async function upstreamFixture(final: string, headers: string[] = []) {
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
      socket.send(final);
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
      req.end(JSON.stringify(body));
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

  async function publicationFixture(
    bindModelExecution?: Parameters<typeof createCodexInferenceProxy>[0]["bindModelExecution"],
  ) {
    const pending = new Error(
      "Auth profile credential authority is unavailable; retry after owner recovery",
    );
    const blocked = {
      token: "synthetic-before-publication",
      assertCurrent: vi.fn(() => {
        throw pending;
      }),
    };
    const current = { token: "synthetic-after-publication", assertCurrent: () => {} };
    const resolve = vi.fn(async (_forceRefresh: boolean) => current).mockResolvedValueOnce(blocked);
    waitForPublication.mockImplementation(async (error) => error === pending);
    const { proxy, body } = await fixture(true, undefined, { resolve }, bindModelExecution);
    const writes: Array<{ authorization: string | null; body: string }> = [];
    const forward = async (args: Parameters<typeof fetchWithSsrFGuard>[0], status = 200) => {
      args.beforeRequest?.();
      writes.push({
        authorization: new Headers(args.init?.headers).get("authorization"),
        body: await new Response(args.init?.body).text(),
      });
      return { response: new Response("synthetic", { status }), release: async () => {} };
    };
    transport.fetch.mockImplementation((args) => forward(args));
    const url = proxy.baseUrl + "/responses";
    const send = () => post(url, body);
    return { pending, blocked, current, resolve, writes, forward, url, body, send };
  }

  function publicationClock() {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const start = Date.UTC(2026, 0, 1);
    vi.setSystemTime(start);
    // Node's native timeout uses a timer captured before the fake clock is installed.
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((delay) => {
      const controller = new AbortController();
      setTimeout(() => {
        controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
      }, delay);
      return controller.signal;
    });
    onTestFinished(() => {
      timeout.mockRestore();
      vi.useRealTimers();
    });
    const expire = (remainingMs = -1) => vi.setSystemTime(start + REQUEST_TIMEOUT_MS - remainingMs);
    return { expire, timeout };
  }

  it("sends once with the credential read after publication", async () => {
    const { send, pending, writes, resolve } = await publicationFixture();
    expect((await send()).status).toBe(200);
    expect(waitForPublication).toHaveBeenCalledOnce();
    expect(waitForPublication.mock.calls[0]?.[0]).toBe(pending);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.authorization).toBe("Bearer synthetic-after-publication");
    expect(resolve.mock.calls).toEqual([[false], [false]]);
  });

  it("refuses a publication whose owner was revoked without writing", async () => {
    const { send, resolve, writes } = await publicationFixture();
    waitForPublication.mockRejectedValue(new Error("owner revoked"));
    expect((await send()).status).toBe(502);
    expect(waitForPublication).toHaveBeenCalledOnce();
    expect(resolve).toHaveBeenCalledOnce();
    expect(writes).toHaveLength(0);
  });

  it("refuses unknown authority without writing", async () => {
    const { send, blocked, pending, resolve, writes } = await publicationFixture();
    const unknown = new Error(pending.message);
    blocked.assertCurrent.mockImplementationOnce(() => {
      throw unknown;
    });
    expect((await send()).status).toBe(502);
    expect(waitForPublication).toHaveBeenCalledOnce();
    expect(waitForPublication.mock.calls[0]?.[0]).toBe(unknown);
    expect(resolve).toHaveBeenCalledOnce();
    expect(writes).toHaveLength(0);
  });

  it("aborts the wait signal on client disconnect and discards late settlement", async () => {
    publicationClock();
    const released = createDeferred();
    const { url, body, resolve, writes } = await publicationFixture(() => ({
      signal: new AbortController().signal,
      assertCurrent: () => {},
      release: () => released.resolve(),
    }));
    const entered = createDeferred<AbortSignal>();
    const settled = createDeferred<boolean>();
    waitForPublication.mockImplementation(async (_error, { signal }) => {
      entered.resolve(signal);
      return settled.promise;
    });
    const req = request(url, { method: "POST", agent: false }, (res) => res.resume());
    req.on("error", () => {});
    onTestFinished(() => {
      req.destroy();
      settled.resolve(true);
    });
    const closed = new Promise<void>((finish) => {
      req.once("close", finish);
    });
    req.end(JSON.stringify({ ...body, model: "synthetic" }));
    const signal = await Promise.race([entered.promise, closed]);
    expect(waitForPublication).toHaveBeenCalledOnce();
    if (!signal) {
      throw new Error("client closed before the publication wait was entered");
    }
    expect(signal.aborted).toBe(false);
    const aborted = once(signal, "abort");
    req.destroy();
    await Promise.all([closed, aborted]);
    expect(signal.aborted).toBe(true);
    settled.resolve(true);
    await released.promise;
    expect(resolve).toHaveBeenCalledOnce();
    expect(writes).toHaveLength(0);
  });

  it("skips publication wait when the request deadline has expired", async () => {
    const { expire } = publicationClock();
    const { send, pending, blocked, writes } = await publicationFixture();
    blocked.assertCurrent.mockImplementationOnce(() => {
      expire();
      throw pending;
    });
    expect((await send()).status).toBe(502);
    expect(writes).toHaveLength(0);
    expect(waitForPublication).not.toHaveBeenCalled();
  });

  it("aborts publication wait when its remaining budget elapses", async () => {
    const { expire, timeout } = publicationClock();
    const { send, pending, blocked, resolve, writes } = await publicationFixture();
    const remainingMs = 40;
    blocked.assertCurrent.mockImplementationOnce(() => {
      expire(remainingMs);
      throw pending;
    });
    const entered = createDeferred<AbortSignal>();
    const stopWaiting = new AbortController();
    onTestFinished(() => stopWaiting.abort());
    waitForPublication.mockImplementation(async (_error, { signal }) => {
      const aborted = once(signal, "abort", { signal: stopWaiting.signal });
      entered.resolve(signal);
      await aborted;
      signal.throwIfAborted();
      return false;
    });
    const response = send();
    const signal = await Promise.race([
      entered.promise,
      response.then(({ status }) => {
        throw new Error(`request ended with status ${status} before entering the publication wait`);
      }),
    ]);
    expect(timeout).toHaveBeenLastCalledWith(remainingMs);
    vi.advanceTimersByTime(remainingMs - 1);
    expect(signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toMatchObject({ name: "TimeoutError" });
    expect((await response).status).toBe(502);
    expect(waitForPublication).toHaveBeenCalledOnce();
    expect(resolve).toHaveBeenCalledOnce();
    expect(writes).toHaveLength(0);
  });

  it("discards settlement after the deadline before resolving credentials again", async () => {
    const { expire } = publicationClock();
    const { send, resolve, writes } = await publicationFixture();
    waitForPublication.mockImplementation(async () => {
      expire();
      return true;
    });
    const result = await send();
    expect(waitForPublication).toHaveBeenCalledOnce();
    expect(resolve).toHaveBeenCalledOnce();
    expect(writes).toHaveLength(0);
    expect(result.status).toBe(502);
  });

  it("discards credentials resolved after the deadline", async () => {
    const { expire } = publicationClock();
    const { send, resolve, current, writes } = await publicationFixture();
    resolve.mockImplementationOnce(async () => {
      expire();
      return current;
    });
    const result = await send();
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(transport.fetch).toHaveBeenCalledOnce();
    expect(writes).toHaveLength(0);
    expect(result.status).toBe(502);
  });

  it("checks the deadline again after transport preparation", async () => {
    const { expire } = publicationClock();
    const { send, forward, writes } = await publicationFixture();
    transport.fetch.mockImplementation(async (args) => {
      if (transport.fetch.mock.calls.length === 2) {
        expire();
      }
      return await forward(args);
    });
    const result = await send();
    expect(transport.fetch).toHaveBeenCalledTimes(2);
    expect(writes).toHaveLength(0);
    expect(result.status).toBe(502);
  });

  it("rejects a pending credential after dispatch without waiting", async () => {
    const { send, resolve, current, pending, writes } = await publicationFixture();
    resolve.mockReset().mockResolvedValue({
      ...current,
      assertCurrent: () => {
        if (writes.length > 0) {
          throw pending;
        }
      },
    });
    const result = await send();
    expect(waitForPublication).not.toHaveBeenCalled();
    expect(writes).toHaveLength(1);
    expect(result.status).toBe(502);
    expect(transport.fetch).toHaveBeenCalledOnce();
  });

  it("waits on the 401 retry and sends the same body with fresh credentials", async () => {
    const { send, forward, resolve, current, blocked, writes } = await publicationFixture();
    resolve
      .mockReset()
      .mockResolvedValueOnce({ ...current, token: "synthetic-before-401" })
      .mockResolvedValueOnce(blocked)
      .mockResolvedValue(current);
    transport.fetch.mockImplementation((args) => forward(args, writes.length === 0 ? 401 : 200));
    expect((await send()).status).toBe(200);
    expect(writes).toHaveLength(2);
    expect(transport.fetch).toHaveBeenCalledTimes(3);
    expect(resolve.mock.calls).toEqual([[false], [true], [false]]);
    expect(writes[1]?.body).toBe(writes[0]?.body);
    expect(writes[1]?.authorization).toBe("Bearer synthetic-after-publication");
  });

  it("never waits again for a transport error after the 401 retry was sent", async () => {
    const { send, forward, resolve, pending, writes } = await publicationFixture();
    transport.fetch.mockImplementation(async (args) => {
      const result = await forward(args, 401);
      if (writes.length === 2) {
        throw pending;
      }
      return result;
    });
    const result = await send();
    expect(writes).toHaveLength(2);
    expect(waitForPublication).toHaveBeenCalledOnce();
    expect(resolve).toHaveBeenCalledTimes(3);
    expect(result.status).toBe(502);
  });

  it("refuses a second pending publication in the same attempt without writing", async () => {
    const { send, resolve, blocked, writes } = await publicationFixture();
    resolve.mockResolvedValueOnce(blocked);
    expect((await send()).status).toBe(502);
    expect(waitForPublication).toHaveBeenCalledOnce();
    expect(writes).toHaveLength(0);
  });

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
