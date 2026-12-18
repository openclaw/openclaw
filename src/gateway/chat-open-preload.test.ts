import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createAdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import type { ProviderLocalServiceLease } from "../agents/provider-local-service-target.js";
import {
  createConfiguredProviderLocalServiceAcquirer,
  getManagedProviderLocalServiceDiagnosticsForTest,
} from "../agents/provider-local-service.js";
import { createProviderLocalServiceTestFixture } from "../agents/provider-local-service.test-support.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  registerActiveManagedProxyUrl,
  stopActiveManagedProxyRegistration,
} from "../infra/net/proxy/active-proxy-state.js";
import { createDeferredCore } from "../shared/deferred.js";
import { decideTurnGrant } from "./operator-admission.js";

const rows = vi.hoisted(() => new Map<string, SessionEntry>());
const sessionRead = vi.hoisted(() => ({ gate: undefined as Promise<void> | undefined }));
const acquire = vi.hoisted(() => vi.fn());
const acquireSignal = vi.hoisted(() => vi.fn());
const acpMeta = vi.hoisted(() =>
  vi.fn(async (_params: { sessionKey: string }): Promise<unknown> => undefined),
);
const guardedFetch = vi.hoisted(() => vi.fn());
const readPower = vi.hoisted(() => vi.fn((): "ac" | "battery" => "battery"));

vi.mock("../infra/host-power.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/host-power.js")>()),
  getHostPowerSource: readPower,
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

/** An admitted operator role whose model policy allows only `allowed`; counts the holds on it. */
function operatorAllowing(...allowed: string[]) {
  const holds = { count: 0 };
  const authority = createAdmittedRunOperatorAuthority({
    canonicalIdentity: null,
    profileId: "limited-operator",
    scopes: ["operator.write"],
    grant: decideTurnGrant(["operator.write"]),
    modelPolicy: {
      models: [],
      allows: (ref) => allowed.includes(`${ref.provider}/${ref.model}`),
    },
    retain: () => {
      holds.count++;
      return () => void holds.count--;
    },
  });
  return { authority, holds };
}

