/* @vitest-environment jsdom */
/* @vitest-environment-options {"url":"http://127.0.0.1:18789/new"} */
import { gatewayCredentialScope, PROTOCOL_VERSION } from "@openclaw/gateway-client/browser";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { createControlUiDevGateway } from "../../config/control-ui-dev-gateway.ts";
import { takeEarlyGatewaySubscription } from "../api/gateway-boot.ts";
import {
  getLatestWebSocket,
  MockWebSocket,
  useNodeFakeTimers,
  wsInstances,
} from "../api/gateway-socket.test-support.ts";
import { readInitialChatDraft } from "../lib/chat/composer-draft-store.ts";
import * as composerDatabase from "../lib/chat/control-ui-database.runtime.ts";
import { peekModelCatalog } from "../lib/model-catalog-store.ts";
import type { startControlUi } from "../main.runtime.ts";
import {
  discardPrewarmedChatSnapshot,
  peekPrewarmedChatSnapshot,
} from "../pages/chat/chat-snapshot-prewarm.ts";
import * as snapshotDatabase from "../pages/chat/session-snapshot-database.ts";
import { CHAT_SNAPSHOT_PROJECTION_VERSION } from "../pages/chat/session-snapshot-projection.ts";
import type { SessionSnapshotRecord } from "../pages/chat/session-snapshot-record.ts";
import { gatewaySuccessFrame } from "../test-helpers/gateway-frames.test-support.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import { prepareApplicationStartup } from "./bootstrap-connection.ts";
import { makeBootRecord } from "./bootstrap.test-support.ts";
import { bootstrapApplication } from "./bootstrap.ts";
import { startEarlyApplicationGateway, type EarlyApplicationGateway } from "./early-gateway.ts";
import * as gatewayCredentials from "./gateway-store.credentials.ts";
import { createApplicationGateway } from "./gateway-store.ts";
import { loadSettings, persistSessionToken, saveSettings } from "./settings.ts";

const mainRuntime = vi.hoisted(() => ({
  imported: vi.fn(),
  startControlUi: vi.fn<typeof startControlUi>(),
}));
// mock-isolation: Observe entrypoint handoff without mounting the full application.
vi.mock("../main.runtime.ts", () => {
  mainRuntime.imported();
  return mainRuntime;
});
// mock-isolation: Exercise the entrypoint independently of jsdom's browser capability probe.
vi.mock("./boot-capabilities.ts", () => ({ unsupportedControlUiBrowser: false }));

let runtime: ReturnType<typeof bootstrapApplication> | undefined;
let early: EarlyApplicationGateway | undefined;

beforeEach(() => {
  useNodeFakeTimers();
  vi.stubGlobal("WebSocket", MockWebSocket);
  vi.stubGlobal("crypto", { randomUUID: () => "new-preconnect-proof" });
  vi.stubGlobal("localStorage", createStorageMock());
  vi.stubGlobal("sessionStorage", createStorageMock());
  wsInstances.length = 0;
  document.documentElement.removeAttribute("data-openclaw-remote-ingress");
  window.history.replaceState({}, "", "/new");
  const gatewayUrl = "ws://127.0.0.1:18789";
  saveSettings({ ...loadSettings(), gatewayUrl });
  persistSessionToken(gatewayUrl, "synthetic-token");
  mainRuntime.startControlUi.mockImplementation(async (_initial, connection) => {
    early = connection;
  });
});

