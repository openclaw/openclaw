import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { ProviderLocalServiceLease } from "../agents/provider-local-service-target.js";
import {
  createConfiguredProviderLocalServiceAcquirer,
  getManagedProviderLocalServiceDiagnosticsForTest,
  stopManagedProviderLocalServices,
} from "../agents/provider-local-service.js";
import { createProviderLocalServiceTestFixture } from "../agents/provider-local-service.test-support.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createDeferredCore } from "../shared/deferred.js";

const rows = vi.hoisted(() => new Map<string, SessionEntry>());
const sessionRead = vi.hoisted(() => ({ gate: undefined as Promise<void> | undefined }));
const acquire = vi.hoisted(() => vi.fn());
const acquireSignal = vi.hoisted(() => vi.fn());
const acpMeta = vi.hoisted(() =>
  vi.fn(async (_params: { sessionKey: string }): Promise<unknown> => undefined),
);
const guardedFetch = vi.hoisted(() => vi.fn());
// On battery, as macOS and Windows report it: the cached reading is "ac" until a new one returns.
const readPower = vi.hoisted(() => vi.fn(async (): Promise<"ac" | "battery"> => "battery"));

vi.mock("../infra/host-power.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/host-power.js")>()),
  getHostPowerSource: () => "ac",
  readCurrentHostPowerSource: readPower,
}));
const preloadLog = vi.hoisted(() => vi.fn());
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
    await sessionRead.gate;
    return { canonicalKey: sessionKey, entry: rows.get(sessionKey) };
  },
}));
vi.mock("../acp/runtime/session-meta-readonly.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../acp/runtime/session-meta-readonly.js")>()),
  readAcpSessionMetaForEntryAsync: acpMeta,
}));
vi.mock("./session-utils-store-lineage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-utils-store-lineage.js")>()),
  prepareGatewaySessionEntryReader: async () => (key: string) => rows.get(key),
}));
vi.mock("../agents/provider-local-service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/provider-local-service.js")>();
  return {
    ...actual,
    createConfiguredProviderLocalServiceAcquirer: (
      getConfig: () => OpenClawConfig,
      options?: { forChatPreload?: boolean },
    ) => {
      const real = actual.createConfiguredProviderLocalServiceAcquirer(getConfig, options);
      return (target: Parameters<typeof real>[0], signal?: AbortSignal | null) => {
        acquireSignal(signal);
        return acquire({ ...target, ...options }) ?? real(target, signal);
      };
    },
  };
});
vi.mock("../infra/net/fetch-guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/net/fetch-guard.js")>();
  return {
    ...actual,
    fetchConfiguredLocalOriginWithSsrFGuard: (
      params: Parameters<typeof actual.fetchConfiguredLocalOriginWithSsrFGuard>[0],
    ) => guardedFetch(params) ?? actual.fetchConfiguredLocalOriginWithSsrFGuard(params),
  };
});

import { preloadShownChatModel } from "./chat-open-preload.js";

const CHAT = "agent:main:dashboard:chat";
const PARENT = "agent:main:dashboard:parent";

function modelRow(id: string) {
  return {
    id,
    name: id,
    reasoning: false,
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_768,
    maxTokens: 2_048,
  };
}

function localProvider(
  port: number,
  service: Partial<NonNullable<ModelProviderConfig["localService"]>> = {},
) {
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    api: "openai-completions" as const,
    models: [modelRow("qwen")],
    localService: {
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      healthUrl: `http://127.0.0.1:${port}/health`,
      ...service,
    },
  };
}

function config(): OpenClawConfig {
  return {
    agents: { defaults: { model: { primary: "local/qwen" } } },
    models: {
      providers: {
        local: localProvider(18_001),
        picked: { ...localProvider(18_002), models: [modelRow("big")] },
        remote: { baseUrl: "https://models.example.com/v1", models: [modelRow("hosted")] },
      },
    },
  } as OpenClawConfig;
}

function row(fields: Partial<SessionEntry> = {}): SessionEntry {
  return { sessionId: "session-1", updatedAt: 1, ...fields } as SessionEntry;
}

function pick(provider: string, model: string, source: "user" | "auto"): Partial<SessionEntry> {
  return { providerOverride: provider, modelOverride: model, modelOverrideSource: source };
}

function local(cfg: OpenClawConfig) {
  return cfg.models!.providers!.local!;
}

