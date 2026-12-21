import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { setTimeout as waitRealMs } from "node:timers/promises";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { resolveAgentDir } from "../agents/agent-scope-config.js";
import {
  createApiKeyCredential,
  createAuthProfileStoreFixture,
} from "../agents/auth-profiles/credential-fixtures.test-support.js";
import { prepareSharedAuthStoreOwnershipForNative } from "../agents/auth-profiles/path-resolve.native.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  replaceRuntimeAuthProfileStoreSnapshots,
} from "../agents/auth-profiles/runtime-snapshots.js";
import { prepareLocalAiRouterCall } from "../agents/llama-cpp-router.js";
import {
  ensureModelProviderLocalService,
  stopManagedProviderLocalServices,
} from "../agents/provider-local-service.js";
import { createProviderLocalServiceTestFixture } from "../agents/provider-local-service.test-support.js";
import { stopActiveManagedProviderLocalServices } from "../agents/provider-runtime-lifecycle.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { Model } from "../llm/types.js";
import { createDeferredCore } from "../shared/deferred.js";

const rows = vi.hoisted(() => new Map<string, SessionEntry>());
const leases = vi.hoisted(() => ({ taken: vi.fn(), released: vi.fn() }));
const preloadLog = vi.hoisted(() => vi.fn());
/** The turns' credential lookups, counted: the one numbered `heldAt` waits for `held`. */
const credentials = vi.hoisted(() => ({
  calls: 0,
  heldAt: 0,
  held: undefined as Promise<unknown> | undefined,
  reached: vi.fn(),
  lookups: [] as Promise<unknown>[],
}));
const released = vi.hoisted(() => ({ load: undefined as (() => void) | undefined }));
const routerChecks = vi.hoisted(() => [] as Promise<boolean>[]);

vi.mock("../agents/llama-cpp-router.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/llama-cpp-router.js")>();
  return {
    ...actual,
    isLocalAiRouter: (...args: Parameters<typeof actual.isLocalAiRouter>) => {
      const checked = actual.isLocalAiRouter(...args);
      routerChecks.push(checked);
      return checked;
    },
  };
});

vi.mock("../infra/net/fetch-guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/net/fetch-guard.js")>();
  return {
    ...actual,
    fetchConfiguredLocalOriginWithSsrFGuard: async (
      params: Parameters<typeof actual.fetchConfiguredLocalOriginWithSsrFGuard>[0],
    ) => {
      const result = await actual.fetchConfiguredLocalOriginWithSsrFGuard(params);
      return {
        ...result,
        release: async () => {
          await result.release();
          if (params.url.endsWith("/models/load")) {
            released.load?.();
          }
        },
      };
    },
  };
});
vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const logger = actual.createSubsystemLogger(subsystem);
      return subsystem === "gateway/local-model-preload"
        ? { ...logger, debug: preloadLog }
        : logger;
    },
  };
});
vi.mock("./session-utils-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-utils-store.js")>()),
  loadGatewaySessionEntryReadOnlyAsync: async (sessionKey: string) => ({
    canonicalKey: sessionKey,
    entry: rows.get(sessionKey),
  }),
}));
vi.mock("../acp/runtime/session-meta-readonly.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../acp/runtime/session-meta-readonly.js")>()),
  readAcpSessionMetaForEntryAsync: async () => undefined,
}));
vi.mock("./session-utils-store-lineage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-utils-store-lineage.js")>()),
  prepareGatewaySessionEntryReader: async () => (key: string) => rows.get(key),
}));
vi.mock("../agents/provider-local-service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/provider-local-service.js")>();
  return {
    ...actual,
    // The real lease, watched: which model it counts and when the preload lets go of it.
    leaseHealthyLocalAiModel: async (
      ...args: Parameters<typeof actual.leaseHealthyLocalAiModel>
    ) => {
      const leased = await actual.leaseHealthyLocalAiModel(...args);
      if ("skip" in leased) {
        return leased;
      }
      leases.taken(args[0]);
      return {
        lease: {
          ...leased.lease,
          release: (refused?: boolean) => {
            leases.released();
            leased.lease.release(refused);
          },
        },
      };
    },
  };
});
vi.mock("../agents/model-auth-provider.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/model-auth-provider.js")>();
  return {
    ...actual,
    resolveScopedAuthProfileStoreAsync: (
      ...args: Parameters<typeof actual.resolveScopedAuthProfileStoreAsync>
    ) => {
      const started = (async () => {
        credentials.calls += 1;
        if (credentials.calls === credentials.heldAt) {
          credentials.reached();
          await credentials.held;
        }
        return await actual.resolveScopedAuthProfileStoreAsync(...args);
      })();
      credentials.lookups.push(started);
      return started;
    },
    resolveProviderEntryApiKeyAuth: (
      ...args: Parameters<typeof actual.resolveProviderEntryApiKeyAuth>
    ) => {
      const started = actual.resolveProviderEntryApiKeyAuth(...args);
      credentials.lookups.push(started);
      return started;
    },
  };
});