function operatorUntil(signal: AbortSignal) {
  return createAdmittedRunOperatorAuthority({
    canonicalIdentity: null,
    profileId: "leaving-operator",
    scopes: ["operator.write"],
    grant: decideTurnGrant(["operator.write"]),
    signal,
  });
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

type Case = {
  name: string;
  edit?: (cfg: OpenClawConfig) => void;
  entry?: Partial<SessionEntry>;
  chat?: Partial<Parameters<typeof preloadShownChatModel>[0]>;
};

describe("preloadShownChatModel", () => {
  it.each<Case & { provider: string }>([
    { name: "a shown chat's default model", provider: "local", chat: { sessionKey: CHAT } },
    { name: "a New chat page's default model", provider: "local" },
    { name: "the model a New chat page picked", provider: "picked", chat: { model: "picked/big" } },
    {
      name: "the model you picked for the chat, over a route for the app's channel",
      provider: "picked",
      chat: { sessionKey: CHAT },
      entry: pick("picked", "big", "user"),
      edit: (cfg) => void (cfg.channels = { modelByChannel: { webchat: { "*": "local/qwen" } } }),
    },
    {
      name: "the model a chat inherits from its parent",
      provider: "picked",
      chat: { sessionKey: CHAT },
      entry: { parentSessionKey: PARENT },
    },
    {
      name: "a model whose row repeats the provider's endpoint",
      provider: "local",
      edit: (cfg) =>
        void (local(cfg).models = [{ ...modelRow("qwen"), baseUrl: local(cfg).baseUrl }]),
    },
    {
      name: "a provider that only allows private networks",
      provider: "local",
      edit: (cfg) => void (local(cfg).request = { allowPrivateNetwork: true }),
    },
    {
      name: "a provider another entry only names",
      provider: "local",
      edit: (cfg) =>
        void (cfg.models!.providers!["local "] = {
          baseUrl: local(cfg).baseUrl,
          models: local(cfg).models,
          name: "Local server",
        }),
    },
    {
      name: "a provider with the default health check",
      provider: "local",
      edit: (cfg) => void delete local(cfg).localService!.healthUrl,
    },
    {
      name: "a provider with the no-auth marker",
      provider: "local",
      edit: (cfg) => void (local(cfg).apiKey = "custom-local"),
    },
  ])(
    "starts the server of $name and lets the lease go",
    async ({ provider, chat, entry, edit }) => {
      const lease = fakeLease();
      const cfg = config();
      edit?.(cfg);
      rows.set(PARENT, row(pick("picked", "big", "user")));
      rows.set(CHAT, row(entry));

      await preloadShownChatModel({ getConfig: () => cfg, agentId: "main", ...chat });

      expect(acquire).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: provider, forChatPreload: true }),
      );
      expect(lease.release).toHaveBeenCalledTimes(1);
    },
  );

  it.each<Case & { acpOwned?: boolean }>([
    {
      name: "the setting is off",
      edit: (cfg) =>
        void (cfg.models!.localModels = {
          preloadOnChatOpen: { pluggedIn: false, onBattery: false },
        }),
    },
    {
      name: "cloud workers are configured",
      edit: (cfg) => void Object.assign(cfg, { cloudWorkers: {} }),
    },
    { name: "ACP's own records own the chat", acpOwned: true },
    {
      name: "the chat runs in a device folder",
      entry: { deviceFolder: { deviceId: "d", path: "/w" } },
    },
    { name: "the model was chosen automatically", entry: pick("local", "qwen", "auto") },
    {
      name: "a route for the app's channel can choose the chat's model",
      edit: (cfg) => void (cfg.channels = { modelByChannel: { webchat: { "*": "picked/big" } } }),
    },
    {
      name: "a route for the channel the chat delivers to can choose its model",
      edit: (cfg) => void (cfg.channels = { modelByChannel: { Telegram: { "*": "picked/big" } } }),
      entry: {
        delivery: { kind: "external", context: { channel: "telegram" }, origin: {} },
      } as unknown as Partial<SessionEntry>,
    },
    { name: "the model has no managed server", entry: pick("remote", "hosted", "user") },
    {
      name: "the caller's operator role cannot use the model",
      chat: { operator: operatorAllowing("remote/hosted").authority },
    },
    {
      name: "the chat's transcript belongs to another harness",
      entry: { modelSelectionLocked: true, agentHarnessId: "claude-cli" },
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
      name: "the server's healthUrl is on another computer",
      edit: (cfg) =>
        void (local(cfg).localService!.healthUrl = "https://health.example.test/ready"),
    },
    {
      name: "the provider's requests may not reach this computer",
      edit: (cfg) => void (local(cfg).request = { allowPrivateNetwork: false }),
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
      name: "the provider sends an API key",
      edit: (cfg) => void (local(cfg).apiKey = "sk-local"),
    },
    {
      name: "the provider pairs the no-auth marker with another auth mode",
      edit: (cfg) => void Object.assign(local(cfg), { apiKey: "custom-local", auth: "token" }),
    },
    {
      name: "the model has its own endpoint",
      edit: (cfg) =>
        void (local(cfg).models = [{ ...modelRow("qwen"), baseUrl: "http://127.0.0.1:18003/v1" }]),
    },
  ])("starts nothing when $name", async ({ edit, entry, chat, acpOwned }) => {
    fakeLease();
    const cfg = config();
    edit?.(cfg);
    rows.set(CHAT, row(entry));
    if (acpOwned) {
      acpMeta.mockResolvedValue({ backend: "codex" });
    }
    const onLoaded = vi.fn();

    await preloadShownChatModel({
      getConfig: () => cfg,
      agentId: "main",
      sessionKey: CHAT,
      onLoaded,
      ...chat,
    });

    expect(acquire).not.toHaveBeenCalled();
    expect(onLoaded).not.toHaveBeenCalled();
  });

  it.each([
    { name: "on only when plugged in", pluggedIn: true, onBattery: false, reads: 1, starts: 0 },
    { name: "on only on battery", pluggedIn: false, onBattery: true, reads: 1, starts: 1 },
    { name: "on for both", pluggedIn: true, onBattery: true, reads: 0, starts: 1 },
  ])(
    "reads the power source only when the values differ ($name)",
    async ({ pluggedIn, onBattery, reads, starts }) => {
      fakeLease();
      const cfg = config();
      cfg.models!.localModels = { preloadOnChatOpen: { pluggedIn, onBattery } };

      await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

      expect(readPower).toHaveBeenCalledTimes(reads);
      expect(acquire).toHaveBeenCalledTimes(starts);
    },
  );

  it.each([
    { stop: "gateway", line: "the Gateway is closing" },
    { stop: "access", line: "the caller's access ended" },
  ])(
    "starts nothing and says why when $stop stops while it reads the chat",
    async ({ stop, line }) => {
      fakeLease();
      rows.set(CHAT, row());
      const read = createDeferredCore();
      sessionRead.gate = read.promise;
      const access = new AbortController();
      const closing = new AbortController();
      const preload = preloadShownChatModel({
        getConfig: config,
        agentId: "main",
        sessionKey: CHAT,
        operator: operatorUntil(access.signal),
        signal: closing.signal,
      });

      (stop === "access" ? access : closing).abort();
      read.resolve();
      await preload;

      expect(acquire).not.toHaveBeenCalled();
      expect(preloadLog.mock.calls.flat().filter((l) => l.includes(" skipped:"))).toEqual([
        `Local model preload skipped: ${line}`,
      ]);
    },
  );

  it("hands the Gateway's closing signal to the server start", async () => {
    fakeLease();
    const closing = new AbortController();

    await preloadShownChatModel({ getConfig: config, agentId: "main", signal: closing.signal });

    expect(acquireSignal).toHaveBeenCalledWith(closing.signal);
  });

  it("preloads only the newest chat shown during a preload once that preload ends", async () => {
    const started = createDeferredCore<ProviderLocalServiceLease>();
    acquire.mockReturnValueOnce(started.promise);
    const first = preloadShownChatModel({ getConfig: config, agentId: "main" });
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1));
    rows.set(CHAT, row(pick("picked", "big", "user")));

    const replaced = preloadShownChatModel({
      getConfig: config,
      agentId: "main",
      model: "local/qwen",
    });
    const newest = preloadShownChatModel({ getConfig: config, agentId: "main", sessionKey: CHAT });
    expect(acquire).toHaveBeenCalledTimes(1);

    fakeLease();
    started.resolve({ release: vi.fn() });
    await Promise.all([first, replaced, newest]);
    expect(acquire.mock.calls.map(([target]) => target.providerId)).toEqual(["local", "picked"]);
  });

  it("starts nothing for a queued chat that left the screen while it waited, and lets its role go", async () => {
    const started = createDeferredCore<ProviderLocalServiceLease>();
    acquire.mockReturnValueOnce(started.promise);
    const first = preloadShownChatModel({ getConfig: config, agentId: "main" });
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1));
    rows.set(CHAT, row(pick("picked", "big", "user")));
    const role = operatorAllowing("picked/big");
    let onScreen = true;
    const queued = preloadShownChatModel({
      getConfig: config,
      agentId: "main",
      sessionKey: CHAT,
      operator: role.authority,
      isShown: () => onScreen,
    });
    expect(role.holds.count).toBe(1);

    onScreen = false;
    fakeLease();
    started.resolve({ release: vi.fn() });
    await Promise.all([first, queued]);

    expect(acquire.mock.calls.map(([target]) => target.providerId)).toEqual(["local"]);
    expect(role.holds.count).toBe(0);
  });

  it("reads the settings when a queued chat's preload starts, not when the chat was shown", async () => {
    const started = createDeferredCore<ProviderLocalServiceLease>();
    acquire.mockReturnValueOnce(started.promise);
    let current = config();
    const first = preloadShownChatModel({ getConfig: () => current, agentId: "main" });
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1));
    const queued = preloadShownChatModel({
      getConfig: () => current,
      agentId: "main",
      model: "picked/big",
    });

    current = config();
    current.models!.localModels = { preloadOnChatOpen: { pluggedIn: false, onBattery: false } };
    fakeLease();
    started.resolve({ release: vi.fn() });
    await Promise.all([first, queued]);

    expect(acquire).toHaveBeenCalledTimes(1);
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

  async function holdForAnotherCaller(cfg: OpenClawConfig) {
    const lease = await createConfiguredProviderLocalServiceAcquirer(() => cfg)({
      providerId: "local",
      baseUrl: local(cfg).baseUrl,
    });
    expect(lease).toBeDefined();
    return lease!;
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

  const posts = (requests: string[]) => requests.filter((request) => request.startsWith("POST"));

  it.each([
    { healthAtOpen: 200, loads: ['POST /models/load {"model":"qwen"}'] },
    { healthAtOpen: 503, loads: [] },
  ])(
    "loads into a server another caller holds only when its check answers $healthAtOpen",
    async ({ healthAtOpen, loads }) => {
      const health = [503, 200, healthAtOpen];
      const server = await router((res, url) => {
        res.statusCode = url === "/health" ? (health.shift() ?? 503) : 200;
        res.end();
      });
      const cfg = routerConfig(server.port, { ...STAND_IN_ROUTER, idleStopMs: 1 });
      const other = await holdForAnotherCaller(cfg);

      await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

      expect(posts(server.requests)).toEqual(loads);
      other.release();
      await vi.waitFor(
        () => expect(getManagedProviderLocalServiceDiagnosticsForTest()).toEqual([]),
        { timeout: 5_000 },
      );
    },
  );

  it.each([
    { name: "a server it starts", anotherCaller: false },
    { name: "a server another caller holds", anotherCaller: true },
  ])("follows no redirect from the health check of $name", async ({ anotherCaller }) => {
    const server = await redirectingRouter(anotherCaller ? [503, 200] : []);
    const cfg = routerConfig(server.port, { ...STAND_IN_ROUTER, readyTimeoutMs: 1_000 });
    const other = anotherCaller ? await holdForAnotherCaller(cfg) : undefined;

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });
    other?.release();

    expect(server.requests).not.toContainEqual(expect.stringMatching(/^GET \/ready /));
    expect(posts(server.requests)).toEqual([]);
  });

  it("leaves a running server whose health check redirects as it is", async () => {
    const server = await redirectingRouter([503]);
    const cfg = routerConfig(server.port, { ...STAND_IN_ROUTER, readyTimeoutMs: 1_000 });
    (await holdForAnotherCaller(cfg)).release();
    const [running] = getManagedProviderLocalServiceDiagnosticsForTest();

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

    const [after] = getManagedProviderLocalServiceDiagnosticsForTest();
    expect(after).toBe(running);
    expect(after?.exit).toBeUndefined();
  });

  it("lets a request sent while it starts the server follow the health check's redirect", async () => {
    const server = await redirectingRouter();
    const cfg = routerConfig(server.port, {
      ...STAND_IN_ROUTER,
      idleStopMs: 1,
      readyTimeoutMs: 5_000,
    });
    const preload = preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });
    await vi.waitFor(() =>
      expect(getManagedProviderLocalServiceDiagnosticsForTest()[0]?.pid).toBeDefined(),
    );

    const requestLease = await holdForAnotherCaller(cfg);
    await preload;

    expect(posts(server.requests)).toEqual([]);
    requestLease.release();
    await vi.waitFor(() => expect(getManagedProviderLocalServiceDiagnosticsForTest()).toEqual([]), {
      timeout: 5_000,
    });
  }, 15_000);

  it.each([
    { name: "preset as its own argument", args: ["--models-preset", "/models/models.ini"] },
    { name: "preset after =", args: ["--models-preset=/models/models.ini"], leaves: true },
  ])(
    "asks the router to load the chat's model and holds the lease until it is loaded ($name)",
    async ({ args, leaves }) => {
      let shown = true;
      const onLoaded = vi.fn();
      const loaded = createDeferredCore();
      const server = await router((res, url) => {
        if (url?.startsWith("/props")) {
          void loaded.promise.then(() => res.end("{}"));
        } else {
          res.end('{"success":true}');
        }
      });
      const lease = fakeLease();
      const cfg = routerConfig(server.port, { args });

      const preload = preloadShownChatModel({
        getConfig: () => cfg,
        agentId: "main",
        isShown: () => shown,
        onLoaded,
      });

      await vi.waitFor(() =>
        expect(server.requests).toEqual([
          'POST /models/load {"model":"qwen"}',
          "GET /props?model=qwen ",
        ]),
      );
      expect(lease.release).not.toHaveBeenCalled();
      // A page left during the load gets its model loaded and nothing after.
      shown = !leaves;
      loaded.resolve();
      await preload;
      expect(lease.release).toHaveBeenCalledTimes(1);
      expect(onLoaded).toHaveBeenCalledTimes(leaves ? 0 : 1);
    },
  );

  // llama.cpp's router answers a load of a model its preset does not list with 404, and a load of
  // a model it already runs with 400.
  it.each([
    { load: 400, line: "finished: local/qwen", waits: true },
    {
      load: 404,
      line: "skipped: the router does not list qwen yet; it loads with its first message",
      waits: false,
    },
    { load: 307, line: "failed: Too many redirects (limit: 0)", waits: false },
    { load: 500, line: "failed: the router answered HTTP 500 to load qwen", waits: false },
  ])("answers a load that gets HTTP $load: $line", async ({ load, line, waits }) => {
    const server = await router((res, url) => {
      const waiting = url?.startsWith("/props");
      res.statusCode = waiting ? 200 : load;
      if (res.statusCode === 307) {
        res.setHeader("location", "/elsewhere");
      }
      res.end("{}");
    });
    const lease = fakeLease();
    const role = operatorAllowing("local/qwen");
    const loaded: unknown[] = [];

    await preloadShownChatModel({
      getConfig: () => routerConfig(server.port),
      agentId: "main",
      operator: role.authority,
      onLoaded: (model) => loaded.push({ ...model, operatorHolds: role.holds.count }),
    });

    expect(server.requests).toEqual([
      'POST /models/load {"model":"qwen"}',
      ...(waits ? ["GET /props?model=qwen "] : []),
    ]);
    expect(lease.release).toHaveBeenCalledTimes(1);
    expect(preloadLog).toHaveBeenCalledWith(`Local model preload ${line}`);
    expect(loaded).toEqual(waits ? [{ provider: "local", model: "qwen", operatorHolds: 1 }] : []);
    expect(role.holds.count).toBe(0);
  });

  it.each([
    { name: "a server that loads its model at start", args: ["-m", "/models/qwen.gguf"] },
    { name: "a router on another computer", baseUrl: "http://192.168.1.50:8080/v1" },
  ])("asks nothing of $name", async ({ args, baseUrl }) => {
    fakeLease();
    const cfg = routerConfig(8080, args ? { args } : {});
    if (baseUrl) {
      local(cfg).baseUrl = baseUrl;
    }

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

    expect(acquire).toHaveBeenCalledTimes(1);
    expect(guardedFetch).not.toHaveBeenCalled();
  });

  it("stops waiting for a router that never answers after readyTimeoutMs", async () => {
    const server = await router(() => {});
    const lease = fakeLease();
    const cfg = routerConfig(server.port, { readyTimeoutMs: 50 });

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

    expect(lease.release).toHaveBeenCalledTimes(1);
    expect(preloadLog).toHaveBeenCalledWith(
      "Local model preload failed: the router did not load qwen within 50 ms",
    );
  }, 10_000);

  it.each(["access", "gateway"] as const)(
    "stops waiting for the router when the %s signal stops",
    async (stop) => {
      const server = await router(() => {});
      const lease = fakeLease();
      const access = new AbortController();
      const closing = new AbortController();
      const preload = preloadShownChatModel({
        getConfig: () => routerConfig(server.port, { readyTimeoutMs: 60_000 }),
        agentId: "main",
        operator: operatorUntil(access.signal),
        signal: closing.signal,
      });
      await vi.waitFor(() => expect(server.requests).toHaveLength(1));

      (stop === "access" ? access : closing).abort(new Error(`${stop} stopped`));
      await preload;

      expect(lease.release).toHaveBeenCalledTimes(1);
      expect(preloadLog).toHaveBeenCalledWith(`Local model preload failed: ${stop} stopped`);
    },
    10_000,
  );

  describe("when the managed proxy takes loopback over during the preload", () => {
    const registrations: ReturnType<typeof registerActiveManagedProxyUrl>[] = [];
    afterEach(() => {
      for (const registration of registrations.splice(0)) {
        stopActiveManagedProxyRegistration(registration);
      }
    });

    function proxyLoopback(loopbackMode: "proxy" | "block") {
      registrations.push(
        registerActiveManagedProxyUrl(new URL("http://127.0.0.1:3128"), { loopbackMode }),
      );
    }

    it.each(["proxy", "block"] as const)(
      "sends the router nothing once loopbackMode becomes %s while the server starts",
      async (loopbackMode) => {
        const server = await router((res) => res.end('{"success":true}'));
        const lease = { release: vi.fn() };
        acquire.mockImplementation(async () => {
          proxyLoopback(loopbackMode);
          return lease;
        });

        await preloadShownChatModel({
          getConfig: () => routerConfig(server.port),
          agentId: "main",
        });

        expect(server.requests).toEqual([]);
        expect(lease.release).toHaveBeenCalledTimes(1);
      },
    );

    it("stops the server it started once loopbackMode becomes proxy while it waits for it", async () => {
      let checks = 0;
      const server = await router((res, url) => {
        if (url === "/health" && ++checks === 1) {
          proxyLoopback("proxy");
          res.statusCode = 503;
        }
        res.end();
      });
      const cfg = routerConfig(server.port, { ...STAND_IN_ROUTER, readyTimeoutMs: 2_000 });

      await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

      expect(server.requests).toEqual(["GET /health "]);
      expect(
        getManagedProviderLocalServiceDiagnosticsForTest().filter(
          (entry) => entry.pid !== undefined && !entry.exit,
        ),
      ).toEqual([]);
    });
  });
});

describe("preloadShownChatModel with a stand-in server", () => {
  const fixture = createProviderLocalServiceTestFixture();
  const tempDirs = createTempDirTracker();
  afterEach(async () => {
    await fixture.cleanup();
    tempDirs.cleanup();
  });

  it("starts the server, sends it nothing, and lets it unload after the idle time", async () => {
    const port = await fixture.claimPort();
    const startsPath = path.join(tempDirs.make("openclaw-chat-preload-"), "starts.txt");
    const cfg = config();
    cfg.models!.providers!.local = localProvider(port, {
      args: [
        "-e",
        `require("node:fs").appendFileSync(${JSON.stringify(startsPath)},"start\\n");` +
          `require("node:http").createServer((req,res)=>{res.end("ok");}).listen(${port},"127.0.0.1");`,
      ],
      readyTimeoutMs: 5_000,
      idleStopMs: 1,
    });

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

    expect(fs.readFileSync(startsPath, "utf8")).toBe("start\n");
    await expect
      .poll(async () => (await fetch(`http://127.0.0.1:${port}/health`).catch(() => null))?.ok)
      .toBeUndefined();
  });
});