function fakeLease() {
  const lease = { release: vi.fn() } satisfies ProviderLocalServiceLease;
  acquire.mockResolvedValue(lease);
  return lease;
}

beforeEach(() => {
  rows.clear();
  sessionRead.gate = undefined;
  acquire.mockReset();
  acquireSignal.mockClear();
  acpMeta.mockReset();
  guardedFetch.mockReset();
  readPower.mockClear();
  preloadLog.mockClear();
});

describe("preloadShownChatModel", () => {
  it.each([
    { name: "as sessions.create records it", entry: { chatType: "direct" as const } },
    { name: "recorded before chats were stamped", entry: {} },
  ])("starts a shown chat's default model server ($name)", async ({ entry }) => {
    const lease = fakeLease();
    rows.set(CHAT, row(entry));

    await preloadShownChatModel({ cfg: config(), agentId: "main", sessionKey: CHAT });

    expect(acquire).toHaveBeenCalledWith({
      providerId: "local",
      baseUrl: "http://127.0.0.1:18001/v1",
      forChatPreload: true,
    });
    expect(lease.release).toHaveBeenCalledTimes(1);
  });

  it("starts the agent's default model server for a New chat page", async () => {
    fakeLease();

    await preloadShownChatModel({ cfg: config(), agentId: "main" });

    expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ providerId: "local" }));
  });

  it("starts the server when the model's row repeats the provider's endpoint", async () => {
    // As llama.cpp setup can write it; another model's own endpoint does not count.
    fakeLease();
    const cfg = config();
    local(cfg).models = [
      { ...modelRow("qwen"), baseUrl: local(cfg).baseUrl },
      { ...modelRow("other"), baseUrl: "http://127.0.0.1:18003/v1" },
    ];

    await preloadShownChatModel({ cfg, agentId: "main" });

    expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ providerId: "local" }));
  });

  it("starts the server of a model you picked for the chat", async () => {
    fakeLease();
    rows.set("agent:main:main", row(pick("picked", "big", "user")));

    await preloadShownChatModel({ cfg: config(), agentId: "main", sessionKey: "agent:main:main" });

    expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ providerId: "picked" }));
  });

  it.each([
    {
      name: "another entry for the provider only names it",
      edit: (cfg: OpenClawConfig) =>
        void (cfg.models!.providers!["local "] = {
          baseUrl: local(cfg).baseUrl,
          models: local(cfg).models,
          name: "Local server",
        }),
    },
    {
      name: "the provider only allows private networks",
      edit: (cfg: OpenClawConfig) => void (local(cfg).request = { allowPrivateNetwork: true }),
    },
  ])("still starts the server when $name", async ({ edit }) => {
    fakeLease();
    const cfg = config();
    edit(cfg);

    await preloadShownChatModel({ cfg, agentId: "main" });

    expect(acquire).toHaveBeenCalledTimes(1);
  });

  it.each<{
    name: string;
    edit?: (cfg: OpenClawConfig) => void;
    key?: string;
    entry?: Partial<SessionEntry>;
    parent?: Partial<SessionEntry>;
    acpOwned?: boolean;
  }>([
    {
      name: "the setting is off",
      edit: (cfg) => {
        cfg.models!.localModels = { preloadOnChatOpen: { pluggedIn: false, onBattery: false } };
      },
    },
    {
      name: "cloud workers are configured",
      edit: (cfg) => void Object.assign(cfg, { cloudWorkers: {} }),
    },
    {
      name: "channel model routes are configured",
      edit: (cfg) => void (cfg.channels = { modelByChannel: { telegram: { "*": "local/qwen" } } }),
    },
    { name: "the session is not a chat", key: "agent:main:cron:nightly" },
    {
      name: "the direct chat is not a dashboard chat",
      key: "agent:main:tui-1",
      entry: { chatType: "direct" },
    },
    {
      name: "the session is a dashboard chat's heartbeat run",
      key: `${CHAT}:heartbeat`,
      entry: { chatType: "direct", heartbeatIsolatedBaseSessionKey: CHAT },
    },
    {
      name: "ACP owns the chat",
      entry: { acp: { backend: "codex" } } as unknown as Partial<SessionEntry>,
    },
    { name: "ACP's own records own the chat", acpOwned: true },
    {
      name: "the chat runs in a device folder",
      entry: { deviceFolder: { deviceId: "d", path: "/w" } },
    },
    { name: "the chat runs in a repository workspace", entry: { repositoryWorkspaceId: "repo-1" } },
    {
      name: "the chat is routed to a channel",
      entry: {
        delivery: { kind: "external", context: { channel: "telegram" }, origin: {} },
      } as unknown as Partial<SessionEntry>,
    },
    {
      name: "the chat inherits its parent's model",
      entry: { parentSessionKey: PARENT },
      parent: pick("local", "qwen", "user"),
    },
    { name: "the model was chosen automatically", entry: pick("local", "qwen", "auto") },
    { name: "the model has no managed server", entry: pick("remote", "hosted", "user") },
    {
      name: "a runtime policy runs the model's turns in another harness",
      edit: (cfg) =>
        void (cfg.agents!.defaults!.models = { "local/qwen": { agentRuntime: { id: "codex" } } }),
    },
    {
      name: "the chat's transcript belongs to another harness",
      entry: { modelSelectionLocked: true, agentHarnessId: "claude-cli" },
    },
    {
      name: "the server has no healthUrl",
      edit: (cfg) => void delete local(cfg).localService!.healthUrl,
    },
    {
      name: "the server's healthUrl is on another computer",
      edit: (cfg) =>
        void (local(cfg).localService!.healthUrl = "https://health.example.test/ready"),
    },
    {
      name: "another entry for the provider names another server",
      edit: (cfg) =>
        void (cfg.models!.providers!["local "] = {
          ...local(cfg),
          baseUrl: "http://127.0.0.1:18009/v1",
        }),
    },
    {
      name: "another entry for the provider runs another server",
      edit: (cfg) =>
        void (cfg.models!.providers!["local "] = {
          ...local(cfg),
          localService: { ...local(cfg).localService!, args: ["--other"] },
        }),
    },
    { name: "the provider has an API key", edit: (cfg) => void (local(cfg).apiKey = "sk-local") },
    {
      name: "the provider has an API key and auth none",
      edit: (cfg) => void Object.assign(local(cfg), { auth: "none", apiKey: "sk-local" }),
    },
    {
      name: "another entry for the provider sends headers",
      edit: (cfg) =>
        void (cfg.models!.providers!["local "] = { ...local(cfg), headers: { "X-Key": "k" } }),
    },
    {
      name: "the provider's requests use a client certificate",
      edit: (cfg) => void (local(cfg).request = { tls: { cert: "cert", key: "key" } }),
    },
    {
      name: "the provider's requests go through a proxy",
      edit: (cfg) => void (local(cfg).request = { proxy: { mode: "env-proxy" } }),
    },
    {
      name: "the provider sends headers",
      edit: (cfg) => void (local(cfg).headers = { "X-Key": "k" }),
    },
    {
      name: "the provider's requests carry headers",
      edit: (cfg) => void (local(cfg).request = { headers: { "X-Key": "k" } }),
    },
    {
      name: "the provider's requests carry auth",
      edit: (cfg) =>
        void (local(cfg).request = { auth: { mode: "authorization-bearer", token: "t" } }),
    },
    {
      name: "the model sends headers",
      edit: (cfg) =>
        void (local(cfg).models = [{ ...modelRow("qwen"), headers: { "X-Key": "k" } }]),
    },
    {
      name: "the model's row, its id written with spaces, sends headers",
      edit: (cfg) =>
        void (local(cfg).models = [{ ...modelRow(" qwen "), headers: { "X-Key": "k" } }]),
    },
    {
      name: "another entry for the provider gives the model headers",
      edit: (cfg) =>
        void (cfg.models!.providers!["local "] = {
          ...local(cfg),
          models: [{ ...modelRow("qwen"), headers: { "X-Key": "k" } }],
        }),
    },
    {
      name: "the model has its own endpoint",
      edit: (cfg) =>
        void (local(cfg).models = [{ ...modelRow("qwen"), baseUrl: "http://127.0.0.1:18003/v1" }]),
    },
    {
      name: "the model's row, its id written with spaces, has its own endpoint",
      edit: (cfg) =>
        void (local(cfg).models = [
          { ...modelRow(" qwen "), baseUrl: "http://127.0.0.1:18003/v1" },
        ]),
    },
  ])("starts nothing when $name", async ({ edit, key = CHAT, entry, parent, acpOwned }) => {
    fakeLease();
    const cfg = config();
    edit?.(cfg);
    rows.set(key, row(entry));
    if (parent) {
      rows.set(PARENT, row(parent));
    }
    if (acpOwned) {
      acpMeta.mockImplementation(async ({ sessionKey }) =>
        sessionKey === key ? { backend: "codex" } : undefined,
      );
    }

    await preloadShownChatModel({ cfg, agentId: "main", sessionKey: key });

    expect(acquire).not.toHaveBeenCalled();
  });

  it("starts nothing when the Gateway starts to close while it reads the chat", async () => {
    fakeLease();
    rows.set(CHAT, row());
    const read = createDeferredCore();
    sessionRead.gate = read.promise;
    const closing = new AbortController();
    const preload = preloadShownChatModel({
      cfg: config(),
      agentId: "main",
      sessionKey: CHAT,
      signal: closing.signal,
    });

    closing.abort();
    read.resolve();
    await preload;

    expect(acquire).not.toHaveBeenCalled();
    expect(preloadLog).toHaveBeenCalledWith("Local model preload skipped: the Gateway is closing");
  });

  it("hands the Gateway's closing signal to the server start", async () => {
    fakeLease();
    const closing = new AbortController();

    await preloadShownChatModel({ cfg: config(), agentId: "main", signal: closing.signal });

    expect(acquireSignal).toHaveBeenCalledWith(closing.signal);
  });

  it.each([
    { name: "on only when plugged in", pluggedIn: true, onBattery: false, starts: 0 },
    { name: "on only on battery", pluggedIn: false, onBattery: true, starts: 1 },
  ])(
    "reads the power source before it decides ($name)",
    async ({ pluggedIn, onBattery, starts }) => {
      fakeLease();
      const cfg = config();
      cfg.models!.localModels = { preloadOnChatOpen: { pluggedIn, onBattery } };

      await preloadShownChatModel({ cfg, agentId: "main" });

      expect(readPower).toHaveBeenCalledTimes(1);
      expect(acquire).toHaveBeenCalledTimes(starts);
    },
  );

  it("reads no power source when both values are the same", async () => {
    fakeLease();

    await preloadShownChatModel({ cfg: config(), agentId: "main" });

    expect(readPower).not.toHaveBeenCalled();
    expect(acquire).toHaveBeenCalledTimes(1);
  });

  it("starts nothing while another preload is starting", async () => {
    const started = createDeferredCore<ProviderLocalServiceLease>();
    acquire.mockReturnValueOnce(started.promise);
    const first = preloadShownChatModel({ cfg: config(), agentId: "main" });
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1));

    await preloadShownChatModel({ cfg: config(), agentId: "main" });
    expect(acquire).toHaveBeenCalledTimes(1);

    started.resolve({ release: vi.fn() });
    await first;
    fakeLease();
    await preloadShownChatModel({ cfg: config(), agentId: "main" });
    expect(acquire).toHaveBeenCalledTimes(2);
  });

  it("settles a failed start and admits the next one", async () => {
    acquire.mockRejectedValueOnce(new Error("did not become ready in time"));

    await expect(
      preloadShownChatModel({ cfg: config(), agentId: "main" }),
    ).resolves.toBeUndefined();
    fakeLease();
    await preloadShownChatModel({ cfg: config(), agentId: "main" });

    expect(acquire).toHaveBeenCalledTimes(2);
  });
});