afterEach(() => {
  runtime?.stop();
  early?.transport.client.stop();
  discardPrewarmedChatSnapshot();
  runtime = undefined;
  early = undefined;
  mainRuntime.startControlUi.mockClear();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function prepareRuntime() {
  const initial = prepareApplicationStartup();
  early = startEarlyApplicationGateway(initial);
  expect(early).toBeDefined();
  runtime = bootstrapApplication(initial, early);
  for (const routeId of ["new-session", "about"] as const) {
    vi.spyOn(runtime.router.getRoute(routeId)!, "component").mockResolvedValue({
      renderSolid: () => null,
    });
  }
  return { application: runtime, connection: early! };
}

it("prepares credentials once at adoption before starting New", async () => {
  const originalCreate = gatewayCredentials.createGatewayCredentials;
  let prepareCalls = 0;
  let routerStartsAtPreparation = 0;
  let readRouterStarts = () => 0;
  const create = vi
    .spyOn(gatewayCredentials, "createGatewayCredentials")
    .mockImplementation((ownsWarmBoot) => {
      const credentials = originalCreate(ownsWarmBoot);
      const prepare = credentials.prepare.bind(credentials);
      vi.spyOn(credentials, "prepare").mockImplementation((...args) => {
        prepareCalls += 1;
        routerStartsAtPreparation = readRouterStarts();
        return prepare(...args);
      });
      return credentials;
    });
  const initial = prepareApplicationStartup();
  early = startEarlyApplicationGateway(initial);
  expect(create).not.toHaveBeenCalled();
  const socket = getLatestWebSocket();
  socket.emitOpen();
  socket.emitConnectChallenge({ nonce: "new-preconnect", ts: 1_800_000_000_000 });
  await vi.advanceTimersByTimeAsync(0);
  expect(socket.sent).toEqual([]);

  runtime = bootstrapApplication(initial, early);
  vi.spyOn(runtime.router.getRoute("new-session")!, "component").mockResolvedValue({
    renderSolid: () => null,
  });
  expect(create).toHaveBeenCalledOnce();
  expect(prepareCalls).toBe(0);
  const routerStart = vi.spyOn(runtime.router, "start");
  readRouterStarts = () => routerStart.mock.calls.length;
  await runtime.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(prepareCalls).toBe(1);
  expect(routerStartsAtPreparation).toBe(0);
  expect(runtime.context.gateway.snapshot.client).toBe(early?.transport.client);
  expect(wsInstances).toHaveLength(1);
  expect(routerStart).toHaveBeenCalledOnce();
  expect(runtime.router.getState().matches[0]?.routeId).toBe("new-session");
  const connect = JSON.parse(socket.sent[0] ?? "{}");
  expect(connect).toMatchObject({
    method: "connect",
    params: { auth: { token: "synthetic-token" } },
  });
  socket.emitMessage(
    gatewaySuccessFrame(connect.id, {
      type: "hello-ok",
      protocol: PROTOCOL_VERSION,
      auth: { role: "operator", scopes: [] },
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(runtime.context.gateway.snapshot.phase).toBe("connected");
  expect(socket.sent.map((frame) => JSON.parse(frame).method)).not.toContain(
    "sessions.messages.subscribe",
  );
});

it("closes the New connection when stop wins startup", async () => {
  const { application, connection } = prepareRuntime();
  const stop = vi.spyOn(connection.transport.client, "stop");
  const starting = application.start();
  application.stop();
  await starting;
  expect(stop).toHaveBeenCalledOnce();
  expect(application.context.gateway.snapshot.phase).toBe("stopped");
  expect(getLatestWebSocket().sent).toEqual([]);
});

it("rejects preconnection when the document URL changes before adoption", async () => {
  const { application, connection } = prepareRuntime();
  window.history.replaceState({}, "", "/about");
  const starting = application.start();
  await starting;
  expect(application.context.gateway.snapshot.client).not.toBe(connection.transport.client);
  expect(wsInstances).toHaveLength(2);
  expect(wsInstances[0]?.readyState).toBe(3);
});

it.each([
  ["native", "/new"],
  ["confirmation", "/new"],
  ["document", "/new"],
  ["relay", "/new"],
  ["confirmation", "/dashboard/main/dashboard/proof"],
])("keeps %s startup with its ordinary owner on %s", (boundary, pathname) => {
  window.history.replaceState({}, "", pathname);
  const initial = prepareApplicationStartup();
  if (boundary === "native") {
    initial.startup.nativeClient = { clientName: "openclaw-control-ui", mode: "webchat" };
  } else if (boundary === "confirmation") {
    initial.hasPendingGateway = true;
  } else if (boundary === "document") {
    initial.ownsWarmBoot = false;
  } else {
    document.documentElement.setAttribute("data-openclaw-remote-ingress", "true");
  }
  expect(startEarlyApplicationGateway(initial)).toBeUndefined();
  expect(wsInstances).toHaveLength(0);
});

it("defers early Gateway startup for an Android WebView native hint", () => {
  vi.stubGlobal("navigator", {
    language: "en-US",
    platform: "Linux armv8l",
    userAgent:
      "Mozilla/5.0 (Linux; Android 10; Pixel 8; wv) AppleWebKit/537.36 Version/4.0 Chrome/153.0.0.0 Mobile Safari/537.36",
  });
  window.history.replaceState(
    {},
    "",
    `/new#nativeControlAuth=${encodeURIComponent("ws://127.0.0.1:18789/")}`,
  );
  const initial = prepareApplicationStartup();
  expect(initial.startup.pendingNativeControlAuth?.deferBrowserStart).toBe(true);
  expect(startEarlyApplicationGateway(initial)).toBeUndefined();
  expect(wsInstances).toHaveLength(0);
});

it.each(["/dashboard/main", "/dashboard/main/abcdef12"])(
  "leaves non-literal dashboard route %s with its resolver",
  (pathname) => {
    window.history.replaceState({}, "", pathname);
    expect(startEarlyApplicationGateway(prepareApplicationStartup())).toBeUndefined();
    expect(wsInstances).toHaveLength(0);
  },
);

it.each([0, 2_500, 6_500])(
  "charges %i ms buffered before catalog adoption to the original connect",
  async (delay) => {
    window.history.replaceState({}, "", "/chat/main/warm");
    const initial = prepareApplicationStartup();
    early = startEarlyApplicationGateway(initial);
    if (!early?.credentials) {
      throw new Error("Expected an early chat connection");
    }
    const { transport } = early;
    const scope = { agentId: "main", sessionKey: "agent:main:warm" };
    const socket = getLatestWebSocket();
    socket.emitOpen();
    socket.emitConnectChallenge({
      nonce: "warm-catalog",
      ts: 1_800_000_000_000,
      capabilities: ["model-catalog-snapshot"],
    });
    await transport.client.connectSent;
    const frame = JSON.parse(socket.sent[0]!);
    expect(frame.params.modelCatalog).toEqual(scope);
    socket.emitMessage(
      gatewaySuccessFrame(frame.id, {
        type: "hello-ok",
        protocol: PROTOCOL_VERSION,
        auth: { role: "operator", scopes: [] },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    const stable = { id: "grok-4.7", provider: "xai", name: "Stable" };
    const beta = { id: "grok-5-beta", provider: "xai", name: "Beta", listingValidForMs: 6_000 };
    socket.emitMessage({
      type: "event",
      event: "models.snapshot",
      payload: { target: scope, scope, catalog: { models: [stable, beta] } },
    });
    await vi.advanceTimersByTimeAsync(delay);
    vi.setSystemTime(Date.now() - 30_000);
    const gateway = createApplicationGateway(initial.settings, "", "", { earlyGateway: early });
    onTestFinished(() => gateway.stop());
    gateway.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(gateway.snapshot.client).toBe(transport.client);
    transport.reconcileLayout(
      () => false,
      (run) => run(),
    );
    await vi.advanceTimersByTimeAsync(0);
    const rows = () =>
      peekModelCatalog(transport.client, scope, { allowStale: true })?.models.map(
        (model) => model.id,
      );
    if (delay < 6_000) {
      await vi.advanceTimersByTimeAsync(5_999 - delay);
      expect(rows()).toEqual([stable.id, beta.id]);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(rows()).toEqual([stable.id]);
  },
);

async function openPublicHistory(beforeHello = false, otherGateway = false) {
  const config = Promise.withResolvers<Response>();
  vi.stubGlobal("fetch", async (url: string) =>
    url.endsWith("/control-ui-config.json") ? config.promise : new Response(null, { status: 404 }),
  );
  window.history.replaceState({}, "", "/chat/main/warm");
  const initial = prepareApplicationStartup();
  expect(initial.embedded).toBeNull();
  if (otherGateway) {
    initial.settings.gatewayUrl = "wss://other.example.test";
  }
  early = startEarlyApplicationGateway(initial);
  if (!early?.credentials) {
    throw new Error("Expected an early chat connection");
  }
  const { client } = early.transport;
  const socket = getLatestWebSocket();
  const frames = (method: string) =>
    socket.sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.method === method);
  if (!beforeHello) {
    await connectWarmGateway(["session-reply-parts-v1"]);
    expect(frames("sessions.messages.subscribe")).toHaveLength(1);
  }
  const app = bootstrapApplication(initial, early);
  runtime = app;
  const starting = app.start();
  await vi.advanceTimersByTimeAsync(0);
  onTestFinished(() => starting);
  const configure = async (historyMs: number | null | undefined) => {
    config.resolve(
      historyMs === null
        ? new Response(null, { status: 503 })
        : Response.json({
            basePath: "",
            chatTimeouts: historyMs === undefined ? undefined : { historyMs, idleMs: 33_000 },
          }),
    );
    await vi.advanceTimersByTimeAsync(0);
    if (historyMs) {
      expect(app.context.config.current.chatTimeouts?.historyMs).toBe(historyMs);
    }
  };
  if (beforeHello) {
    await configure(12_000);
    await connectWarmGateway(["session-reply-parts-v1"]);
  }
  expect(app.context.gateway.snapshot.client).toBe(client);
  const pending = takeEarlyGatewaySubscription(client, "agent:main:warm", {}, () => true);
  const settled = vi.fn();
  expect(pending).toBeDefined();
  void pending?.then(settled, settled);
  return { app, socket, frames, configure, settled };
}

describe.each(["direct", "configured dev proxy"])("%s history timeouts", (transport) => {
  beforeEach(() => {
    if (transport === "configured dev proxy") {
      const configured = createControlUiDevGateway(
        "https://gateway.example.test/openclaw",
      )!.gateway;
      vi.stubGlobal("OPENCLAW_UI_DEV_GATEWAY", configured);
      saveSettings({ ...loadSettings(), gatewayUrl: configured.gatewayUrl });
      persistSessionToken(configured.gatewayUrl, "synthetic-token");
    }
  });

  it.each(
    (
      [
        ["shorter", 5_000, 12_000, 12_000],
        ["already overdue", 15_000, 12_000, 12_000],
        ["longer", 5_000, 45_000, 45_000],
        ["before hello", 0, 12_000, 12_000],
        ["missing", 5_000, undefined, 30_000],
        ["failed", 5_000, null, 30_000],
        ["invalid", 5_000, 2_147_483_648, 30_000],
        ["other gateway", 5_000, 12_000, 30_000],
      ] as const
    ).filter(([scenario]) => scenario !== "other gateway" || transport === "direct"),
  )(
    "times public-shell history from dispatch: %s",
    async (scenario, delay, historyMs, expected) => {
      const { app, socket, frames, configure, settled } = await openPublicHistory(
        !delay,
        scenario === "other gateway",
      );
      if (scenario === "other gateway") {
        expect(app.context.gateway.connection.gatewayUrl).toBe("wss://other.example.test");
      }
      if (delay) {
        await vi.advanceTimersByTimeAsync(delay);
        expect(settled).not.toHaveBeenCalled();
        await configure(historyMs);
      }
      if (expected > delay) {
        socket.emitMessage({ type: "event", event: "tick" });
        await vi.advanceTimersByTimeAsync(expected - delay - 1);
        socket.emitMessage({ type: "event", event: "tick" });
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(settled).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ code: "CLIENT_TIMEOUT", requestSent: true, timeoutMs: expected }),
      );
      expect(frames("sessions.messages.subscribe")).toHaveLength(1);
      expect(socket.lastClose).toBeNull();
    },
  );

  it("rejects a stalled public-shell history reply even if no other traffic arrives", async () => {
    const { socket, configure, settled, frames } = await openPublicHistory();
    const [opening] = frames("sessions.messages.subscribe");
    await vi.advanceTimersByTimeAsync(5_000);
    await configure(12_000);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(settled).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(8_000);
    socket.emitMessage(gatewaySuccessFrame(opening.id, { key: opening.params.key }));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ code: "CLIENT_TIMEOUT", requestSent: true, timeoutMs: 12_000 }),
    );
  });

  it.each([
    ["unchanged", 30_000, 31_000, true],
    ["longer", 31_000, 32_000, true],
    ["shorter", 29_500, 31_000, true],
    ["no further progress", 31_000, 33_000, false],
    ["already overdue", 12_000, 29_000, false],
  ] as const)(
    "accounts for multipart progress when settings arrive late: %s",
    async (_scenario, budget, end, completes) => {
      const { socket, frames, configure, settled } = await openPublicHistory();
      const [opening] = frames("sessions.messages.subscribe");
      const reply = JSON.stringify(
        gatewaySuccessFrame(opening.id, {
          key: opening.params.key,
          initialHistory: { ok: true, payload: { messages: ["x".repeat(9_000)] } },
        }),
      );
      const part = (offset: number) =>
        socket.emitMessage([
          "session-reply-parts-v1",
          opening.id,
          offset,
          reply.length,
          reply.slice(offset, offset + 8192),
        ]);
      await vi.advanceTimersByTimeAsync(28_000);
      part(0);
      await vi.advanceTimersByTimeAsync(1_000);
      await configure(budget);
      if (end > 29_000) {
        await vi.advanceTimersByTimeAsync(end - 29_000 - 1);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
      }
      if (completes) {
        part(8192);
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(settled).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining(
          completes ? { key: "agent:main:warm" } : { code: "CLIENT_TIMEOUT", timeoutMs: budget },
        ),
      );
      expect(socket.lastClose).toBeNull();
    },
  );

  it.each(["completed", "closed", "replaced"])(
    "ignores late config for %s public-shell history",
    async (state) => {
      const { app, socket, frames, configure, settled } = await openPublicHistory();
      const [opening] = frames("sessions.messages.subscribe");
      if (state === "completed") {
        socket.emitMessage(gatewaySuccessFrame(opening.id, { key: opening.params.key }));
      } else if (state === "closed") {
        socket.emitClose();
      } else {
        app.context.gateway.connect({
          gatewayUrl: "wss://other.example.test",
          token: "synthetic-token",
        });
        if (transport === "configured dev proxy") {
          expect(app.context.gateway.snapshot).toMatchObject({ client: null, phase: "offline" });
        }
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toHaveBeenCalledExactlyOnceWith(
        state === "completed"
          ? expect.objectContaining({ key: "agent:main:warm" })
          : expect.any(Error),
      );
      await configure(500);
      await vi.advanceTimersByTimeAsync(500);
      expect(settled).toHaveBeenCalledOnce();
      expect(frames("sessions.messages.subscribe")).toHaveLength(1);
      expect(frames("sessions.messages.unsubscribe")).toHaveLength(0);
    },
  );

  it.each(["document", "other gateway"])(
    "uses the embedded history budget only for %s before the pane takes ownership",
    async (target) => {
      const initial = prepareApplicationStartup();
      document.documentElement.setAttribute(
        CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE,
        JSON.stringify({
          basePath: initial.resourceBasePath,
          chatTimeouts: { historyMs: 2_000, idleMs: 33_000 },
        }),
      );
      onTestFinished(() =>
        document.documentElement.removeAttribute(CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE),
      );
      const warm = prepareWarmSnapshot(
        "/chat/main/warm",
        "agent:main:warm",
        target === "other gateway" ? "wss://other.example.test" : initial.settings.gatewayUrl,
      );
      await warm.resolve();
      const socket = await connectWarmGateway();
      const sent = () => socket.sent.map((frame) => JSON.parse(frame));
      expect(warm.initial.settings.gatewayUrl).toBe(
        target === "other gateway" ? "wss://other.example.test" : initial.settings.gatewayUrl,
      );
      await vi.advanceTimersByTimeAsync(1_999);
      expect(sent().filter((frame) => frame.method === "sessions.messages.subscribe")).toHaveLength(
        1,
      );
      expect(
        sent().filter((frame) => frame.method === "sessions.messages.unsubscribe"),
      ).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(sent().filter((frame) => frame.method === "sessions.messages.unsubscribe")).toEqual(
        target === "other gateway"
          ? []
          : [
              expect.objectContaining({
                params: { key: "agent:main:warm", subscriptionId: sent()[1].params.subscriptionId },
              }),
            ],
      );
    },
  );
});

it("requests a small first dashboard page with expandable tool output", async () => {
  window.history.replaceState({}, "", "/dashboard/main/dashboard/proof");
  early = startEarlyApplicationGateway(prepareApplicationStartup());
  expect(early).toBeDefined();
  expect(wsInstances).toHaveLength(1);
  const socket = getLatestWebSocket();
  socket.emitOpen();
  socket.emitConnectChallenge({ nonce: "dashboard-early", ts: 1_800_000_000_000 });
  await vi.advanceTimersByTimeAsync(0);
  expect(socket.sent.map((frame) => JSON.parse(frame).method)).toEqual(["connect"]);
  const connect = JSON.parse(socket.sent[0]!);
  socket.emitMessage(
    gatewaySuccessFrame(connect.id, { type: "hello-ok", protocol: PROTOCOL_VERSION }),
  );
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(0);
  expect(socket.sent.map((frame) => JSON.parse(frame))).toContainEqual(
    expect.objectContaining({
      method: "sessions.messages.subscribe",
      params: expect.objectContaining({
        key: "agent:main:dashboard:proof",
        initialHistory: {
          limit: 8,
          knownState: {},
          maxBytes: 262144,
          toolResultMaxChars: 512,
        },
      }),
    }),
  );
});

function prepareWarmSnapshot(
  pathname = "/chat/main/warm",
  savedKey = "agent:main:warm",
  gatewayUrl = loadSettings().gatewayUrl,
) {
  window.history.replaceState({}, "", pathname);
  persistSessionToken(gatewayUrl, "test-token");
  saveSettings({
    ...loadSettings(gatewayUrl),
    sessionKey: savedKey,
    lastActiveSessionKey: savedKey,
  });
  const record = makeBootRecord(gatewayCredentialScope(gatewayUrl), {
    recoveryScope: "account-a",
  });
  localStorage.setItem("openclaw.control.bootRecord.v1:" + record.scope, JSON.stringify(record));
  const read = Promise.withResolvers<unknown>();
  vi.spyOn(snapshotDatabase, "readStoredChatSnapshotRecord").mockReturnValue(read.promise);
  const initial = prepareApplicationStartup();
  Object.assign(initial.settings, loadSettings(gatewayUrl));
  early = startEarlyApplicationGateway(initial);
  initial.prewarmChatSnapshot();
  if (!early?.credentials) {
    throw new Error("Expected a warm early Gateway");
  }
  const entry = peekPrewarmedChatSnapshot();
  if (!entry) {
    throw new Error("Expected startup to prewarm the scoped snapshot");
  }
  return {
    initial,
    entry,
    transport: early.transport,
    resolve() {
      read.resolve({
        projectionVersion: CHAT_SNAPSHOT_PROJECTION_VERSION,
        savedAt: 1,
        sessionKey: entry.cacheKey,
        sessionId: "warm-session",
        snapshot: {
          messages: [{ role: "assistant", content: "Stored conversation" }],
          pagination: { hasMore: false, completeSnapshot: true },
          sessionId: "warm-session",
          deltaCursor: "warm-cursor",
          historyState: { stateRevision: { commands: "commands-1" }, commands: [] },
        },
      } satisfies SessionSnapshotRecord);
      return entry.ready;
    },
  };
}

async function connectWarmGateway(capabilities?: string[]) {
  const socket = getLatestWebSocket();
  socket.emitOpen();
  socket.emitConnectChallenge({ nonce: "warm-early", ts: 1_800_000_000_000 });
  await vi.advanceTimersByTimeAsync(0);
  const connect = JSON.parse(socket.sent[0]!);
  socket.emitMessage(
    gatewaySuccessFrame(connect.id, {
      type: "hello-ok",
      protocol: PROTOCOL_VERSION,
      ...(capabilities ? { features: { capabilities } } : {}),
      auth: { method: "token", role: "operator", scopes: [], recoveryScope: "account-a" },
    }),
  );
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(0);
  return socket;
}

it("honors a draft cleared in another tab while the shell loads", async () => {
  const gatewayOwner = loadSettings().gatewayUrl;
  const recoveryScope = "account-a";
  const scopeKey = "chat:v3:agent:main:warm\u0000agent:main";
  const key = JSON.stringify([gatewayOwner, recoveryScope, scopeKey]);
  const record = {
    gatewayOwner,
    recoveryScope,
    scopeKey,
    key,
    ownerKey: JSON.stringify([gatewayOwner, recoveryScope]),
    updatedAt: Date.now(),
    attachments: [],
    text: "Visit the market",
    revision: 1,
    writeId: "saved",
  };
  const read = vi.spyOn(composerDatabase, "readStoredComposerRecord").mockResolvedValue(record);
  document.documentElement.setAttribute("data-openclaw-boot-chat", "");
  try {
    const warm = prepareWarmSnapshot();
    read.mockResolvedValue({ ...record, text: "", revision: 2, writeId: "cleared" });
    await warm.resolve();
    expect(await readInitialChatDraft(key)).toEqual({
      status: "not-found",
      revision: 2,
      writeId: "cleared",
    });
  } finally {
    document.documentElement.removeAttribute("data-openclaw-boot-chat");
  }
});

it.each(["before", "after"])(
  "requests warm cursor history prepared %s hello before mounting the pane",
  async (timing) => {
    const warm = prepareWarmSnapshot();
    if (timing === "before") {
      await warm.resolve();
    }
    expect(getLatestWebSocket().sent).toEqual([]);
    const socket = await connectWarmGateway();
    if (timing === "after") {
      await warm.resolve();
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(socket.sent.map((frame) => JSON.parse(frame))).toContainEqual(
      expect.objectContaining({
        method: "sessions.messages.subscribe",
        params: expect.objectContaining({
          key: "agent:main:warm",
          initialHistory: {
            limit: 80,
            maxBytes: 262144,
            toolResultMaxChars: 2000,
            cursor: "warm-cursor",
            knownState: { commands: "commands-1" },
          },
        }),
      }),
    );
    expect(runtime).toBeUndefined();
  },
);

it.each(["different route cache", "foreground handoff", "retired recovery scope"])(
  "leaves warm history with the pane after %s",
  async (change) => {
    const warm =
      change === "different route cache"
        ? prepareWarmSnapshot(
            "/dashboard/main/mission-control",
            "agent:main:dashboard:12345678-90ab-4def-8234-567890abcdef",
          )
        : prepareWarmSnapshot();
    const socket = await connectWarmGateway();
    if (change === "foreground handoff") {
      expect(
        warm.transport.adopt({
          url: warm.initial.settings.gatewayUrl,
          token: warm.initial.settings.token,
        }),
      ).toBe(warm.transport.client);
      await expect(
        takeEarlyGatewaySubscription(warm.transport.client, "agent:main:warm", {}),
      ).resolves.toBeNull();
    } else if (change === "retired recovery scope") {
      warm.transport.client.retireOfflineRecoveryScope();
    }
    await warm.resolve();
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.sent.map((frame) => JSON.parse(frame).method)).toEqual(["connect"]);
  },
);

it("loads the cold chat runtime before dispatch but hands off only after connect", async () => {
  vi.resetModules();
  window.history.replaceState({}, "", "/dashboard/main/dashboard/proof");
  await import("../main.ts");
  await vi.dynamicImportSettled();
  expect(mainRuntime.imported).toHaveBeenCalledOnce();
  expect(mainRuntime.startControlUi).not.toHaveBeenCalled();
  const socket = getLatestWebSocket();
  socket.emitOpen();
  socket.emitConnectChallenge({ nonce: "cold-chat", ts: 1_800_000_000_000 });
  await vi.advanceTimersByTimeAsync(0);
  expect(socket.sent.map((frame) => JSON.parse(frame).method)).toEqual(["connect"]);
  expect(mainRuntime.startControlUi).toHaveBeenCalledOnce();
});

it("imports New without waiting for the socket to open", async () => {
  vi.resetModules();
  await import("../main.ts");
  await vi.dynamicImportSettled();
  expect(mainRuntime.startControlUi).toHaveBeenCalledOnce();
  expect(wsInstances).toHaveLength(1);
  expect(getLatestWebSocket().sent).toEqual([]);
});
