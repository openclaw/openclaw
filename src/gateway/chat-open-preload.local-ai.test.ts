import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { setTimeout as waitRealMs } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createAdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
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
import { applyConfiguredProviderOverrides } from "../agents/embedded-agent-runner/model.configured-overrides.js";
import { prepareLocalAiRouterCall } from "../agents/llama-cpp-router.js";
import { resolveDefaultModelForAgent } from "../agents/model-selection-config.js";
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
import {
  registerActiveManagedProxyUrl,
  stopActiveManagedProxyRegistration,
} from "../infra/net/proxy/active-proxy-state.js";
import type { Model } from "../llm/types.js";
import { createDeferredCore } from "../shared/deferred.js";
import { decideTurnGrant } from "./operator-admission.js";

const rows = vi.hoisted(() => new Map<string, SessionEntry>());
/** The chat's session lookup: `held` delays its answer until it settles. */
const lookup = vi.hoisted(() => ({
  held: undefined as Promise<unknown> | undefined,
  started: vi.fn(),
}));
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
  loadGatewaySessionEntryReadOnlyAsync: async (sessionKey: string) => {
    lookup.started();
    await lookup.held;
    return { canonicalKey: sessionKey, entry: rows.get(sessionKey) };
  },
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
const ENDS = ["idle unload", "stop"] as const;
/** As the managed proxy sets NO_PROXY in proxy.loopbackMode "gateway-only". */
const LOOPBACK_NO_PROXY = "127.0.0.1,localhost,localhost.,::1,127.0.0.0/8";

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