describe("preloadShownChatModel with a llama.cpp router", () => {
  const fixture = createProviderLocalServiceTestFixture();
  const servers: http.Server[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    await fixture.cleanup();
  });

  async function router(answer: (res: http.ServerResponse, url?: string) => void) {
    const requests: string[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString()));
      req.on("end", () => {
        requests.push(`${req.method} ${req.url} ${body}`);
        answer(res, req.url);
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    return { port: (server.address() as AddressInfo).port, requests };
  }

  function routerConfig(
    port: number,
    service: Partial<NonNullable<ModelProviderConfig["localService"]>> = {},
  ) {
    const cfg = config();
    cfg.models!.providers!.local = localProvider(port, {
      args: ["--models-preset", "/models/models.ini"],
      ...service,
    });
    return cfg;
  }

  // A process that stands in for the router; node leaves the arguments after "--" to the script.
  const STAND_IN_ROUTER = {
    args: ["-e", "setInterval(() => {}, 1000)", "--", "--models-preset", "/models/models.ini"],
  };

  /** Another caller's lease on a router started for it: unhealthy, then healthy. */
  async function holdForAnotherCaller(cfg: OpenClawConfig) {
    const lease = await createConfiguredProviderLocalServiceAcquirer(() => cfg)({
      providerId: "local",
      baseUrl: local(cfg).baseUrl,
    });
    expect(lease).toBeDefined();
    return lease!;
  }

  /** Preloads while another caller holds a router; its health check answers `healthAtOpen`. */
  async function preloadWhileAnotherCallerHolds(healthAtOpen: number) {
    // Before the other caller's start, once started, and when the chat opens.
    const health = [503, 200, healthAtOpen];
    const server = await router((res, url) => {
      res.statusCode = url === "/health" ? (health.shift() ?? 503) : 200;
      res.end();
    });
    const cfg = routerConfig(server.port, { ...STAND_IN_ROUTER, idleStopMs: 1 });
    const other = await holdForAnotherCaller(cfg);

    await preloadShownChatModel({ cfg, agentId: "main" });
    const posts = server.requests.filter((request) => request.startsWith("POST"));

    // The preload keeps nothing: the router unloads once the other caller lets go.
    other.release();
    await vi.waitFor(() => expect(getManagedProviderLocalServiceDiagnosticsForTest()).toEqual([]), {
      timeout: 5_000,
    });
    return posts;
  }

  /** A router whose health check answers `health` in turn, then redirects to a passing check. */
  async function redirectingRouter(health: number[] = []) {
    return await router((res, url) => {
      const status = url === "/health" ? (health.shift() ?? 302) : 200;
      res.statusCode = status;
      if (status === 302) {
        res.setHeader("location", "/ready");
      }
      res.end();
    });
  }

  it("loads the model into a router another caller holds", async () => {
    expect(await preloadWhileAnotherCallerHolds(200)).toEqual([
      'POST /models/load {"model":"qwen"}',
    ]);
  });

  it("loads nothing into a router that fails its health check while another caller holds it", async () => {
    expect(await preloadWhileAnotherCallerHolds(503)).toEqual([]);
    expect(preloadLog).toHaveBeenCalledWith(
      "Local model preload skipped: the local server did not pass its health check",
    );
  });

  it.each([
    { name: "a server it starts", anotherCaller: false },
    { name: "a server another caller holds", anotherCaller: true },
  ])("follows no redirect from the health check of $name", async ({ anotherCaller }) => {
    // Another caller's server starts unhealthy, then is healthy; then every check redirects.
    const server = await redirectingRouter(anotherCaller ? [503, 200] : []);
    const cfg = routerConfig(server.port, { ...STAND_IN_ROUTER, readyTimeoutMs: 1_000 });
    const other = anotherCaller ? await holdForAnotherCaller(cfg) : undefined;

    await preloadShownChatModel({ cfg, agentId: "main" });
    other?.release();

    expect(server.requests).not.toContainEqual(expect.stringMatching(/^GET \/ready /));
    expect(server.requests.filter((request) => request.startsWith("POST"))).toEqual([]);
  });

  // Covers the 5 s readiness limit below, which a request that never joins would wait out.
  const JOINED_START_TEST_TIMEOUT_MS = 15_000;

  it(
    "lets a request sent while it starts the server follow the health check's redirect",
    async () => {
      const server = await redirectingRouter();
      const cfg = routerConfig(server.port, {
        ...STAND_IN_ROUTER,
        idleStopMs: 1,
        readyTimeoutMs: 5_000,
      });
      const preload = preloadShownChatModel({ cfg, agentId: "main" });
      // The preload's start has a running server that has not passed a check.
      await vi.waitFor(() =>
        expect(getManagedProviderLocalServiceDiagnosticsForTest()[0]?.pid).toBeDefined(),
      );

      const requestLease = await holdForAnotherCaller(cfg);
      await preload;

      // The request's checks passed the start; the preload's own check does not pass.
      expect(server.requests.filter((request) => request.startsWith("POST"))).toEqual([]);
      expect(preloadLog).toHaveBeenCalledWith(
        "Local model preload skipped: the local server did not pass its health check",
      );
      requestLease.release();
      await vi.waitFor(
        () => expect(getManagedProviderLocalServiceDiagnosticsForTest()).toEqual([]),
        { timeout: 5_000 },
      );
    },
    JOINED_START_TEST_TIMEOUT_MS,
  );

  it("leaves a running server whose health check redirects as it is", async () => {
    // A request starts the server (unhealthy before its start) and lets go; it keeps running.
    const server = await redirectingRouter([503]);
    const cfg = routerConfig(server.port, { ...STAND_IN_ROUTER, readyTimeoutMs: 1_000 });
    (await holdForAnotherCaller(cfg)).release();
    const [running] = getManagedProviderLocalServiceDiagnosticsForTest();
    expect(running?.pid).toBeDefined();

    await preloadShownChatModel({ cfg, agentId: "main" });

    const [after] = getManagedProviderLocalServiceDiagnosticsForTest();
    expect(after).toBe(running);
    expect(after?.exit).toBeUndefined();
    expect(server.requests.filter((request) => request.startsWith("POST"))).toEqual([]);
    expect(preloadLog).toHaveBeenCalledWith(
      "Local model preload skipped: the local server did not pass its health check",
    );
  });

  it.each([
    { name: "preset as its own argument", args: ["--models-preset", "/models/models.ini"] },
    { name: "preset after =", args: ["--models-preset=/models/models.ini"] },
  ])(
    "asks the router to load the chat's model and holds the lease until it answers ($name)",
    async ({ args }) => {
      const answer = createDeferredCore();
      const server = await router((res) => {
        void answer.promise.then(() => res.end('{"success":true}'));
      });
      const lease = fakeLease();

      const preload = preloadShownChatModel({
        cfg: routerConfig(server.port, { args }),
        agentId: "main",
      });

      await vi.waitFor(() =>
        expect(server.requests).toEqual(['POST /models/load {"model":"qwen"}']),
      );
      expect(lease.release).not.toHaveBeenCalled();
      answer.resolve();
      await preload;
      expect(lease.release).toHaveBeenCalledTimes(1);
      expect(preloadLog).toHaveBeenCalledWith("Local model preload finished: local/qwen");
    },
  );

  it("counts a model the router's preset does not name yet as not preloaded", async () => {
    // What llama.cpp b12774's router answers for a model with no preset section.
    const server = await router((res) => {
      res.statusCode = 404;
      res.end('{"error":{"message":"File Not Found","type":"not_found_error","code":404}}');
    });
    const lease = fakeLease();

    await preloadShownChatModel({ cfg: routerConfig(server.port), agentId: "main" });

    expect(server.requests).toEqual(['POST /models/load {"model":"qwen"}']);
    expect(lease.release).toHaveBeenCalledTimes(1);
    expect(preloadLog).toHaveBeenCalledWith(
      "Local model not preloaded: the router's preset has no qwen yet",
    );
    expect(preloadLog).not.toHaveBeenCalledWith(expect.stringContaining("preload finished"));
  });

  it("asks the router at its root when the base URL ends in a slash", async () => {
    const server = await router((res) => res.end('{"success":true}'));
    fakeLease();
    const cfg = routerConfig(server.port);
    local(cfg).baseUrl = `http://127.0.0.1:${server.port}/v1/`;

    await preloadShownChatModel({ cfg, agentId: "main" });

    expect(server.requests).toEqual(['POST /models/load {"model":"qwen"}']);
  });

  it("asks nothing of a server that loads its model at start", async () => {
    const server = await router((res) => res.end());
    const lease = fakeLease();

    await preloadShownChatModel({
      cfg: routerConfig(server.port, { args: ["-m", "/models/qwen.gguf"] }),
      agentId: "main",
    });

    expect(server.requests).toEqual([]);
    expect(lease.release).toHaveBeenCalledTimes(1);
  });

  it("asks nothing of a router on another computer", async () => {
    guardedFetch.mockResolvedValue({ response: new Response(null), release: async () => {} });
    fakeLease();
    const cfg = routerConfig(8080);
    local(cfg).baseUrl = "http://192.168.1.50:8080/v1";

    await preloadShownChatModel({ cfg, agentId: "main" });

    expect(acquire).toHaveBeenCalledTimes(1);
    expect(guardedFetch).not.toHaveBeenCalled();
  });

  it("releases the lease when the router cannot be reached", async () => {
    const lease = fakeLease();

    await expect(
      preloadShownChatModel({ cfg: routerConfig(await fixture.claimPort()), agentId: "main" }),
    ).resolves.toBeUndefined();

    expect(lease.release).toHaveBeenCalledTimes(1);
  });

  // Far below the 120 s default the provider would otherwise get, and the default test timeout.
  const ROUTER_SILENCE_TEST_TIMEOUT_MS = 10_000;

  it(
    "stops waiting for a router that never answers after readyTimeoutMs",
    async () => {
      const server = await router(() => {});
      const lease = fakeLease();

      await preloadShownChatModel({
        cfg: routerConfig(server.port, { readyTimeoutMs: 50 }),
        agentId: "main",
      });

      expect(server.requests).toHaveLength(1);
      expect(lease.release).toHaveBeenCalledTimes(1);
    },
    ROUTER_SILENCE_TEST_TIMEOUT_MS,
  );

  it(
    "stops waiting for the router when the Gateway starts to close",
    async () => {
      const server = await router(() => {});
      const lease = fakeLease();
      const closing = new AbortController();
      const preload = preloadShownChatModel({
        cfg: routerConfig(server.port, { readyTimeoutMs: 60_000 }),
        agentId: "main",
        signal: closing.signal,
      });
      await vi.waitFor(() => expect(server.requests).toHaveLength(1));

      closing.abort();
      await preload;

      expect(lease.release).toHaveBeenCalledTimes(1);
    },
    ROUTER_SILENCE_TEST_TIMEOUT_MS,
  );
});