import { preloadShownChatModel } from "./chat-open-preload.js";

const CHAT = "agent:main:dashboard:chat";
const HEALTH = "GET /health  no key";
const LOAD = 'POST /models/load {"model":"qwen"} Bearer router-key';
const READY = "GET /props?model=qwen  Bearer router-key";
const UNLOAD = 'POST /models/unload {"model":"qwen"} Bearer router-key';
/** The headers of a turn's request to the app's router: the provider's key. */
const TURN = { authorization: "Bearer router-key" };
/** waitFor's 1 s default; a worker's first preload has taken longer (cause not established). */
const ROUTER_REQUESTS_WAIT = { timeout: 5_000 };
const MINUTE = 60_000;
const FINISHED = "Local model preload finished: llamacpp/qwen";

function modelRow(fields: Record<string, unknown> = {}) {
  return {
    id: "qwen",
    name: "qwen",
    reasoning: false,
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_768,
    maxTokens: 2_048,
    ...fields,
  };
}

/** The provider entry the app writes for its router, as the e2e harness copies it. */
function appConfig(port: number, apiPath = "/v1"): OpenClawConfig {
  return {
    agents: { defaults: { model: { primary: "llamacpp/qwen" } } },
    models: {
      providers: {
        llamacpp: {
          baseUrl: `http://127.0.0.1:${port}${apiPath}`,
          api: "openai-completions",
          apiKey: "router-key",
          models: [modelRow()],
        },
      },
    },
  };
}

function app(cfg: OpenClawConfig): ModelProviderConfig {
  return cfg.models!.providers!.llamacpp!;
}

/** A request of a Send to the app's router, as a turn's transport leases its model. */
function sendModel(port: number): Model {
  return {
    id: "qwen",
    name: "qwen",
    provider: "llamacpp",
    api: "openai-completions",
    baseUrl: `http://127.0.0.1:${port}/v1`,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    maxTokens: 2_048,
  };
}

/** A Send to the app's router: its transport leases the model, then sends the request directly. */
async function sendTo(port: number, headers?: HeadersInit) {
  const lease = await ensureModelProviderLocalService(sendModel(port), headers);
  lease?.dispatched?.();
  await Promise.all(routerChecks.splice(0));
  return lease;
}