/** The app's config with a hosted default: the chat runs the app's model only once picked. */
function hostedDefault(port: number): OpenClawConfig {
  const cfg = appConfig(port);
  cfg.agents!.defaults!.model = { primary: "remote/hosted" };
  cfg.models!.providers!.remote = {
    baseUrl: "https://models.example.com/v1",
    api: "openai-completions",
    models: [modelRow({ id: "hosted", name: "hosted" })],
  };
  return cfg;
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
    lookup.held = undefined;
    lookup.started.mockClear();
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

  /**
   * A proxy that counts the connections it gets and answers none. By default an active managed
   * proxy with proxy.loopbackMode "proxy", which carries loopback requests off this computer too;
   * with `managed: false`, a plain HTTP_PROXY in the environment, with `noProxy` as NO_PROXY.
   * The managed proxy sets NO_PROXY itself, as it does when it starts.
   */
  async function loopbackProxy({
    managed = "proxy",
    noProxy = "",
  }: { managed?: "proxy" | "gateway-only" | false; noProxy?: string } = {}) {
    let connections = 0;
    const server = net.createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    servers.push(server);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    if (managed) {
      vi.stubEnv("OPENCLAW_PROXY_ACTIVE", "1");
      vi.stubEnv("OPENCLAW_PROXY_LOOPBACK_MODE", managed);
    }
    for (const name of ["http_proxy", "HTTP_PROXY"]) {
      vi.stubEnv(name, url);
    }
    for (const name of ["https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"]) {
      vi.stubEnv(name, "");
    }
    for (const name of ["no_proxy", "NO_PROXY"]) {
      vi.stubEnv(name, managed === "gateway-only" ? LOOPBACK_NO_PROXY : noProxy);
    }
    return { connections: () => connections };
  }

  /** Lets the unload time pass, or stops the Gateway as its close does: config cleared first. */
  async function unloadAt(end: (typeof ENDS)[number]) {
    if (end === "stop") {
      clearRuntimeConfigSnapshot();
      await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });
    } else {
      vi.advanceTimersByTime(MINUTE);
    }
  }

  /** The app's config with its key and an unload time of a minute, published. */
  function publishedApp(port: number, apiKey = "router-key"): OpenClawConfig {
    const cfg = appConfig(port);
    app(cfg).apiKey = apiKey;
    cfg.models!.localModels = { unloadAfterMs: { pluggedIn: MINUTE } };
    setRuntimeConfigSnapshot(cfg);
    return cfg;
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

  // The triggers of the design: a model picked on a New chat page, and a model chosen for a
  // chat on screen (sessions.patch preloads that chat as it then stores the model).
  it.each<{ name: string; sessionKey?: string; model?: string; entry?: Partial<SessionEntry> }>([
    { name: "a New chat page picked", model: "llamacpp/qwen" },
    {
      name: "you chose for a chat",
      sessionKey: CHAT,
      entry: { providerOverride: "llamacpp", modelOverride: "qwen", modelOverrideSource: "user" },
    },
  ])("loads the app's model $name", async ({ sessionKey, model, entry }) => {
    rows.set(CHAT, { sessionId: "session-1", updatedAt: 1, ...entry } as SessionEntry);
    const server = await router();

    await preloadShownChatModel({
      getConfig: () => hostedDefault(server.port),
      agentId: "main",
      sessionKey,
      model,
    });

    expect(server.requests).toEqual([HEALTH, LOAD, READY]);
    expect(preloadLog).toHaveBeenCalledWith("Local model preload finished: llamacpp/qwen");
  });

  // A turn sends the credential of the chat's own auth profile: the preload does not choose one
  // for it, so it asks the router nothing.
  it.each<{ name: string; sessionKey?: string; model?: string; entry?: Partial<SessionEntry> }>([
    {
      name: "a chat whose profile you chose",
      sessionKey: CHAT,
      entry: { authProfileOverride: "llamacpp:b", authProfileOverrideSource: "user" },
    },
    {
      name: "a chat whose profile was picked automatically",
      sessionKey: CHAT,
      entry: { authProfileOverride: "llamacpp:b", authProfileOverrideSource: "auto" },
    },
    { name: "a New chat page that picked a profile", model: "llamacpp/qwen@llamacpp:b" },
  ])(
    "asks the router nothing for a chat with an auth profile of its own: $name",
    async ({ sessionKey, model, entry }) => {
      rows.set(CHAT, { sessionId: "session-1", updatedAt: 1, ...entry } as SessionEntry);
      const server = await router();

      await preloadShownChatModel({
        getConfig: () => appConfig(server.port),
        agentId: "main",
        sessionKey,
        model,
      });

      expect(server.requests).toEqual([]);
      expect(leases.taken).not.toHaveBeenCalled();
      expect(preloadLog).toHaveBeenCalledWith(
        "Local model preload skipped: the chat uses an auth profile of its own",
      );
    },
  );

  it("still loads the model when the provider only allows private networks", async () => {
    const server = await router();
    const cfg = appConfig(server.port);
    app(cfg).request = { allowPrivateNetwork: true };

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

    expect(server.requests).toEqual([HEALTH, LOAD, READY]);
  });

  it("sends the published value of the provider's file-backed key", async () => {
    const server = await router();
    const cfg = appConfig(server.port);
    const source = appConfig(server.port);
    app(source).apiKey = { source: "file", provider: "fixture", id: "/key" };
    setRuntimeConfigSnapshot(cfg, source);

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

    expect(server.requests).toEqual([HEALTH, LOAD, READY]);
  });

  it("sends no key when the provider has none", async () => {
    const server = await router();
    const cfg = appConfig(server.port);
    delete app(cfg).apiKey;

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

    expect(server.requests).toEqual([
      HEALTH,
      'POST /models/load {"model":"qwen"} no key',
      "GET /props?model=qwen  no key",
    ]);
    expect(preloadLog).toHaveBeenCalledWith("Local model preload finished: llamacpp/qwen");
  });

  it.each([
    { name: "has no key", fields: { apiKey: undefined }, key: "no key" },
    { name: "has its own key", fields: {}, key: "Bearer router-key" },
  ])(
    "sends no other auth profile's key from the chat's open to the Gateway's stop when the provider $name",
    async ({ fields, key }) => {
      const server = await router();
      const cfg = appConfig(server.port);
      Object.assign(app(cfg), fields);
      setRuntimeConfigSnapshot(cfg);
      prepareSharedAuthStoreOwnershipForNative();
      replaceRuntimeAuthProfileStoreSnapshots([
        {
          store: createAuthProfileStoreFixture({
            "llamacpp:default": createApiKeyCredential("llamacpp", "stored-key"),
          }),
        },
      ]);

      await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });
      clearRuntimeConfigSnapshot();
      await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });

      expect(server.requests).toEqual([
        HEALTH,
        `POST /models/load {"model":"qwen"} ${key}`,
        `GET /props?model=qwen  ${key}`,
        `POST /models/unload {"model":"qwen"} ${key}`,
      ]);
    },
  );

  it.each([
    { name: "carries the provider's prefix", id: "llamacpp/qwen" },
    { name: "has spaces", id: " qwen " },
  ])("loads the model by the id its turns send when its row $name", async ({ id }) => {
    const server = await router();
    const cfg = appConfig(server.port);
    app(cfg).models = [modelRow({ id })];
    // A turn's request: the chat's model as turns select it, materialized for the wire.
    const selected = expectDefined(
      resolveDefaultModelForAgent({ cfg, agentId: "main" }),
      "the chat's model",
    );
    const wireId = applyConfiguredProviderOverrides({
      cfg,
      provider: selected.provider,
      modelId: selected.model,
      manifestAlias: { provider: selected.provider },
    })?.id;
    expect(wireId).toBe(id.trim());

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

    expect(server.requests).toEqual([
      HEALTH,
      `POST /models/load {"model":"${wireId}"} Bearer router-key`,
      `GET /props?model=${encodeURIComponent(expectDefined(wireId, "the turn's model id"))}  Bearer router-key`,
    ]);
  });

  it.each<{
    name: string;
    reason: string;
    /** `other` is a second router's base URL, where a wrong preload would go. */
    edit?: (cfg: OpenClawConfig, other: string) => void;
    entry?: object;
  }>([
    {
      name: "the setting is off",
      reason: "preloadOnChatOpen is off",
      edit: (cfg) => {
        cfg.models!.localModels = { preloadOnChatOpen: { pluggedIn: false, onBattery: false } };
      },
    },
    {
      name: "a route for the app's channel can choose the chat's model",
      reason: "a channel model route can choose the chat's model",
      edit: (cfg) =>
        void (cfg.channels = { modelByChannel: { webchat: { "*": "llamacpp/qwen" } } }),
    },
    {
      name: "the model's turns run in another harness",
      reason: "the chat's turns run in the codex harness",
      edit: (cfg) =>
        void (cfg.agents!.defaults!.models = {
          "llamacpp/qwen": { agentRuntime: { id: "codex" } },
        }),
    },
    {
      // Turns find it by its id written another way; the preload reads the exact entry, as for
      // a server OpenClaw starts.
      name: "the provider's entry is written another way",
      reason: "the model has no managed local server",
      edit: (cfg) => {
        cfg.models!.providers = { LlamaCpp: app(cfg) };
      },
    },
    {
      name: "another entry for the provider names another router",
      reason: "another entry for the provider changes its server",
      edit: (cfg, other) =>
        void (cfg.models!.providers!["llamacpp "] = { ...app(cfg), baseUrl: other }),
    },
    // The router calls send the provider's key and nothing else: a provider that sends anything
    // more is no model of the app's Local AI.
    {
      name: "the provider sets an auth mode",
      reason: "the model has no managed local server",
      edit: (cfg) => void (app(cfg).auth = "token"),
    },
    {
      name: "the provider sends headers",
      reason: "the model has no managed local server",
      edit: (cfg) => void (app(cfg).headers = { "X-Key": "k" }),
    },
    {
      name: "the provider's requests go through a proxy",
      reason: "the model has no managed local server",
      edit: (cfg) => void (app(cfg).request = { proxy: { mode: "env-proxy" } }),
    },
    {
      name: "the provider trusts no private network",
      reason: "the model has no managed local server",
      edit: (cfg) => void (app(cfg).request = { allowPrivateNetwork: false }),
    },
    {
      name: "the model sends headers",
      reason: "the model has no managed local server",
      edit: (cfg) => void (app(cfg).models = [modelRow({ headers: { "X-Key": "k" } })]),
    },
    {
      name: "the model has its own endpoint",
      reason: "the model has its own endpoint",
      edit: (cfg, other) => void (app(cfg).models = [modelRow({ baseUrl: other })]),
    },
  ])("asks the router nothing when $name", async ({ reason, edit, entry }) => {
    const server = await router();
    const other = await router();
    const cfg = appConfig(server.port);
    edit?.(cfg, `http://127.0.0.1:${other.port}/v1`);
    rows.set(CHAT, { sessionId: "session-1", updatedAt: 1, ...entry } as SessionEntry);

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main", sessionKey: CHAT });

    expect(server.requests).toEqual([]);
    expect(other.requests).toEqual([]);
    expect(leases.taken).not.toHaveBeenCalled();
    expect(preloadLog).toHaveBeenCalledWith(`Local model preload skipped: ${reason}`);
  });

  it.each([
    { ended: "the Gateway is closing", signal: AbortSignal.abort(), callerSignal: undefined },
    { ended: "the caller's access ended", signal: undefined, callerSignal: AbortSignal.abort() },
  ])("asks the router nothing when $ended", async ({ ended, signal, callerSignal }) => {
    const server = await router();

    await preloadShownChatModel({
      getConfig: () => appConfig(server.port),
      agentId: "main",
      signal,
      callerSignal,
    });

    expect(server.requests).toEqual([]);
    expect(preloadLog).toHaveBeenCalledWith(`Local model preload skipped: ${ended}`);
  });

  it("asks nothing when a managed proxy would carry the router's calls off this computer", async () => {
    const server = await router();
    const proxy = await loopbackProxy();

    await preloadShownChatModel({ getConfig: () => appConfig(server.port), agentId: "main" });

    expect(proxy.connections()).toBe(0);
    expect(server.requests).toEqual([]);
    expect(leases.taken).not.toHaveBeenCalled();
    expect(preloadLog).toHaveBeenCalledWith(
      "Local model preload skipped: the model has no managed local server",
    );
  });

  it("loads the model directly while a managed proxy leaves loopback requests on this computer", async () => {
    const server = await router();
    const proxy = await loopbackProxy({ managed: "gateway-only" });

    await preloadShownChatModel({ getConfig: () => appConfig(server.port), agentId: "main" });

    expect(server.requests).toEqual([HEALTH, LOAD, READY]);
    expect(proxy.connections()).toBe(0);
  });

  it.each(["proxy", "block"] as const)(
    "asks the router nothing while the managed proxy's loopbackMode is %s",
    async (loopbackMode) => {
      const server = await router();
      const registration = registerActiveManagedProxyUrl(new URL("http://127.0.0.1:3128"), {
        loopbackMode,
      });
      onTestFinished(() => stopActiveManagedProxyRegistration(registration));

      await preloadShownChatModel({ getConfig: () => appConfig(server.port), agentId: "main" });

      expect(server.requests).toEqual([]);
      expect(leases.taken).not.toHaveBeenCalled();
      expect(preloadLog).toHaveBeenCalledWith(
        `Local model preload skipped: the managed proxy's loopbackMode is ${loopbackMode}`,
      );
    },
  );

  it.each(
    [
      { call: "health check", heldAt: 1, sent: [] as string[], leased: 0 },
      { call: "load", heldAt: 2, sent: [HEALTH], leased: 1 },
      { call: "readiness check", heldAt: 3, sent: [HEALTH, LOAD], leased: 1 },
    ].flatMap((held) => [
      { ...held, loopbackMode: "proxy" as const },
      { ...held, loopbackMode: "block" as const },
    ]),
  )(
    "sends no $call once the managed proxy's loopbackMode becomes $loopbackMode during the preload",
    async ({ heldAt, sent, leased, loopbackMode }) => {
      const server = await router();
      const lookedUp = createDeferredCore();
      onTestFinished(() => lookedUp.resolve(undefined));
      credentials.heldAt = heldAt;
      credentials.held = lookedUp.promise;
      const preload = preloadShownChatModel({
        getConfig: () => appConfig(server.port),
        agentId: "main",
      });
      await vi.waitFor(() => expect(credentials.reached).toHaveBeenCalled(), ROUTER_REQUESTS_WAIT);

      const registration = registerActiveManagedProxyUrl(new URL("http://127.0.0.1:3128"), {
        loopbackMode,
      });
      onTestFinished(() => stopActiveManagedProxyRegistration(registration));
      lookedUp.resolve(undefined);
      await preload;

      expect(server.requests).toEqual(sent);
      expect(leases.released).toHaveBeenCalledTimes(leased);
    },
  );

  // A turn's transport sends its request through an environment proxy unless NO_PROXY names the
  // address; the router calls are sent only where a turn's request goes directly.
  it.each([
    { name: "an environment proxy would carry it", noProxy: "", requests: [] as string[] },
    {
      name: "NO_PROXY keeps loopback addresses off the environment proxy",
      noProxy: "127.0.0.1",
      requests: [HEALTH, LOAD, READY],
    },
  ])(
    "asks the router only when a turn's request reaches it directly: $name",
    async ({ noProxy, requests }) => {
      const server = await router();
      const proxy = await loopbackProxy({ managed: false, noProxy });

      await preloadShownChatModel({ getConfig: () => appConfig(server.port), agentId: "main" });

      expect(server.requests).toEqual(requests);
      expect(proxy.connections()).toBe(0);
    },
  );

  // Each call is checked as it leaves: a proxy or a publication since the call was prepared (its
  // credential lookup) drops it. Lookups: 1 = health check, 2 = load, 3 = readiness check.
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
      await loopbackProxy({ managed: false });
    }
    lookedUp.resolve(undefined);
    await preload;
    clearRuntimeConfigSnapshot();
    await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });

    expect(server.requests).toEqual(sent);
  });

  // The router calls send the credential a turn of the chat's agent sends: a key that names an
  // auth profile of that agent sends the profile's key, never the profile's id.
  it.each([
    { name: "the shared store, for the default agent", agentId: "main", shared: true },
    { name: "only the store of the chat's agent", agentId: "work", shared: false },
  ])(
    "sends the key of the auth profile the provider's key names in $name",
    async ({ agentId, shared }) => {
      const server = await router();
      const cfg = appConfig(server.port);
      // `main` stays the default agent: `work` is a chat's own agent, not the default one.
      cfg.agents!.entries = { main: {}, work: {} };
      app(cfg).apiKey = "router-profile";
      setRuntimeConfigSnapshot(cfg);
      prepareSharedAuthStoreOwnershipForNative();
      const profile = createAuthProfileStoreFixture({
        "router-profile": createApiKeyCredential("llamacpp", "actual-key"),
      });
      replaceRuntimeAuthProfileStoreSnapshots(
        shared
          ? [{ store: profile }]
          : [
              { store: createAuthProfileStoreFixture({}) },
              { agentDir: resolveAgentDir(cfg, agentId), store: profile },
            ],
      );

      await preloadShownChatModel({ getConfig: () => cfg, agentId });
      clearRuntimeConfigSnapshot();
      await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });

      expect(server.requests).toEqual([
        HEALTH,
        'POST /models/load {"model":"qwen"} Bearer actual-key',
        "GET /props?model=qwen  Bearer actual-key",
        'POST /models/unload {"model":"qwen"} Bearer actual-key',
      ]);
    },
  );

  it("asks the router nothing when the provider's key names an auth profile of another provider", async () => {
    const server = await router();
    const cfg = appConfig(server.port);
    app(cfg).apiKey = "stored";
    prepareSharedAuthStoreOwnershipForNative();
    replaceRuntimeAuthProfileStoreSnapshots([
      { store: createAuthProfileStoreFixture({ stored: createApiKeyCredential("openai", "k") }) },
    ]);

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

    expect(server.requests).toEqual([]);
    expect(leases.taken).not.toHaveBeenCalled();
    expect(preloadLog).toHaveBeenCalledWith(
      expect.stringMatching(
        /^Local model preload skipped: the provider's credential did not resolve: /u,
      ),
    );
  });

  // A turn would send a marker other than the no-auth one as the key itself: the router calls are
  // not sent. (A marker in the provider's own key reads as the no-auth one; a profile can hold one.)
  it("asks the router nothing when the auth profile the provider's key names holds a marker", async () => {
    const server = await router();
    const cfg = appConfig(server.port);
    app(cfg).apiKey = "router-profile";
    prepareSharedAuthStoreOwnershipForNative();
    replaceRuntimeAuthProfileStoreSnapshots([
      {
        store: createAuthProfileStoreFixture({
          "router-profile": createApiKeyCredential("llamacpp", "ollama-local"),
        }),
      },
    ]);

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

    expect(server.requests).toEqual([]);
    expect(leases.taken).not.toHaveBeenCalled();
    expect(preloadLog).toHaveBeenCalledWith(
      "Local model preload skipped: the provider's credential is not a key",
    );
  });

  it("asks the router nothing while the provider's key is disabled after a billing failure", async () => {
    const server = await router();
    const cfg = appConfig(server.port);
    prepareSharedAuthStoreOwnershipForNative();
    replaceRuntimeAuthProfileStoreSnapshots([
      {
        store: {
          version: 1,
          profiles: {},
          usageStats: {
            "inline-api-key:llamacpp": {
              disabledUntil: Date.now() + MINUTE,
              disabledReason: "billing",
            },
          },
        },
      },
    ]);

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

    expect(server.requests).toEqual([]);
    expect(leases.taken).not.toHaveBeenCalled();
    expect(preloadLog).toHaveBeenCalledWith(
      expect.stringMatching(
        /^Local model preload skipped: the provider's credential did not resolve: Inline API key for provider "llamacpp" is temporarily disabled/u,
      ),
    );
  });

  // A turn of a no-auth provider sends no Authorization: neither do the router calls of its use,
  // its chat's open or the Gateway's stop, whichever form the config gives the no-auth rule.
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
      cfg.models!.localModels = { unloadAfterMs: { pluggedIn: MINUTE } };
      setRuntimeConfigSnapshot(cfg);
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      // A turn's request, then its unload time.
      (await sendTo(server.port))?.release();
      vi.advanceTimersByTime(MINUTE);
      const unload = 'POST /models/unload {"model":"qwen"} no key';
      await vi.waitFor(() => expect(server.requests).toEqual([unload]), ROUTER_REQUESTS_WAIT);
      // The chat's open, then the Gateway's stop.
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

  // The preload reads the chat's session first: the router calls follow the config of their
  // moment, not the one of the preload's start.
  it("asks the router nothing when the provider stops trusting private networks while the chat is read", async () => {
    rows.set(CHAT, { sessionId: "session-1", updatedAt: 1 });
    const server = await router();
    const read = createDeferredCore();
    lookup.held = read.promise;
    let published = appConfig(server.port);
    const preload = preloadShownChatModel({
      getConfig: () => published,
      agentId: "main",
      sessionKey: CHAT,
    });
    await vi.waitFor(() => expect(lookup.started).toHaveBeenCalled(), ROUTER_REQUESTS_WAIT);

    const next = appConfig(server.port);
    app(next).request = { allowPrivateNetwork: false };
    published = next;
    read.resolve(undefined);
    await preload;

    expect(server.requests).toEqual([]);
    expect(leases.taken).not.toHaveBeenCalled();
    expect(preloadLog).toHaveBeenCalledWith(
      "Local model preload skipped: the provider's settings changed",
    );
  });

  // Each call reads the provider as the Gateway publishes it then, as a turn's request would.
  // `other` is a second router's base URL, where a wrong call would go.
  it.each<{
    name: string;
    held: string;
    edit: (cfg: OpenClawConfig, other: string) => void;
    requests: string[];
    leased: number;
    line: string;
  }>([
    {
      name: "trusts no private network any more",
      held: "/health",
      edit: (cfg: OpenClawConfig) => void (app(cfg).request = { allowPrivateNetwork: false }),
      requests: [HEALTH],
      leased: 1,
      line: "Local model preload failed: the provider's settings changed",
    },
    {
      name: "trusts no private network any more",
      held: "/models/load",
      edit: (cfg: OpenClawConfig) => void (app(cfg).request = { allowPrivateNetwork: false }),
      requests: [HEALTH, LOAD],
      leased: 1,
      line: "Local model preload failed: the provider's settings changed",
    },
    {
      name: "moved to another router",
      held: "/health",
      edit: (cfg, other) => void (app(cfg).baseUrl = other),
      requests: [HEALTH],
      leased: 1,
      line: "Local model preload failed: the provider's settings changed",
    },
    {
      name: "moved to another router",
      held: "/models/load",
      edit: (cfg, other) => void (app(cfg).baseUrl = other),
      requests: [HEALTH, LOAD],
      leased: 1,
      line: "Local model preload failed: the provider's settings changed",
    },
    {
      name: "has a new key",
      held: "/health",
      edit: (cfg: OpenClawConfig) => void (app(cfg).apiKey = "new-key"),
      requests: [
        HEALTH,
        'POST /models/load {"model":"qwen"} Bearer new-key',
        "GET /props?model=qwen  Bearer new-key",
      ],
      leased: 1,
      line: "Local model preload finished: llamacpp/qwen",
    },
  ])(
    "follows a provider that $name once the router answers $held",
    async ({ held, edit, requests, leased, line }) => {
      const answered = createDeferredCore();
      const server = await router((req, res) => {
        void (req.url?.startsWith(held) ? answered.promise : Promise.resolve()).then(() =>
          res.end("{}"),
        );
      });
      const other = await router();
      let published = appConfig(server.port);
      const preload = preloadShownChatModel({ getConfig: () => published, agentId: "main" });
      await vi.waitFor(
        () => expect(server.requests).toEqual(requests.slice(0, held === "/health" ? 1 : 2)),
        ROUTER_REQUESTS_WAIT,
      );

      const next = appConfig(server.port);
      edit(next, `http://127.0.0.1:${other.port}/v1`);
      published = next;
      answered.resolve(undefined);
      await preload;

      expect(server.requests).toEqual(requests);
      expect(other.requests).toEqual([]);
      expect(leases.taken).toHaveBeenCalledTimes(leased);
      expect(preloadLog).toHaveBeenCalledWith(line);
    },
  );

  it.each<{ name: string; status: number; location?: string }>([
    { name: "fails its health check", status: 503 },
    // A redirect to another path of the same router is not followed either.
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

  it("loads nothing when the router cannot be reached", async () => {
    const port = await fixture.claimPort();

    await preloadShownChatModel({ getConfig: () => appConfig(port), agentId: "main" });

    expect(leases.taken).not.toHaveBeenCalled();
    expect(preloadLog).toHaveBeenCalledWith(
      "Local model preload skipped: the local server did not pass its health check",
    );
  });

  it.each([
    {
      name: "a model the app's router does not list",
      path: "/models/load",
      status: 404,
      requests: [HEALTH, LOAD],
      line: "Local model preload skipped: the router does not list qwen yet; it loads with its first message",
    },
    {
      name: "a load the router refuses",
      path: "/models/load",
      status: 500,
      requests: [HEALTH, LOAD],
      line: "Local model preload failed: the router answered HTTP 500 to load qwen",
    },
    {
      name: "a load the router does not authorize",
      path: "/models/load",
      status: 401,
      requests: [HEALTH, LOAD],
      line: "Local model preload failed: the router answered HTTP 401 to load qwen",
    },
    {
      name: "a load that fails while the router loads it",
      path: "/props",
      status: 503,
      requests: [HEALTH, LOAD, READY],
      line: "Local model preload failed: the router answered HTTP 503 while qwen loaded",
    },
  ])("does not count $name as finished", async ({ path, status, requests, line }) => {
    const server = await router(answering(path, status));

    await preloadShownChatModel({ getConfig: () => appConfig(server.port), agentId: "main" });

    expect(server.requests).toEqual(requests);
    expect(leases.released).toHaveBeenCalledTimes(1);
    expect(preloadLog).toHaveBeenCalledWith(line);
    expect(preloadLog).not.toHaveBeenCalledWith(expect.stringContaining("preload finished"));
  });

  // The app may have loaded the model itself: a load the router refused gives the Gateway no use
  // of it to undo.
  it.each([
    { name: "does not authorize", answer: answering("/models/load", 401) },
    { name: "does not list", answer: answering("/models/load", 404) },
    // The preload follows no redirect: the router loaded nothing for the Gateway.
    { name: "redirects", answer: redirecting("/models/load") },
  ])("leaves a model whose load the router $name to the app at a stop", async ({ answer }) => {
    const server = await router(answer);
    const cfg = appConfig(server.port);
    setRuntimeConfigSnapshot(cfg);
    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

    clearRuntimeConfigSnapshot();
    await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });

    expect(server.requests).toEqual([HEALTH, LOAD]);
  });

  // The router took the load, so the model may be loaded or loading: only a refused load is the app's.
  it.each(
    ENDS.flatMap((end) => [
      { end, name: "failed", answer: answering("/props", 503) },
      { end, name: "was redirected", answer: redirecting("/props") },
    ]),
  )(
    "still unloads at the $end a model whose readiness check $name after the router took its load",
    async ({ end, answer }) => {
      const server = await router(answer);
      const cfg = publishedApp(server.port);
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

      await unloadAt(end);

      await vi.waitFor(
        () => expect(server.requests).toEqual([HEALTH, LOAD, READY, UNLOAD]),
        ROUTER_REQUESTS_WAIT,
      );
    },
  );

  // Only a load that left gives the Gateway a use of the model: one whose call is skipped before
  // it is sent leaves the model to the app, also once the credential resolves again. A Send's use
  // before it stays.
  it.each(
    ENDS.flatMap((end) => [
      { end, before: "no Send before it", sendFirst: false, unload: [] as string[] },
      {
        end,
        before: "a Send's use before it stays",
        sendFirst: true,
        unload: ['POST /models/unload {"model":"qwen"} Bearer send-key'],
      },
    ]),
  )(
    "gives the Gateway no use of a model whose first preload ends before its load is sent (at the $end, $before)",
    async ({ end, sendFirst, unload }) => {
      const server = await router();
      const cfg = publishedApp(server.port, "router-profile");
      prepareSharedAuthStoreOwnershipForNative();
      const holding = (key: string) => [
        {
          store: createAuthProfileStoreFixture({
            "router-profile": createApiKeyCredential("llamacpp", key),
          }),
        },
      ];
      replaceRuntimeAuthProfileStoreSnapshots(holding("router-key"));
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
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

      await unloadAt(end);
      await waitRealMs(100);

      await vi.waitFor(
        () => expect(server.requests).toEqual([HEALTH, ...unload]),
        ROUTER_REQUESTS_WAIT,
      );
      expect(preloadLog).toHaveBeenCalledWith(
        "Local model preload failed: the provider's credential is not a key",
      );
    },
  );

  it("sends no unload at a stop that comes while the first preload's load is prepared", async () => {
    const server = await router();
    const cfg = publishedApp(server.port);
    const lookedUp = createDeferredCore();
    credentials.heldAt = 2;
    credentials.held = lookedUp.promise;
    const closing = new AbortController();
    const preload = preloadShownChatModel({
      getConfig: () => cfg,
      agentId: "main",
      signal: closing.signal,
    });
    await vi.waitFor(() => expect(credentials.reached).toHaveBeenCalled(), ROUTER_REQUESTS_WAIT);

    closing.abort();
    clearRuntimeConfigSnapshot();
    await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });
    lookedUp.resolve(undefined);
    await preload;

    expect(server.requests).toEqual([HEALTH]);
  });

  // The unloads send the credential of the model's last request through this Gateway: the chat
  // open's load and readiness check send the key a turn of the chat's agent sends.
  it.each(
    ENDS.flatMap((end) => [
      { end, last: "the chat open's", key: "chat-key" },
      { end, last: "a Send's", key: "send-key" },
    ]),
  )(
    "unloads at the $end with the key of the model's last request, $last",
    async ({ end, last, key }) => {
      const server = await router();
      const cfg = publishedApp(server.port, "chat-key");
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      const send = async () =>
        (await sendTo(server.port, { authorization: "Bearer send-key" }))?.release();
      if (last === "the chat open's") {
        await send();
      }
      await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });
      if (last === "a Send's") {
        await send();
      }

      await unloadAt(end);

      await vi.waitFor(
        () =>
          expect(server.requests).toEqual([
            HEALTH,
            'POST /models/load {"model":"qwen"} Bearer chat-key',
            "GET /props?model=qwen  Bearer chat-key",
            `POST /models/unload {"model":"qwen"} Bearer ${key}`,
          ]),
        ROUTER_REQUESTS_WAIT,
      );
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

  // As the health checks of the servers OpenClaw starts: a router that never answers holds this
  // preload, and the ones queued behind it, 2 seconds at most.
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

    expect(server.requests).toEqual([HEALTH]);
    expect(leases.taken).not.toHaveBeenCalled();
    expect(preloadLog).toHaveBeenCalledWith(
      "Local model preload skipped: the local server did not pass its health check",
    );
  });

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

  it.each([
    { name: "health check", path: "/health", requests: [HEALTH], leased: 0 },
    { name: "load", path: "/models/load", requests: [HEALTH, LOAD], leased: 1 },
    { name: "readiness check", path: "/props", requests: [HEALTH, LOAD, READY], leased: 1 },
  ])(
    "stops waiting for the router's $name when the Gateway starts to close",
    async ({ path, requests, leased }) => {
      const server = await router(silentOn(path));
      const closing = new AbortController();
      const preload = preloadShownChatModel({
        getConfig: () => appConfig(server.port),
        agentId: "main",
        signal: closing.signal,
      });
      await vi.waitFor(() => expect(server.requests).toEqual(requests), ROUTER_REQUESTS_WAIT);

      closing.abort();
      await preload;

      expect(leases.released).toHaveBeenCalledTimes(leased);
      expect(preloadLog).toHaveBeenCalledWith(
        expect.stringMatching(/^Local model preload failed: .*abort/i),
      );
    },
  );

  it.each(
    [
      { name: "health check", path: "/health", requests: [HEALTH], leased: 0 },
      { name: "load", path: "/models/load", requests: [HEALTH, LOAD], leased: 1 },
      { name: "readiness check", path: "/props", requests: [HEALTH, LOAD, READY], leased: 1 },
    ].flatMap((call) => [
      { ...call, holder: "its operator" },
      { ...call, holder: "the request without an operator" },
    ]),
  )(
    "stops waiting for the router's $name when the caller's access ends ($holder)",
    async ({ path, requests, leased, holder }) => {
      const server = await router(silentOn(path));
      const access = new AbortController();
      const preload = preloadShownChatModel({
        getConfig: () => appConfig(server.port),
        agentId: "main",
        ...(holder === "its operator"
          ? {
              operator: createAdmittedRunOperatorAuthority({
                canonicalIdentity: null,
                profileId: "waiting-operator",
                scopes: ["operator.write"],
                grant: decideTurnGrant(["operator.write"]),
                signal: access.signal,
              }),
            }
          : { callerSignal: access.signal }),
        signal: new AbortController().signal,
      });
      await vi.waitFor(() => expect(server.requests).toEqual(requests), ROUTER_REQUESTS_WAIT);

      access.abort(new Error("access stopped"));
      await preload;

      expect(server.requests).toEqual(requests);
      expect(leases.released).toHaveBeenCalledTimes(leased);
      expect(preloadLog).toHaveBeenCalledWith("Local model preload failed: access stopped");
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
      const operator = createAdmittedRunOperatorAuthority({
        canonicalIdentity: null,
        profileId: "waiting-operator",
        scopes: ["operator.write"],
        grant: decideTurnGrant(["operator.write"]),
        signal: access.signal,
      });
      const first = preloadShownChatModel({
        getConfig: () => appConfig(server.port),
        agentId: "main",
        operator,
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

  it("stops waiting for the readiness check's credential at the provider's request timeout", async () => {
    const server = await router();
    const cfg = appConfig(server.port);
    app(cfg).timeoutSeconds = 1;
    const lookedUp = createDeferredCore();
    onTestFinished(() => lookedUp.resolve(undefined));
    credentials.heldAt = 3;
    credentials.held = lookedUp.promise;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    let settled = false;
    void preloadShownChatModel({ getConfig: () => cfg, agentId: "main" }).then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(credentials.reached).toHaveBeenCalled(), ROUTER_REQUESTS_WAIT);

    vi.advanceTimersByTime(1_000);

    await vi.waitFor(() => expect(settled).toBe(true), ROUTER_REQUESTS_WAIT);
    expect(server.requests).toEqual([HEALTH, LOAD]);
    expect(leases.released).toHaveBeenCalledTimes(1);
    expect(preloadLog).toHaveBeenCalledWith(
      "Local model preload failed: the router did not load qwen within 1000 ms",
    );
  });

  it.each(
    (
      ["the caller's access ends", "the Gateway closes", "the load deadline passes"] as const
    ).flatMap((end) => [
      { end, chat: "a shown chat", sessionKey: CHAT },
      { end, chat: "a New chat page", sessionKey: undefined },
    ]),
  )(
    "starts no readiness credential lookup and leaves no rejection unhandled when $end after the load ($chat)",
    async ({ end, sessionKey }) => {
      rows.set(CHAT, { sessionId: "session-1", updatedAt: 1, chatType: "direct" });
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
        sessionKey,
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

  it.each(
    ["", "   "].flatMap((apiKey) => [
      { apiKey, chat: "a shown chat", sessionKey: CHAT },
      { apiKey, chat: "a New chat page", sessionKey: undefined },
    ]),
  )(
    "asks the router without a key for $chat when the provider's key is blank ('$apiKey')",
    async ({ apiKey, sessionKey }) => {
      rows.set(CHAT, { sessionId: "session-1", updatedAt: 1, chatType: "direct" });
      const server = await router();
      const cfg = appConfig(server.port);
      app(cfg).apiKey = apiKey;

      await preloadShownChatModel({ getConfig: () => cfg, agentId: "main", sessionKey });

      expect(server.requests).toEqual([
        HEALTH,
        'POST /models/load {"model":"qwen"} no key',
        "GET /props?model=qwen  no key",
      ]);
    },
  );

  it("unloads the model it is loading when the Gateway stops", async () => {
    const server = await router(silentOn("/props"));
    const cfg = appConfig(server.port);
    setRuntimeConfigSnapshot(cfg);
    const closing = new AbortController();
    const preload = preloadShownChatModel({
      getConfig: () => cfg,
      agentId: "main",
      signal: closing.signal,
    });
    await vi.waitFor(
      () => expect(server.requests).toEqual([HEALTH, LOAD, READY]),
      ROUTER_REQUESTS_WAIT,
    );

    // As the Gateway closes: its requests' signal aborts and the published config is cleared,
    // then its provider cleanup runs.
    closing.abort();
    clearRuntimeConfigSnapshot();
    await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });
    await preload;

    expect(server.requests).toEqual([HEALTH, LOAD, READY, UNLOAD]);
  });

  it.each([
    { name: "", republish: false },
    // Dropping the model retires its countdown, not the unload the router is running.
    { name: ", also after the app dropped the model and published it again", republish: true },
  ])("loads the model again only after an unload in progress ends$name", async ({ republish }) => {
    const unloaded = createDeferredCore();
    const answered: string[] = [];
    const server = await router((req, res) => {
      void (req.url === "/models/unload" ? unloaded.promise : Promise.resolve()).then(() => {
        answered.push(`${req.method} ${req.url}`);
        res.end("{}");
      });
    });
    const cfg = appConfig(server.port);
    cfg.models!.localModels = { unloadAfterMs: { pluggedIn: MINUTE } };
    setRuntimeConfigSnapshot(cfg);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });
    vi.advanceTimersByTime(MINUTE);
    await vi.waitFor(
      () => expect(server.requests).toEqual([HEALTH, LOAD, READY, UNLOAD]),
      ROUTER_REQUESTS_WAIT,
    );
    if (republish) {
      const dropped = appConfig(server.port);
      app(dropped).models = [modelRow({ id: "big", name: "big" })];
      setRuntimeConfigSnapshot(dropped);
      await waitRealMs(50);
      setRuntimeConfigSnapshot(cfg);
    }

    const reopened = preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });
    await vi.waitFor(() => expect(server.requests).toHaveLength(5), ROUTER_REQUESTS_WAIT);
    await waitRealMs(100);
    expect(server.requests.slice(4)).toEqual([HEALTH]);
    unloaded.resolve(undefined);
    await reopened;

    expect(server.requests.slice(4)).toEqual([HEALTH, LOAD, READY]);
    expect(answered.slice(3)).toEqual([
      "GET /health",
      "POST /models/unload",
      "POST /models/load",
      "GET /props?model=qwen",
    ]);
  });
});