describe("preloadShownChatModel with a stand-in server", () => {
  const fixture = createProviderLocalServiceTestFixture();
  const tempDirs = createTempDirTracker();
  afterEach(async () => {
    await fixture.cleanup();
    tempDirs.cleanup();
  });

  function standIn(port: number, startsPath: string, serve: boolean): OpenClawConfig {
    const listen = serve
      ? `require("node:http").createServer((req,res)=>res.end("ok")).listen(${port},"127.0.0.1");`
      : "setInterval(()=>{},1000);";
    const cfg = config();
    cfg.models!.providers!.local = localProvider(port, {
      args: [
        "-e",
        `require("node:fs").appendFileSync(${JSON.stringify(startsPath)},"start\\n");${listen}`,
      ],
      readyTimeoutMs: serve ? 5_000 : 60_000,
      idleStopMs: 1,
    });
    return cfg;
  }

  it("starts the server, sends it nothing, and lets it unload after the idle time", async () => {
    const port = await fixture.claimPort();
    const startsPath = path.join(tempDirs.make("openclaw-chat-preload-"), "starts.txt");

    await preloadShownChatModel({ cfg: standIn(port, startsPath, true), agentId: "main" });

    expect(fs.readFileSync(startsPath, "utf8")).toBe("start\n");
    await expect
      .poll(async () => (await fetch(`http://127.0.0.1:${port}/health`).catch(() => null))?.ok)
      .toBeUndefined();
  });

  it("never holds Gateway shutdown while the server starts", async () => {
    const port = await fixture.claimPort();
    const startsPath = path.join(tempDirs.make("openclaw-chat-preload-"), "starts.txt");
    const preload = preloadShownChatModel({
      cfg: standIn(port, startsPath, false),
      agentId: "main",
    });
    await vi.waitFor(() => expect(fs.existsSync(startsPath)).toBe(true));

    await stopManagedProviderLocalServices();

    await expect(preload).resolves.toBeUndefined();
  });

  // Far below the stand-in's 60 s readiness limit.
  const CLOSING_TEST_TIMEOUT_MS = 10_000;

  it(
    "stops starting the server when the Gateway starts to close",
    async () => {
      const port = await fixture.claimPort();
      const startsPath = path.join(tempDirs.make("openclaw-chat-preload-"), "starts.txt");
      const closing = new AbortController();
      const preload = preloadShownChatModel({
        cfg: standIn(port, startsPath, false),
        agentId: "main",
        signal: closing.signal,
      });
      await vi.waitFor(() => expect(fs.existsSync(startsPath)).toBe(true));

      closing.abort();

      await expect(preload).resolves.toBeUndefined();
      expect(preloadLog).toHaveBeenCalledWith(
        expect.stringMatching(/^Local model preload failed: .*abort/i),
      );
    },
    CLOSING_TEST_TIMEOUT_MS,
  );
});