describe("preloadShownChatModel with the app's Local AI", () => {
  const fixture = createProviderLocalServiceTestFixture();
  const servers: (http.Server | net.Server)[] = [];
  // A router call's first credential lookup imports the turns' code and opens the auth store: on
  // a busy machine that alone can outlast the waits for a request below. Nothing is sent here.
  beforeAll(async () => {
    const baseUrl = "http://127.0.0.1:9/v1";
    await prepareLocalAiRouterCall(
      appConfig(9),
      { provider: "llamacpp", id: "qwen", baseUrl },
      undefined,
    );
  });
  beforeEach(() => {
    rows.clear();
    credentials.calls = 0;
    credentials.heldAt = 0;
    credentials.held = undefined;
    credentials.reached.mockClear();
    credentials.lookups.length = 0;
    released.load = undefined;
    leases.taken.mockClear();
    leases.released.mockClear();
    preloadLog.mockClear();
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    clearRuntimeAuthProfileStoreSnapshots();
    for (const server of servers.splice(0)) {
      if (server instanceof http.Server) {
        server.closeAllConnections();
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    await stopManagedProviderLocalServices();
    clearRuntimeConfigSnapshot();
    routerChecks.length = 0;
    await fixture.cleanup();
  });

  /** A plain HTTP_PROXY in the environment that counts the connections it gets and answers none. */
  async function environmentProxy() {
    const server = net.createServer((socket) => {
      socket.destroy();
    });
    servers.push(server);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const name of ["http_proxy", "HTTP_PROXY"]) {
      vi.stubEnv(name, url);
    }
    for (const name of ["https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"]) {
      vi.stubEnv(name, "");
    }
    for (const name of ["no_proxy", "NO_PROXY"]) {
      vi.stubEnv(name, "");
    }
  }

  /** A stand-in for the app's router; `answer` gets each request once its body has arrived. */
  async function router(
    answer: (req: http.IncomingMessage, res: http.ServerResponse) => void = (_req, res) =>
      res.end("{}"),
  ) {
    const requests: string[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString()));
      req.on("end", () => {
        if (req.method === "GET" && req.url === "/models") {
          const ids = ["qwen", "llamacpp/qwen", "big"];
          res.end(JSON.stringify({ data: ids.map((id) => ({ id, status: { value: "loaded" } })) }));
          return;
        }
        requests.push(`${req.method} ${req.url} ${body} ${req.headers.authorization ?? "no key"}`);
        answer(req, res);
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    return { port: (server.address() as AddressInfo).port, requests };
  }

  /** A router that never answers requests to `path`. */
  function silentOn(path: string) {
    return (req: http.IncomingMessage, res: http.ServerResponse) => {
      if (!req.url?.startsWith(path)) {
        res.end("{}");
      }
    };
  }

  /** A router that answers `path` with `status` and everything else with 200. */
  function answering(path: string, status: number) {
    return (req: http.IncomingMessage, res: http.ServerResponse) => {
      res.statusCode = req.url?.startsWith(path) ? status : 200;
      res.end("{}");
    };
  }

  /** A router that redirects `path` to another of its own paths and answers everything else. */
  function redirecting(path: string) {
    return (req: http.IncomingMessage, res: http.ServerResponse) => {
      if (req.url?.startsWith(path)) {
        res.statusCode = 307;
        res.setHeader("location", "/v1/elsewhere");
      }
      res.end("{}");
    };
  }

  it.each([
    { name: "a shown chat", sessionKey: CHAT, apiPath: "/v1" },
    { name: "a New chat page", sessionKey: undefined, apiPath: "/v1" },
    // The router's own routes stay at its root under any API path.
    { name: "a base URL ending in a slash", sessionKey: CHAT, apiPath: "/v1/" },
  ])(
    "checks the router's health, loads the model of $name and holds it until the router is ready",
    async ({ sessionKey, apiPath }) => {
      rows.set(CHAT, { sessionId: "session-1", updatedAt: 1, chatType: "direct" });
      const ready = createDeferredCore();
      const server = await router((req, res) => {
        void (req.url?.startsWith("/props") ? ready.promise : Promise.resolve()).then(() =>
          res.end("{}"),
        );
      });

      const preload = preloadShownChatModel({
        getConfig: () => appConfig(server.port, apiPath),
        agentId: "main",
        sessionKey,
      });

      await vi.waitFor(
        () => expect(server.requests).toEqual([HEALTH, LOAD, READY]),
        ROUTER_REQUESTS_WAIT,
      );
      expect(leases.taken).toHaveBeenCalledWith({
        provider: "llamacpp",
        id: "qwen",
        baseUrl: `http://127.0.0.1:${server.port}${apiPath}`,
      });
      expect(leases.released).not.toHaveBeenCalled();
      ready.resolve(undefined);
      await preload;
      expect(leases.released).toHaveBeenCalledTimes(1);
      expect(preloadLog).toHaveBeenCalledWith("Local model preload finished: llamacpp/qwen");
    },
  );

  it.each<{
    name: string;
    sessionKey?: string;
    model?: string;
    entry?: Partial<SessionEntry>;
    edit?: (cfg: OpenClawConfig) => void;
    reason: string;
  }>([
    {
      name: "a chat whose auth profile you chose",
      sessionKey: CHAT,
      entry: { authProfileOverride: "llamacpp:b", authProfileOverrideSource: "user" },
      reason: "the chat uses an auth profile of its own",
    },
    {
      name: "a New chat page that picked an auth profile",
      model: "llamacpp/qwen@llamacpp:b",
      reason: "the chat uses an auth profile of its own",
    },
    {
      name: "a llama.cpp model that is not the app's",
      sessionKey: CHAT,
      edit: (cfg) => void (app(cfg).headers = { "X-Key": "k" }),
      reason: "the model has no managed local server",
    },
  ])("asks the router nothing for $name", async ({ sessionKey, model, entry, edit, reason }) => {
    rows.set(CHAT, { sessionId: "session-1", updatedAt: 1, ...entry } as SessionEntry);
    const server = await router();
    const cfg = appConfig(server.port);
    edit?.(cfg);

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main", sessionKey, model });

    expect(server.requests).toEqual([]);
    expect(leases.taken).not.toHaveBeenCalled();
    expect(preloadLog).toHaveBeenCalledWith(`Local model preload skipped: ${reason}`);
  });

  // Lookups: 1 = health check, 2 = load, 3 = readiness check.
  it.each(
    [
      { call: "health check", heldAt: 1, sent: [] as string[] },
      { call: "load", heldAt: 2, sent: [HEALTH] },
      { call: "readiness check", heldAt: 3, sent: [HEALTH, LOAD] },
    ].flatMap((held) => [
      { ...held, change: "an environment proxy appears" },
      { ...held, change: "the app publishes a change" },
    ]),
  )("sends no $call when $change while the call is prepared", async ({ heldAt, sent, change }) => {
    const server = await router();
    let published = appConfig(server.port);
    setRuntimeConfigSnapshot(published);
    const lookedUp = createDeferredCore();
    credentials.heldAt = heldAt;
    credentials.held = lookedUp.promise;
    const preload = preloadShownChatModel({ getConfig: () => published, agentId: "main" });
    await vi.waitFor(() => expect(credentials.reached).toHaveBeenCalled(), ROUTER_REQUESTS_WAIT);

    if (change === "the app publishes a change") {
      const next = appConfig(server.port);
      app(next).request = { allowPrivateNetwork: false };
      published = next;
      setRuntimeConfigSnapshot(next);
    } else {
      await environmentProxy();
    }
    lookedUp.resolve(undefined);
    await preload;
    clearRuntimeConfigSnapshot();
    await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });

    expect(server.requests).toEqual(sent);
  });

  it.each([
    { name: "the shared store's, for the default agent", agentId: "main", line: FINISHED },
    { name: "only the chat's agent's store's", agentId: "work", line: FINISHED },
    {
      name: "of another provider",
      provider: "openai",
      line: expect.stringMatching(
        /^Local model preload skipped: the provider's credential did not resolve: /u,
      ),
    },
    {
      name: "holding a marker",
      key: "ollama-local",
      line: "Local model preload skipped: the provider's credential is not a key",
    },
  ])(
    "sends the key of the auth profile the provider's key names, or nothing: $name",
    async ({ agentId = "main", provider = "llamacpp", key = "actual-key", line }) => {
      const server = await router();
      const cfg = appConfig(server.port);
      // `main` stays the default agent: `work` is a chat's own agent, not the default one.
      cfg.agents!.entries = { main: {}, work: {} };
      app(cfg).apiKey = "router-profile";
      setRuntimeConfigSnapshot(cfg);
      prepareSharedAuthStoreOwnershipForNative();
      const profile = createAuthProfileStoreFixture({
        "router-profile": createApiKeyCredential(provider, key),
      });
      replaceRuntimeAuthProfileStoreSnapshots(
        agentId === "main"
          ? [{ store: profile }]
          : [
              { store: createAuthProfileStoreFixture({}) },
              { agentDir: resolveAgentDir(cfg, agentId), store: profile },
            ],
      );

      await preloadShownChatModel({ getConfig: () => cfg, agentId });
      clearRuntimeConfigSnapshot();
      await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });

      expect(server.requests).toEqual(
        line === FINISHED
          ? [
              HEALTH,
              'POST /models/load {"model":"qwen"} Bearer actual-key',
              "GET /props?model=qwen  Bearer actual-key",
              'POST /models/unload {"model":"qwen"} Bearer actual-key',
            ]
          : [],
      );
      expect(preloadLog).toHaveBeenCalledWith(line);
    },
  );

  it.each([
    { name: "has the no-auth marker as its key", fields: { apiKey: "custom-local" } },
    { name: "sends none (auth none)", fields: { auth: "none", apiKey: undefined } },
    { name: "sends none (auth none) despite its key", fields: { auth: "none" } },
  ])(
    "sends no key from a turn to the Gateway's stop for a provider that $name",
    async ({ fields }) => {
      const server = await router();
      const cfg = appConfig(server.port);
      Object.assign(app(cfg), fields);
      cfg.models!.localModels = { unloadAfterMs: { pluggedIn: MINUTE, onBattery: MINUTE } };
      setRuntimeConfigSnapshot(cfg);
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      (await sendTo(server.port))?.release();
      vi.advanceTimersByTime(MINUTE);
      const unload = 'POST /models/unload {"model":"qwen"} no key';
      await vi.waitFor(() => expect(server.requests).toEqual([unload]), ROUTER_REQUESTS_WAIT);
      await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });
      clearRuntimeConfigSnapshot();
      await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });

      expect(server.requests).toEqual([
        unload,
        HEALTH,
        'POST /models/load {"model":"qwen"} no key',
        "GET /props?model=qwen  no key",
        unload,
      ]);
    },
  );

  it.each([
    {
      name: "moved to another router",
      edit: (cfg: OpenClawConfig, other: string) => void (app(cfg).baseUrl = other),
      requests: [HEALTH],
      line: "Local model preload failed: the provider's settings changed",
    },
    {
      name: "has a new key",
      edit: (cfg: OpenClawConfig) => void (app(cfg).apiKey = "new-key"),
      requests: [
        HEALTH,
        'POST /models/load {"model":"qwen"} Bearer new-key',
        "GET /props?model=qwen  Bearer new-key",
      ],
      line: FINISHED,
    },
  ])(
    "follows a provider that $name once the router answers its health check",
    async ({ edit, requests, line }) => {
      const answered = createDeferredCore();
      const server = await router((req, res) => {
        void (req.url === "/health" ? answered.promise : Promise.resolve()).then(() =>
          res.end("{}"),
        );
      });
      const other = await router();
      let published = appConfig(server.port);
      const preload = preloadShownChatModel({ getConfig: () => published, agentId: "main" });
      await vi.waitFor(() => expect(server.requests).toEqual([HEALTH]), ROUTER_REQUESTS_WAIT);

      const next = appConfig(server.port);
      edit(next, `http://127.0.0.1:${other.port}/v1`);
      published = next;
      answered.resolve(undefined);
      await preload;

      expect(server.requests).toEqual(requests);
      expect(other.requests).toEqual([]);
      expect(preloadLog).toHaveBeenCalledWith(line);
    },
  );

  it.each<{ name: string; status: number; location?: string }>([
    { name: "fails its health check", status: 503 },
    { name: "redirects its health check", status: 302, location: "/ready" },
  ])("loads nothing into a router that $name", async ({ status, location }) => {
    const server = await router((req, res) => {
      if (req.url === "/health") {
        res.statusCode = status;
        if (location) {
          res.setHeader("location", location);
        }
      }
      res.end("{}");
    });

    await preloadShownChatModel({ getConfig: () => appConfig(server.port), agentId: "main" });

    expect(server.requests).toEqual([HEALTH]);
    expect(leases.taken).not.toHaveBeenCalled();
    expect(preloadLog).toHaveBeenCalledWith(
      "Local model preload skipped: the local server did not pass its health check",
    );
  });

  it("stops waiting for a health check the router never answers after 2 seconds", async () => {
    const server = await router(silentOn("/health"));
    const cfg = appConfig(server.port);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    let settled = false;
    const preload = preloadShownChatModel({ getConfig: () => cfg, agentId: "main" }).then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(server.requests).toEqual([HEALTH]), ROUTER_REQUESTS_WAIT);

    vi.advanceTimersByTime(2_000);
    await vi.waitFor(() => expect(settled).toBe(true), { timeout: 1_000 });
    await preload;

    expect(leases.taken).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "does not authorize its load",
      answer: answering("/models/load", 401),
      unload: [] as string[],
    },
    { name: "does not list the model", answer: answering("/models/load", 404), unload: [] },
    { name: "redirects its load", answer: redirecting("/models/load"), unload: [] },
    {
      name: "took the load, then failed its readiness check",
      answer: answering("/props", 503),
      unload: [READY, UNLOAD],
    },
  ])("unloads at a stop only a load the router took: $name", async ({ answer, unload }) => {
    const server = await router(answer);
    const cfg = appConfig(server.port);
    setRuntimeConfigSnapshot(cfg);
    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

    clearRuntimeConfigSnapshot();
    await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });

    expect(server.requests).toEqual([HEALTH, LOAD, ...unload]);
  });

  it.each([
    { before: "no Send before it", sendFirst: false, unload: [] as string[] },
    {
      before: "a Send's use before it stays",
      sendFirst: true,
      unload: ['POST /models/unload {"model":"qwen"} Bearer send-key'],
    },
  ])(
    "gives the Gateway no use of a model whose first preload ends before its load is sent ($before)",
    async ({ sendFirst, unload }) => {
      const server = await router();
      const cfg = appConfig(server.port);
      app(cfg).apiKey = "router-profile";
      setRuntimeConfigSnapshot(cfg);
      prepareSharedAuthStoreOwnershipForNative();
      const holding = (key: string) => [
        {
          store: createAuthProfileStoreFixture({
            "router-profile": createApiKeyCredential("llamacpp", key),
          }),
        },
      ];
      replaceRuntimeAuthProfileStoreSnapshots(holding("router-key"));
      if (sendFirst) {
        (await sendTo(server.port, { authorization: "Bearer send-key" }))?.release();
      }
      // The load's lookup finds a marker: its call is skipped before it is sent.
      const lookedUp = createDeferredCore();
      credentials.heldAt = 2;
      credentials.held = lookedUp.promise;
      const preload = preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });
      await vi.waitFor(() => expect(credentials.reached).toHaveBeenCalled(), ROUTER_REQUESTS_WAIT);
      replaceRuntimeAuthProfileStoreSnapshots(holding("ollama-local"));
      lookedUp.resolve(undefined);
      await preload;
      replaceRuntimeAuthProfileStoreSnapshots(holding("router-key"));

      clearRuntimeConfigSnapshot();
      await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });

      expect(server.requests).toEqual([HEALTH, ...unload]);
    },
  );

  it.each([
    { name: "before", sendFirst: true },
    { name: "while the router refused", sendFirst: false },
  ])(
    "still unloads at a stop a model a Send used $name the preload's load",
    async ({ sendFirst }) => {
      const refused = createDeferredCore();
      const server = await router((req, res) => {
        void (req.url === "/models/load" ? refused.promise : Promise.resolve()).then(() => {
          res.statusCode = req.url === "/models/load" ? 401 : 200;
          res.end("{}");
        });
      });
      const cfg = appConfig(server.port);
      setRuntimeConfigSnapshot(cfg);
      if (sendFirst) {
        (await sendTo(server.port, TURN))?.release();
      }
      const preload = preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });
      await vi.waitFor(() => expect(server.requests).toEqual([HEALTH, LOAD]), ROUTER_REQUESTS_WAIT);
      const send = sendFirst ? undefined : await sendTo(server.port, TURN);
      refused.resolve(undefined);
      await preload;
      send?.release();

      clearRuntimeConfigSnapshot();
      await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });

      expect(server.requests).toEqual([HEALTH, LOAD, UNLOAD]);
    },
  );

  it.each([
    { name: "load", path: "/models/load", requests: [HEALTH, LOAD], timeoutSeconds: undefined },
    { name: "readiness check", path: "/props", requests: [HEALTH, LOAD, READY] },
    // The app writes 300: a turn's request waits that long too.
    {
      name: "readiness check",
      path: "/props",
      requests: [HEALTH, LOAD, READY],
      timeoutSeconds: 300,
    },
  ])(
    "stops waiting for a $name the router never answers after the provider's request timeout ($timeoutSeconds s, else 2 minutes)",
    async ({ path, requests, timeoutSeconds }) => {
      const server = await router(silentOn(path));
      const cfg = appConfig(server.port);
      app(cfg).timeoutSeconds = timeoutSeconds;
      const limitMs = (timeoutSeconds ?? 120) * 1_000;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      const preload = preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });
      await vi.waitFor(() => expect(server.requests).toEqual(requests), ROUTER_REQUESTS_WAIT);

      vi.advanceTimersByTime(limitMs - 1_000);
      await waitRealMs(50);
      expect(leases.released).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1_000);
      await preload;
      expect(leases.released).toHaveBeenCalledTimes(1);
    },
  );

  it.each(
    [
      { call: "health check", heldAt: 1, sent: [] as string[] },
      { call: "load", heldAt: 2, sent: [HEALTH] },
      { call: "readiness check", heldAt: 3, sent: [HEALTH, LOAD] },
    ].flatMap((held) => [
      { ...held, end: "the caller's access ends" },
      { ...held, end: "the Gateway starts to close" },
    ]),
  )(
    "stops waiting for the $call's credential when $end, then preloads the next chat",
    async ({ heldAt, sent, end }) => {
      const server = await router();
      const lookedUp = createDeferredCore();
      onTestFinished(() => lookedUp.resolve(undefined));
      credentials.heldAt = heldAt;
      credentials.held = lookedUp.promise;
      const access = new AbortController();
      const closing = new AbortController();
      const first = preloadShownChatModel({
        getConfig: () => appConfig(server.port),
        agentId: "main",
        callerSignal: access.signal,
        signal: closing.signal,
      });
      await vi.waitFor(() => expect(credentials.reached).toHaveBeenCalled(), ROUTER_REQUESTS_WAIT);

      (end === "the caller's access ends" ? access : closing).abort(new Error("preload stopped"));
      const second = preloadShownChatModel({
        getConfig: () => appConfig(server.port),
        agentId: "main",
      });
      let settled = false;
      void Promise.all([first, second]).then(() => {
        settled = true;
      });
      await vi.waitFor(() => expect(settled).toBe(true), ROUTER_REQUESTS_WAIT);

      expect(server.requests).toEqual([...sent, HEALTH, LOAD, READY]);
      expect(preloadLog).toHaveBeenCalledWith("Local model preload failed: preload stopped");
      expect(preloadLog).toHaveBeenCalledWith("Local model preload finished: llamacpp/qwen");
    },
  );

  it.each(["the caller's access ends", "the Gateway closes", "the load deadline passes"] as const)(
    "starts no readiness credential lookup and leaves no rejection unhandled when %s after the load",
    async (end) => {
      const server = await router();
      const cfg = appConfig(server.port);
      const unhandled: unknown[] = [];
      const observe = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", observe);
      onTestFinished(() => {
        process.off("unhandledRejection", observe);
      });
      if (end === "the load deadline passes") {
        app(cfg).timeoutSeconds = 1;
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      }
      const caller = new AbortController();
      const closing = new AbortController();
      let lookupsAtEnd = 0;
      released.load = () => {
        lookupsAtEnd = credentials.calls;
        if (end === "the caller's access ends") {
          caller.abort(new Error("caller left"));
        } else if (end === "the Gateway closes") {
          closing.abort(new Error("Gateway closed"));
        } else {
          vi.advanceTimersByTime(1_000);
        }
      };

      await preloadShownChatModel({
        getConfig: () => cfg,
        agentId: "main",
        callerSignal: caller.signal,
        signal: closing.signal,
      });
      for (let seen = -1; seen !== credentials.lookups.length;) {
        seen = credentials.lookups.length;
        await Promise.allSettled(credentials.lookups);
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      }

      expect({
        lookupsAtEnd,
        lookupsAfterEnd: credentials.calls - lookupsAtEnd,
        unhandled,
      }).toEqual({ lookupsAtEnd: 2, lookupsAfterEnd: 0, unhandled: [] });
      expect(server.requests).toEqual([HEALTH, LOAD]);
      expect(leases.released).toHaveBeenCalledTimes(1);
    },
  );
});
