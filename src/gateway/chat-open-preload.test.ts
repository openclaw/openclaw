import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createAdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { clearAgentHarnesses, registerAgentHarness } from "../agents/harness/registry.js";
import type { ProviderLocalServiceLease } from "../agents/provider-local-service-target.js";
import {
  createConfiguredProviderLocalServiceAcquirer,
  getManagedProviderLocalServiceDiagnosticsForTest,
  stopManagedProviderLocalServices,
} from "../agents/provider-local-service.js";
import { createProviderLocalServiceTestFixture } from "../agents/provider-local-service.test-support.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { ChannelModelByChannelConfig } from "../config/types.channels.js";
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
// Replies go to Telegram, as a Telegram message to the agent's main chat leaves it.
const TELEGRAM_DELIVERY = {
  delivery: { kind: "external", context: { channel: "telegram" }, origin: {} },
} as unknown as Partial<SessionEntry>;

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
afterEach(() => {
  clearAgentHarnesses();
});

describe("preloadShownChatModel", () => {
  it.each([
    { name: "as sessions.create records it", entry: { chatType: "direct" as const } },
    { name: "recorded before chats were stamped", entry: {} },
  ])("starts a shown chat's default model server ($name)", async ({ entry }) => {
    const lease = fakeLease();
    rows.set(CHAT, row(entry));

    await preloadShownChatModel({ getConfig: config, agentId: "main", sessionKey: CHAT });

    expect(acquire).toHaveBeenCalledWith({
      providerId: "local",
      baseUrl: "http://127.0.0.1:18001/v1",
      forChatPreload: true,
    });
    expect(lease.release).toHaveBeenCalledTimes(1);
  });

  it("starts the agent's default model server for a New chat page", async () => {
    fakeLease();

    await preloadShownChatModel({ getConfig: config, agentId: "main" });

    expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ providerId: "local" }));
  });

  it("starts the server of the model a New chat page picked", async () => {
    fakeLease();

    await preloadShownChatModel({ getConfig: config, agentId: "main", model: "picked/big" });

    expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ providerId: "picked" }));
  });

  it.each([
    { name: "a cloud model", model: "remote/hosted", allowed: undefined },
    { name: "a model the agent does not allow", model: "picked/big", allowed: "local/qwen" },
  ])("starts nothing for a New chat page that picked $name", async ({ model, allowed }) => {
    fakeLease();
    const cfg = config();
    if (allowed) {
      cfg.agents!.defaults!.models = { [allowed]: {} };
    }

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main", model });

    expect(acquire).not.toHaveBeenCalled();
    expect(preloadLog).toHaveBeenCalledWith(
      "Local model preload skipped: the model has no managed local server",
    );
  });

  it("starts the server when the model's row repeats the provider's endpoint", async () => {
    // As llama.cpp setup can write it; another model's own endpoint does not count.
    fakeLease();
    const cfg = config();
    local(cfg).models = [
      { ...modelRow("qwen"), baseUrl: local(cfg).baseUrl },
      { ...modelRow("other"), baseUrl: "http://127.0.0.1:18003/v1" },
    ];

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

    expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ providerId: "local" }));
  });

  it("starts the server of a model you picked for the chat", async () => {
    fakeLease();
    rows.set("agent:main:main", row(pick("picked", "big", "user")));

    await preloadShownChatModel({
      getConfig: config,
      agentId: "main",
      sessionKey: "agent:main:main",
    });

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

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

    expect(acquire).toHaveBeenCalledTimes(1);
  });

  it.each<{
    name: string;
    edit?: (cfg: OpenClawConfig) => void;
    entry?: Partial<SessionEntry>;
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
      name: "a route for the app's channel can choose the chat's model",
      edit: (cfg) => void (cfg.channels = { modelByChannel: { webchat: { "*": "picked/big" } } }),
    },
    {
      name: "a route for the channel the chat delivers to can choose its model",
      edit: (cfg) => void (cfg.channels = { modelByChannel: { Telegram: { "*": "picked/big" } } }),
      entry: TELEGRAM_DELIVERY,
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
      name: "the server has no healthUrl and its address is on another computer",
      edit: (cfg) => {
        delete local(cfg).localService!.healthUrl;
        local(cfg).baseUrl = "http://192.168.1.50:8080/v1";
      },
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
  ])("starts nothing when $name", async ({ edit, entry, acpOwned }) => {
    fakeLease();
    const cfg = config();
    edit?.(cfg);
    rows.set(CHAT, row(entry));
    if (acpOwned) {
      acpMeta.mockImplementation(async ({ sessionKey }) =>
        sessionKey === CHAT ? { backend: "codex" } : undefined,
      );
    }

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main", sessionKey: CHAT });

    expect(acquire).not.toHaveBeenCalled();
  });

  it("starts nothing for a New chat page whose first message a route for the app can steer", async () => {
    fakeLease();
    const cfg = config();
    cfg.channels = { modelByChannel: { webchat: { "*": "picked/big" } } };

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

    expect(acquire).not.toHaveBeenCalled();
    expect(preloadLog).toHaveBeenCalledWith(
      "Local model preload skipped: a channel model route can choose the chat's model",
    );
  });

  it.each<{
    name: string;
    routes: ChannelModelByChannelConfig | undefined;
    entry: Partial<SessionEntry>;
    provider: string;
  }>([
    {
      name: "only another channel has model routes",
      routes: { telegram: { "*": "picked/big" } },
      entry: {},
      provider: "local",
    },
    {
      name: "a route for its channel names no model",
      routes: { webchat: { "*": " " } },
      entry: {},
      provider: "local",
    },
    {
      name: "its replies go to a channel",
      routes: undefined,
      entry: TELEGRAM_DELIVERY,
      provider: "local",
    },
    {
      name: "you picked its model, also with a route for its channel",
      routes: { telegram: { "*": "local/qwen" } },
      entry: { ...TELEGRAM_DELIVERY, ...pick("picked", "big", "user") },
      provider: "picked",
    },
  ])("starts the server of a chat when $name", async ({ routes, entry, provider }) => {
    fakeLease();
    const cfg = config();
    if (routes) {
      cfg.channels = { modelByChannel: routes };
    }
    rows.set(CHAT, row(entry));

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main", sessionKey: CHAT });

    expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ providerId: provider }));
  });

  it("starts the server of the model a New chat page picked while the app's channel has a route", async () => {
    fakeLease();
    const cfg = config();
    cfg.channels = { modelByChannel: { webchat: { "*": "local/qwen" } } };

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main", model: "picked/big" });

    expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ providerId: "picked" }));
  });

  it.each([
    { name: "with the parent's pick", routes: undefined },
    { name: "over a route for the app's channel", routes: { webchat: { "*": "local/qwen" } } },
  ])("starts the server of the model a chat inherits from its parent $name", async ({ routes }) => {
    fakeLease();
    const cfg = config();
    if (routes) {
      cfg.channels = { modelByChannel: routes };
    }
    rows.set(CHAT, row({ parentSessionKey: PARENT }));
    rows.set(PARENT, row(pick("picked", "big", "user")));

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main", sessionKey: CHAT });

    expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ providerId: "picked" }));
  });

  it.each([
    { name: "cron job", key: "agent:main:cron:nightly", entry: {} },
    { name: "terminal chat", key: "agent:main:tui-1", entry: { chatType: "direct" as const } },
    {
      name: "chat's heartbeat run",
      key: `${CHAT}:heartbeat`,
      entry: { chatType: "direct" as const, heartbeatIsolatedBaseSessionKey: CHAT },
    },
    {
      name: "channel group",
      key: "agent:main:telegram:group:-100123",
      entry: { chatType: "group" as const, groupId: "-100123" },
    },
  ])("starts the server of a shown $name", async ({ key, entry }) => {
    fakeLease();
    rows.set(key, row(entry));

    await preloadShownChatModel({ getConfig: config, agentId: "main", sessionKey: key });

    expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ providerId: "local" }));
  });

  it("starts the server with the health check Send uses when the provider names none", async () => {
    fakeLease();
    const cfg = config();
    delete local(cfg).localService!.healthUrl;

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

    expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ providerId: "local" }));
  });

  it("starts nothing when the Gateway starts to close while it reads the chat", async () => {
    fakeLease();
    rows.set(CHAT, row());
    const read = createDeferredCore();
    sessionRead.gate = read.promise;
    const closing = new AbortController();
    const preload = preloadShownChatModel({
      getConfig: config,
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

  it("reports the caller's access ending while it reads the chat as the caller's, not the Gateway's", async () => {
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
      operator: createAdmittedRunOperatorAuthority({
        canonicalIdentity: null,
        profileId: "leaving-operator",
        scopes: ["operator.write"],
        grant: decideTurnGrant(["operator.write"]),
        signal: access.signal,
      }),
      signal: closing.signal,
    });

    access.abort();
    read.resolve();
    await preload;

    expect(acquire).not.toHaveBeenCalled();
    expect(preloadLog).toHaveBeenCalledWith(
      "Local model preload skipped: the caller's access ended",
    );
    expect(preloadLog).not.toHaveBeenCalledWith(
      "Local model preload skipped: the Gateway is closing",
    );
  });

  it("hands the Gateway's closing signal to the server start", async () => {
    fakeLease();
    const closing = new AbortController();

    await preloadShownChatModel({ getConfig: config, agentId: "main", signal: closing.signal });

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

      await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

      expect(readPower).toHaveBeenCalledTimes(1);
      expect(acquire).toHaveBeenCalledTimes(starts);
    },
  );

  it("reads no power source when both values are the same", async () => {
    fakeLease();

    await preloadShownChatModel({ getConfig: config, agentId: "main" });

    expect(readPower).not.toHaveBeenCalled();
    expect(acquire).toHaveBeenCalledTimes(1);
  });

  it("preloads the newest chat shown during a preload once that preload ends", async () => {
    const started = createDeferredCore<ProviderLocalServiceLease>();
    acquire.mockReturnValueOnce(started.promise);
    const first = preloadShownChatModel({ getConfig: config, agentId: "main" });
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1));
    rows.set(CHAT, row(pick("picked", "big", "user")));

    // Shown while the first one starts: only the newest waits for it.
    const replaced = preloadShownChatModel({
      getConfig: config,
      agentId: "main",
      model: "local/qwen",
    });
    const newest = preloadShownChatModel({ getConfig: config, agentId: "main", sessionKey: CHAT });
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(preloadLog).toHaveBeenCalledWith(
      "Local model preload queued: another preload is running",
    );

    fakeLease();
    started.resolve({ release: vi.fn() });
    await Promise.all([first, replaced, newest]);
    expect(acquire.mock.calls.map(([target]) => target.providerId)).toEqual(["local", "picked"]);

    // The queue is empty again: the next chat shown starts at once.
    await preloadShownChatModel({ getConfig: config, agentId: "main" });
    expect(acquire).toHaveBeenCalledTimes(3);
  });

  it("preloads a chat queued behind a preload that fails", async () => {
    acquire.mockRejectedValueOnce(new Error("did not become ready in time"));
    const first = preloadShownChatModel({ getConfig: config, agentId: "main" });
    fakeLease();
    const queued = preloadShownChatModel({
      getConfig: config,
      agentId: "main",
      model: "picked/big",
    });

    await Promise.all([first, queued]);

    expect(acquire.mock.calls.map(([target]) => target.providerId)).toEqual(["local", "picked"]);
    expect(preloadLog).toHaveBeenCalledWith(
      expect.stringMatching(/^Local model preload failed: .*did not become ready in time/),
    );
  });

  it("settles a failed start and admits the next one", async () => {
    acquire.mockRejectedValueOnce(new Error("did not become ready in time"));

    await expect(
      preloadShownChatModel({ getConfig: config, agentId: "main" }),
    ).resolves.toBeUndefined();
    fakeLease();
    await preloadShownChatModel({ getConfig: config, agentId: "main" });

    expect(acquire).toHaveBeenCalledTimes(2);
  });

  it.each<{ name: string; chat: { model?: string; sessionKey?: string }; model: string }>([
    { name: "the agent's default for a New chat page", chat: {}, model: "local/qwen" },
    {
      name: "the model a New chat page picked",
      chat: { model: "picked/big" },
      model: "picked/big",
    },
    { name: "a model you picked for the chat", chat: { sessionKey: CHAT }, model: "picked/big" },
  ])("starts $name only when the caller's operator role can use it", async ({ chat, model }) => {
    fakeLease();
    rows.set(CHAT, row(pick("picked", "big", "user")));

    const refused = operatorAllowing("remote/hosted").authority;
    await preloadShownChatModel({ getConfig: config, agentId: "main", ...chat, operator: refused });

    expect(acquire).not.toHaveBeenCalled();
    expect(preloadLog).toHaveBeenCalledWith(
      "Local model preload skipped: the caller's operator role cannot use the model",
    );

    const allowed = operatorAllowing(model).authority;
    await preloadShownChatModel({ getConfig: config, agentId: "main", ...chat, operator: allowed });

    expect(acquire).toHaveBeenCalledTimes(1);
    expect(acquire).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: model.split("/")[0] }),
    );
  });

  it("holds each caller's operator role until its preload ends or a newer chat replaces it", async () => {
    const started = createDeferredCore<ProviderLocalServiceLease>();
    acquire.mockReturnValueOnce(started.promise);
    const roles = [
      operatorAllowing("local/qwen"),
      operatorAllowing("local/qwen"),
      operatorAllowing("picked/big"),
    ];
    const holds = () => roles.map((role) => role.holds.count);
    const first = preloadShownChatModel({
      getConfig: config,
      agentId: "main",
      operator: roles[0]!.authority,
    });
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1));
    const replaced = preloadShownChatModel({
      getConfig: config,
      agentId: "main",
      model: "local/qwen",
      operator: roles[1]!.authority,
    });
    expect(holds()).toEqual([1, 1, 0]);

    const newest = preloadShownChatModel({
      getConfig: config,
      agentId: "main",
      model: "picked/big",
      operator: roles[2]!.authority,
    });
    expect(holds()).toEqual([1, 0, 1]);

    fakeLease();
    started.resolve({ release: vi.fn() });
    await Promise.all([first, replaced, newest]);
    expect(holds()).toEqual([0, 0, 0]);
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

    // The chat leaves the screen before the first preload ends.
    onScreen = false;
    fakeLease();
    started.resolve({ release: vi.fn() });
    await Promise.all([first, queued]);

    expect(acquire.mock.calls.map(([target]) => target.providerId)).toEqual(["local"]);
    expect(role.holds.count).toBe(0);
    expect(preloadLog).toHaveBeenCalledWith(
      "Local model preload skipped: the chat is no longer on screen",
    );
  });

  it("starts nothing for a caller whose operator role ended before the preload could hold it", async () => {
    fakeLease();
    const operator = createAdmittedRunOperatorAuthority({
      canonicalIdentity: null,
      profileId: "ended-operator",
      scopes: ["operator.write"],
      grant: decideTurnGrant(["operator.write"]),
      retain: () => {
        throw new Error("This operator role is no longer active");
      },
    });

    await preloadShownChatModel({ getConfig: config, agentId: "main", operator });

    expect(acquire).not.toHaveBeenCalled();
    expect(preloadLog).toHaveBeenCalledWith(
      "Local model preload skipped: This operator role is no longer active",
    );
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

    // You turn the setting off while the first preload runs.
    current = config();
    current.models!.localModels = { preloadOnChatOpen: { pluggedIn: false, onBattery: false } };
    fakeLease();
    started.resolve({ release: vi.fn() });
    await Promise.all([first, queued]);

    expect(acquire).toHaveBeenCalledTimes(1);
    expect(preloadLog).toHaveBeenCalledWith(
      "Local model preload skipped: preloadOnChatOpen is off",
    );
  });

  it("starts the server of a New chat page's pick only when the page picked OpenClaw to run it", async () => {
    registerAgentHarness({
      id: "fixture-harness",
      label: "Fixture harness",
      supports: () => ({ supported: true }),
      runAttempt: async () => {
        throw new Error("a preload runs no turn");
      },
    });
    fakeLease();

    await preloadShownChatModel({
      getConfig: config,
      agentId: "main",
      model: "picked/big",
      agentRuntime: "fixture-harness",
    });

    expect(acquire).not.toHaveBeenCalled();
    expect(preloadLog).toHaveBeenCalledWith(
      "Local model preload skipped: the chat's turns run in the fixture-harness harness",
    );

    await preloadShownChatModel({
      getConfig: config,
      agentId: "main",
      model: "picked/big",
      agentRuntime: "openclaw",
    });

    expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ providerId: "picked" }));
  });

  it.each([
    {
      name: "the provider's requests",
      edit: (cfg: OpenClawConfig) => void (local(cfg).request = { allowPrivateNetwork: false }),
    },
    {
      name: "another entry for the provider's requests",
      edit: (cfg: OpenClawConfig) =>
        void (cfg.models!.providers!["local "] = {
          baseUrl: local(cfg).baseUrl,
          models: local(cfg).models,
          request: { allowPrivateNetwork: false },
        }),
    },
  ])("starts nothing when $name may not reach this computer", async ({ edit }) => {
    fakeLease();
    const cfg = config();
    edit(cfg);

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

    expect(acquire).not.toHaveBeenCalled();
    expect(preloadLog).toHaveBeenCalledWith(
      "Local model preload skipped: the provider's requests may not reach this computer",
    );
  });

  describe("with a cloud model", () => {
    // Real cloud providers: an https:// endpoint and no managed local server.
    const CLOUD = [
      { name: "Anthropic", model: "anthropic/claude-opus-5-5" },
      { name: "an OpenAI-compatible service", model: "hosted/big-model" },
    ];
    // Every chat a trigger can hand the preload: a New chat page shown, a chat shown or focused,
    // and a chat whose model you just selected.
    const CHATS = [
      { trigger: "a New chat page on the agent's default", chat: {} },
      { trigger: "a New chat page that picked it", chat: { pick: true } },
      { trigger: "a chat shown or focused on the agent's default", chat: { sessionKey: CHAT } },
      {
        trigger: "a chat shown, focused or just set to it",
        chat: { sessionKey: CHAT, pick: true },
      },
    ];

    function cloudConfig(primary: string): OpenClawConfig {
      const cfg = config();
      cfg.agents!.defaults!.model = { primary };
      cfg.models!.providers!.anthropic = {
        baseUrl: "https://api.anthropic.com",
        api: "anthropic-messages",
        models: [modelRow("claude-opus-5-5")],
      };
      cfg.models!.providers!.hosted = {
        baseUrl: "https://inference.example.com/v1",
        api: "openai-completions",
        models: [modelRow("big-model")],
      };
      return cfg;
    }

    const CASES = CLOUD.flatMap(({ name, model }) =>
      CHATS.map(({ trigger, chat }) => ({ name, model, trigger, chat })),
    );

    it.each(CASES)(
      "sends $name no request and starts no server or timer for $trigger",
      async ({ model, chat }) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "setInterval"] });
        onTestFinished(() => void vi.useRealTimers());
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        onTestFinished(() => fetchSpy.mockRestore());
        fakeLease();
        const [provider, modelId] = model.split("/") as [string, string];
        // A picked chat keeps the local model as the agent's default, so only the pick is cloud.
        const cfg = cloudConfig(chat.pick ? "local/qwen" : model);
        rows.set(CHAT, row(chat.pick ? pick(provider, modelId, "user") : {}));

        await preloadShownChatModel({
          getConfig: () => cfg,
          agentId: "main",
          ...(chat.sessionKey ? { sessionKey: chat.sessionKey } : {}),
          ...(chat.pick && !chat.sessionKey ? { model } : {}),
        });

        expect(preloadLog).toHaveBeenCalledWith(
          "Local model preload skipped: the model has no managed local server",
        );
        expect(acquire).not.toHaveBeenCalled();
        expect(guardedFetch).not.toHaveBeenCalled();
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
        expect(getManagedProviderLocalServiceDiagnosticsForTest()).toEqual([]);
      },
    );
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

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });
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

  it("loads the model into a server another caller holds", async () => {
    expect(await preloadWhileAnotherCallerHolds(200)).toEqual([
      'POST /models/load {"model":"qwen"}',
    ]);
  });

  it("loads nothing into a server that fails its health check while another caller holds it", async () => {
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

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });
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
      const preload = preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });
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

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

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
    "asks the router to load the chat's model and holds the lease until it is loaded ($name)",
    async ({ args }) => {
      const loaded = createDeferredCore();
      const server = await router((res, url) => {
        // The router answers the load at once, and /props once the model is loaded.
        if (url?.startsWith("/props")) {
          void loaded.promise.then(() => res.end("{}"));
        } else {
          res.end('{"success":true}');
        }
      });
      const lease = fakeLease();
      const cfg = routerConfig(server.port, { args });

      const preload = preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

      await vi.waitFor(() =>
        expect(server.requests).toEqual([
          'POST /models/load {"model":"qwen"}',
          "GET /props?model=qwen ",
        ]),
      );
      expect(lease.release).not.toHaveBeenCalled();
      expect(preloadLog).not.toHaveBeenCalledWith(expect.stringContaining("preload finished"));
      loaded.resolve();
      await preload;
      expect(lease.release).toHaveBeenCalledTimes(1);
      expect(preloadLog).toHaveBeenCalledWith("Local model preload finished: local/qwen");
    },
  );

  // llama.cpp's router (b12774, the release llama.cpp setup installs, and the b10809 CUDA build)
  // answers a load of a model its preset does not list with 404 and its generic not-found body,
  // and a load of a model it already runs, loads or is loading with 400.
  const NOT_LISTED = '{"error":{"message":"File Not Found","type":"not_found_error","code":404}}';
  const ALREADY_RUNNING =
    '{"error":{"code":400,"message":"model is already running","type":"invalid_request_error"}}';

  it.each<{
    name: string;
    load: number;
    body?: string;
    props?: number;
    lines: string[];
    requests: string[];
  }>([
    {
      name: "waits for a model the router already runs",
      load: 400,
      body: ALREADY_RUNNING,
      lines: ["finished: local/qwen"],
      requests: ['POST /models/load {"model":"qwen"}', "GET /props?model=qwen "],
    },
    {
      name: "skips a model the router does not list yet, once, without waiting",
      load: 404,
      body: NOT_LISTED,
      lines: ["skipped: the router does not list qwen yet; it loads with its first message"],
      requests: ['POST /models/load {"model":"qwen"}'],
    },
    {
      name: "follows no redirect from the load",
      load: 307,
      lines: ["failed: Too many redirects (limit: 0)"],
      requests: ['POST /models/load {"model":"qwen"}'],
    },
    {
      name: "follows no redirect while it waits for the model",
      load: 200,
      props: 307,
      lines: ["failed: Too many redirects (limit: 0)"],
      requests: ['POST /models/load {"model":"qwen"}', "GET /props?model=qwen "],
    },
    {
      name: "counts a refused load as failed",
      load: 500,
      lines: ["failed: the router answered HTTP 500 to load qwen"],
      requests: ['POST /models/load {"model":"qwen"}'],
    },
    {
      name: "counts a load that fails as failed",
      load: 200,
      props: 500,
      lines: ["failed: the router answered HTTP 500 while qwen loaded"],
      requests: ['POST /models/load {"model":"qwen"}', "GET /props?model=qwen "],
    },
  ])("$name", async ({ load, body, props = 200, lines, requests }) => {
    const server = await router((res, url) => {
      const waiting = url?.startsWith("/props");
      res.statusCode = waiting ? props : load;
      if (res.statusCode === 307) {
        res.setHeader("location", "/elsewhere");
      }
      res.end(waiting ? "{}" : (body ?? "{}"));
    });
    const lease = fakeLease();
    const cfg = routerConfig(server.port);

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

    expect(server.requests).toEqual(requests);
    expect(lease.release).toHaveBeenCalledTimes(1);
    expect(preloadLog.mock.calls.flat().filter((line) => !line.includes(" queued:"))).toEqual(
      lines.map((line) => `Local model preload ${line}`),
    );
  });

  it("asks the router at its root when the base URL ends in a slash", async () => {
    const server = await router((res) => res.end('{"success":true}'));
    fakeLease();
    const cfg = routerConfig(server.port);
    local(cfg).baseUrl = `http://127.0.0.1:${server.port}/v1/`;

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

    expect(server.requests).toEqual([
      'POST /models/load {"model":"qwen"}',
      "GET /props?model=qwen ",
    ]);
  });

  it("asks nothing of a server that loads its model at start", async () => {
    const server = await router((res) => res.end());
    const lease = fakeLease();
    const cfg = routerConfig(server.port, { args: ["-m", "/models/qwen.gguf"] });

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

    expect(server.requests).toEqual([]);
    expect(lease.release).toHaveBeenCalledTimes(1);
    expect(preloadLog).toHaveBeenCalledWith("Local model preload finished: local/qwen");
  });

  it("asks nothing of a router on another computer", async () => {
    guardedFetch.mockResolvedValue({ response: new Response(null), release: async () => {} });
    fakeLease();
    const cfg = routerConfig(8080);
    // The health check stays on this computer, so the server itself may start.
    local(cfg).baseUrl = "http://192.168.1.50:8080/v1";

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

    expect(acquire).toHaveBeenCalledTimes(1);
    expect(guardedFetch).not.toHaveBeenCalled();
  });

  it("releases the lease when the router cannot be reached", async () => {
    const lease = fakeLease();
    const cfg = routerConfig(await fixture.claimPort());

    await expect(
      preloadShownChatModel({ getConfig: () => cfg, agentId: "main" }),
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
      const cfg = routerConfig(server.port, { readyTimeoutMs: 50 });

      await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

      expect(server.requests).toHaveLength(1);
      expect(lease.release).toHaveBeenCalledTimes(1);
      expect(preloadLog).toHaveBeenCalledWith(
        "Local model preload failed: the router did not load qwen within 50 ms",
      );
    },
    ROUTER_SILENCE_TEST_TIMEOUT_MS,
  );

  it("gives the load and the wait for the model one readyTimeoutMs, from the load request on", async () => {
    const lease = fakeLease();
    // The router answers the load after 800 ms and never reports the model loaded. Each request
    // ends as the guard ends it: at its time limit, or when its signal aborts.
    guardedFetch.mockImplementation(
      ({ url, signal, timeoutMs }: { url: string; signal?: AbortSignal; timeoutMs?: number }) =>
        new Promise((resolve, reject) => {
          if (url.endsWith("/models/load")) {
            setTimeout(
              () => resolve({ response: new Response("{}"), release: async () => {} }),
              800,
            );
          }
          if (timeoutMs !== undefined) {
            setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
          }
          signal?.addEventListener(
            "abort",
            () => reject(signal.reason instanceof Error ? signal.reason : new Error("aborted")),
            { once: true },
          );
        }),
    );
    const cfg = routerConfig(8080, { readyTimeoutMs: 1_000 });
    vi.useFakeTimers();
    try {
      const preload = preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });
      await vi.advanceTimersByTimeAsync(800);
      expect(guardedFetch.mock.calls.map(([params]) => new URL(params.url).pathname)).toEqual([
        "/models/load",
        "/props",
      ]);
      await vi.advanceTimersByTimeAsync(199);
      expect(lease.release).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await preload;
      expect(lease.release).toHaveBeenCalledTimes(1);
      expect(preloadLog).toHaveBeenCalledWith(
        "Local model preload failed: the router did not load qwen within 1000 ms",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves no timer running once the router reports the model loaded", async () => {
    const lease = fakeLease();
    guardedFetch.mockResolvedValue({ response: new Response("{}"), release: async () => {} });
    const cfg = routerConfig(8080, { readyTimeoutMs: 1_000 });
    vi.useFakeTimers();
    try {
      await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

      expect(lease.release).toHaveBeenCalledTimes(1);
      expect(preloadLog).toHaveBeenCalledWith("Local model preload finished: local/qwen");
      // A deadline left running would keep the Gateway's process alive for the rest of readyTimeoutMs.
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it(
    "stops waiting for the router when the Gateway starts to close",
    async () => {
      const server = await router(() => {});
      const lease = fakeLease();
      const closing = new AbortController();
      const cfg = routerConfig(server.port, { readyTimeoutMs: 60_000 });
      const preload = preloadShownChatModel({
        getConfig: () => cfg,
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

  it.each([
    { name: "the caller's access ends", withGateway: true, stop: "access" },
    { name: "the Gateway starts to close", withGateway: true, stop: "gateway" },
    {
      name: "the caller's access ends, with no Gateway signal",
      withGateway: false,
      stop: "access",
    },
  ] as const)(
    "stops waiting for the model when $name while the caller waits",
    async ({ withGateway, stop }) => {
      const lease = fakeLease();
      guardedFetch.mockImplementation(({ url, signal }: { url: string; signal?: AbortSignal }) =>
        url.endsWith("/models/load")
          ? Promise.resolve({ response: new Response("{}"), release: async () => {} })
          : new Promise((_resolve, reject) => {
              signal?.addEventListener(
                "abort",
                () => reject(signal.reason instanceof Error ? signal.reason : new Error("aborted")),
                { once: true },
              );
            }),
      );
      const access = new AbortController();
      const closing = new AbortController();
      const operator = createAdmittedRunOperatorAuthority({
        canonicalIdentity: null,
        profileId: "waiting-operator",
        scopes: ["operator.write"],
        grant: decideTurnGrant(["operator.write"]),
        signal: access.signal,
      });
      const cfg = routerConfig(8080, { readyTimeoutMs: 2_000 });
      const preload = preloadShownChatModel({
        getConfig: () => cfg,
        agentId: "main",
        operator,
        ...(withGateway ? { signal: closing.signal } : {}),
      });
      await vi.waitFor(() => expect(guardedFetch).toHaveBeenCalledTimes(2));

      (stop === "access" ? access : closing).abort(new Error(`${stop} stopped`));
      await preload;

      expect(lease.release).toHaveBeenCalledTimes(1);
      expect(preloadLog).toHaveBeenCalledWith(`Local model preload failed: ${stop} stopped`);
    },
    ROUTER_SILENCE_TEST_TIMEOUT_MS,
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

    const liveChildren = () =>
      getManagedProviderLocalServiceDiagnosticsForTest().filter(
        (entry) => entry.pid !== undefined && !entry.exit,
      );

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

    it("asks no readiness once loopbackMode becomes proxy after the load request", async () => {
      const server = await router((res, url) => {
        if (url === "/models/load") {
          proxyLoopback("proxy");
        }
        res.end('{"success":true}');
      });
      const lease = fakeLease();

      await preloadShownChatModel({ getConfig: () => routerConfig(server.port), agentId: "main" });

      expect(server.requests).toEqual(['POST /models/load {"model":"qwen"}']);
      expect(lease.release).toHaveBeenCalledTimes(1);
    });

    it("checks nothing and starts no server once loopbackMode becomes proxy before its check", async () => {
      const server = await router((res) => res.end());
      const cfg = routerConfig(server.port, { ...STAND_IN_ROUTER, readyTimeoutMs: 1_000 });
      acquireSignal.mockImplementationOnce(() => proxyLoopback("proxy"));

      await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

      expect(server.requests).toEqual([]);
      expect(liveChildren()).toEqual([]);
    });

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
      expect(liveChildren()).toEqual([]);
    });

    it("leaves another caller's server running once loopbackMode becomes proxy before its check", async () => {
      const health = [503, 200];
      const server = await router((res, url) => {
        res.statusCode = url === "/health" ? (health.shift() ?? 200) : 200;
        res.end();
      });
      const cfg = routerConfig(server.port, STAND_IN_ROUTER);
      const other = await holdForAnotherCaller(cfg);
      const sent = server.requests.length;
      acquireSignal.mockImplementationOnce(() => proxyLoopback("proxy"));

      await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

      expect(server.requests).toHaveLength(sent);
      expect(liveChildren()).toHaveLength(1);
      other.release();
    });

    it("lets a request that joined its server start finish once loopbackMode becomes proxy", async () => {
      const server = await router((res) => res.end());
      const cfg = routerConfig(server.port, STAND_IN_ROUTER);
      const actual = await vi.importActual<typeof import("../infra/net/fetch-guard.js")>(
        "../infra/net/fetch-guard.js",
      );
      const checking = createDeferredCore();
      const resume = createDeferredCore();
      guardedFetch.mockImplementationOnce(
        async (params: Parameters<typeof actual.fetchConfiguredLocalOriginWithSsrFGuard>[0]) => {
          checking.resolve();
          await resume.promise;
          return await actual.fetchConfiguredLocalOriginWithSsrFGuard(params);
        },
      );
      const preload = preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });
      await checking.promise;
      const request = createConfiguredProviderLocalServiceAcquirer(() => cfg)({
        providerId: "local",
        baseUrl: local(cfg).baseUrl,
      });
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });

      proxyLoopback("proxy");
      resume.resolve();
      const lease = await request;
      await preload;

      expect(lease).toBeDefined();
      expect(server.requests).toEqual(["GET /health "]);
      lease?.release();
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

  /** A server that answers every path, or only `onlyPath`, once it listens. */
  function standIn(
    port: number,
    startsPath: string,
    serve: boolean,
    onlyPath?: string,
  ): OpenClawConfig {
    const answer = onlyPath
      ? `res.statusCode=req.url===${JSON.stringify(onlyPath)}?200:404;res.end();`
      : `res.end("ok");`;
    const listen = serve
      ? `require("node:http").createServer((req,res)=>{${answer}}).listen(${port},"127.0.0.1");`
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

    await preloadShownChatModel({
      getConfig: () => standIn(port, startsPath, true),
      agentId: "main",
    });

    expect(fs.readFileSync(startsPath, "utf8")).toBe("start\n");
    await expect
      .poll(async () => (await fetch(`http://127.0.0.1:${port}/health`).catch(() => null))?.ok)
      .toBeUndefined();
  });

  it("checks the server's /models when the provider names no health URL, as Send does", async () => {
    const port = await fixture.claimPort();
    const startsPath = path.join(tempDirs.make("openclaw-chat-preload-"), "starts.txt");
    const cfg = standIn(port, startsPath, true, "/v1/models");
    delete local(cfg).localService!.healthUrl;

    await preloadShownChatModel({ getConfig: () => cfg, agentId: "main" });

    expect(fs.readFileSync(startsPath, "utf8")).toBe("start\n");
    expect(preloadLog).toHaveBeenCalledWith("Local model preload finished: local/qwen");
  });

  it("starts nothing new for a chat queued behind another with the same model", async () => {
    const port = await fixture.claimPort();
    const startsPath = path.join(tempDirs.make("openclaw-chat-preload-"), "starts.txt");
    const cfg = standIn(port, startsPath, true);
    local(cfg).localService!.idleStopMs = 60_000;

    await Promise.all([
      preloadShownChatModel({ getConfig: () => cfg, agentId: "main" }),
      preloadShownChatModel({ getConfig: () => cfg, agentId: "main", model: "local/qwen" }),
    ]);

    expect(fs.readFileSync(startsPath, "utf8")).toBe("start\n");
    expect(
      preloadLog.mock.calls.filter(([line]) => line === "Local model preload finished: local/qwen"),
    ).toHaveLength(2);
    await stopManagedProviderLocalServices();
  });

  it("never holds Gateway shutdown while the server starts", async () => {
    const port = await fixture.claimPort();
    const startsPath = path.join(tempDirs.make("openclaw-chat-preload-"), "starts.txt");
    const preload = preloadShownChatModel({
      getConfig: () => standIn(port, startsPath, false),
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
        getConfig: () => standIn(port, startsPath, false),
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
