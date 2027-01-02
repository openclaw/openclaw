/* @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
import { Compile } from "typebox/compile";
import { expect, vi } from "vitest";
import { ChannelsPairingListResultSchema } from "../../../packages/gateway-protocol/src/schema/channel-pairing.ts";
import { ChannelsStatusResultSchema } from "../../../packages/gateway-protocol/src/schema/channels.ts";
import { MigrationProtocolSchemas } from "../../../packages/gateway-protocol/src/schema/migrations.ts";
import { SystemAgentChatHistoryResultSchema } from "../../../packages/gateway-protocol/src/schema/openclaw.ts";
import {
  PluginsCatalogBrowseResultSchema,
  PluginsCatalogCategoriesResultSchema,
} from "../../../packages/gateway-protocol/src/schema/plugins.ts";
import type { MockGatewayWindow } from "./control-ui-e2e-contract.ts";
import {
  createControlUiMockBootstrapConfig,
  createControlUiMockGatewayInitScript,
  type ControlUiMockRequestHandler,
} from "./control-ui-e2e.ts";
import { normalizeControlUiMockAuth } from "./control-ui-mock-auth.ts";
import { collectGarbageForTest } from "./garbage-collection.ts";
import { flushMockTimers, mockGatewayTest as it } from "./mock-gateway-page.test-support.ts";

const getGateway = (window: MockGatewayWindow) =>
  expectDefined(window.openclawControlUiE2eGateway, "Mock Gateway was not installed");

const lobsterAvatar = `data:image/svg+xml;base64,${readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../public/favicon.svg"),
).toString("base64")}`;

it.for([
  { scenario: {}, avatar: lobsterAvatar },
  { scenario: { basePath: "/control" }, avatar: lobsterAvatar },
  { scenario: { assistantName: "Scout" }, avatar: "" },
  { scenario: { assistantAvatar: "" }, avatar: "" },
  { scenario: { assistantAvatar: "🔭" }, avatar: "🔭" },
])(
  "keeps demo branding consistent across bootstrap and identity reads ($scenario)",
  async ({ scenario, avatar }, { gatewayPage }) => {
    expect(createControlUiMockBootstrapConfig(scenario).assistantAvatar).toBe(avatar);
    gatewayPage.execute(createControlUiMockGatewayInitScript(scenario));
    const { request } = gatewayPage.connect();
    await flushMockTimers();
    expect(await request("identity", "agent.identity.get", { agentId: "main" })).toMatchObject({
      avatar,
    });
    const roster = await request("roster", "agents.list", {});
    expect(roster.agents).toEqual([
      expect.objectContaining({ identity: expect.objectContaining({ avatar }) }),
    ]);
  },
);

it("emits integer challenge timestamps from a fractional virtual clock", async ({
  gatewayPage,
}) => {
  gatewayPage.execute(createControlUiMockGatewayInitScript());
  vi.spyOn(gatewayPage.window.Date, "now").mockReturnValue(1_800_000_000_000.5);
  const { frames } = gatewayPage.connect();
  await flushMockTimers();
  expect(frames.find((frame) => frame.event === "connect.challenge")).toMatchObject({
    payload: { ts: 1_800_000_000_000 },
  });
});

it("retains only bounded row counts from successful delivered session lists", async ({
  gatewayPage,
}) => {
  gatewayPage.execute(createControlUiMockGatewayInitScript());
  const gateway = getGateway(gatewayPage.window);
  const { request, send } = gatewayPage.connect();
  await flushMockTimers();
  let response: unknown;
  gateway.setRequestHandler("sessions.list", ({ respond }) => respond(response));
  response = { sessions: [] };
  for (const spawnedBy of [undefined, "", "  "]) {
    await request(`root-${String(spawnedBy)}`, "sessions.list", { spawnedBy });
  }
  expect(gateway.sessionListResponseFacts.replies).toEqual(
    Array.from({ length: 3 }, () => ({ child: false, rows: 0 })),
  );
  for (let rows = 0; rows < 10; rows++) {
    response = { sessions: Array.from({ length: rows }, () => ({ key: "private-row-canary" })) };
    await request(`list-${rows}`, "sessions.list", rows % 2 ? { spawnedBy: "private-parent" } : {});
  }
  const bounded = {
    replies: Array.from({ length: 8 }, (_, index) => ({
      child: (index + 2) % 2 === 1,
      rows: index + 2,
    })),
    truncated: true,
    unavailableReplies: 0,
  };
  expect(gateway.sessionListResponseFacts).toEqual(bounded);
  expect(JSON.stringify(gateway.sessionListResponseFacts)).not.toContain("private-");
  response = { unavailable: true };
  await request("missing-rows", "sessions.list", {});
  bounded.unavailableReplies = 1;
  expect(gateway.sessionListResponseFacts).toEqual(bounded);
  response = { __mockError: { code: "FORBIDDEN", message: "private-error" } };
  await request("denied", "sessions.list", {});
  expect(gateway.sessionListResponseFacts).toEqual(bounded);

  gateway.deferNext("sessions.list");
  send("held", "sessions.list", {});
  await flushMockTimers();
  expect(gateway.sessionListResponseFacts).toEqual(bounded);
  gateway.resolveDeferred("sessions.list", { sessions: [] });
  bounded.replies.shift();
  bounded.replies.push({ child: false, rows: 0 });
  expect(gateway.sessionListResponseFacts).toEqual(bounded);
  gateway.deferNext("sessions.list");
  send("closed", "sessions.list", {});
  await flushMockTimers();
  gateway.closeLatest();
  gateway.resolveDeferred("sessions.list", { sessions: [] });
  expect(gateway.sessionListResponseFacts).toEqual(bounded);
});

it("counts a delivered session list even when its receiver closes synchronously", async ({
  gatewayPage,
}) => {
  gatewayPage.execute(createControlUiMockGatewayInitScript());
  const gateway = getGateway(gatewayPage.window);
  const socket = new gatewayPage.window.WebSocket("ws://mock-gateway");
  await flushMockTimers();
  socket.addEventListener("message", () => socket.close());
  socket.send(
    JSON.stringify({ type: "req", id: "delivered", method: "sessions.list", params: {} }),
  );
  await flushMockTimers();
  expect(socket.readyState).toBe(gatewayPage.window.WebSocket.CLOSED);
  expect(gateway.sessionListResponseFacts).toEqual({
    replies: [{ child: false, rows: 1 }],
    truncated: false,
    unavailableReplies: 0,
  });
});

it.for([undefined, null, "profile-current"])(
  "keeps prepared role presentation separate from changed socket scopes (%s)",
  async (profileActivityViewerId, { gatewayPage }) => {
    const prepared = normalizeControlUiMockAuth({
      roleAllowsAdmin: false,
      operatorSessionCap: "write",
      profileActivityViewerId,
      operatorScopes: ["operator.sessions.write"],
    });
    gatewayPage.execute(createControlUiMockGatewayInitScript(prepared));
    const first = gatewayPage.connect();
    await flushMockTimers();
    const hello = await first.request("first-connect", "connect", {});
    expect(hello.auth).toMatchObject({
      ...prepared.operatorRolePolicy,
      scopes: prepared.operatorScopes,
    });
    getGateway(gatewayPage.window).setOperatorScopes(["operator.read"]);
    getGateway(gatewayPage.window).closeLatest();
    const replacement = gatewayPage.connect();
    await flushMockTimers();
    const renewed = await replacement.request("renewed-connect", "connect", {});
    expect(renewed.auth).toMatchObject({
      ...prepared.operatorRolePolicy,
      scopes: ["operator.read"],
    });
    if (profileActivityViewerId === undefined) {
      expect(renewed.auth).not.toHaveProperty("profileActivityViewerId");
    } else {
      expect(renewed.auth).toHaveProperty("profileActivityViewerId", profileActivityViewerId);
    }
  },
);

it("serves protocol-valid empty Custodian history without method advertisement", async ({
  gatewayPage,
}) => {
  gatewayPage.execute(createControlUiMockGatewayInitScript({ featureMethods: ["openclaw.chat"] }));
  const { request } = gatewayPage.connect();
  await flushMockTimers();

  const history = await request("custodian-history", "openclaw.chat.history", {});

  expect(Compile(SystemAgentChatHistoryResultSchema).Check(history)).toBe(true);
  expect(history.turns).toEqual([]);
});

it("keeps catalog resolution read-only and preserves configured outcomes", async ({
  gatewayPage,
}) => {
  gatewayPage.execute(
    createControlUiMockGatewayInitScript({
      sessions: [{ key: "agent:main:main", snapshotAt: 1 }],
    }),
  );
  const { request, frames } = gatewayPage.connect();
  await flushMockTimers();
  const gateway = getGateway(gatewayPage.window);
  const initial = await request("catalog-list-before", "sessions.list", {});
  for (const method of ["sessions.catalog.resolve", "beam.owned.resolve"]) {
    expect(await request(`${method}-unbound`, method, {})).toBeNull();
    const destination = { sessionKey: "agent:main:catalog-destination" };
    gateway.setMethodResponse(method, destination);
    expect(await request(`${method}-bound`, method, {})).toEqual(destination);
    gateway.setMethodResponse(method, {
      __mockError: { code: "FORBIDDEN", message: "Destination access denied" },
    });
    await request(`${method}-denied`, method, {});
    expect(frames.find((frame) => frame.id === `${method}-denied`)).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN", message: "Destination access denied" },
    });
  }
  const final = await request("catalog-list-after", "sessions.list", {});
  expect(final.sessions).toEqual(initial.sessions);
});

it("serves protocol-valid empty channel status and pairing defaults", async ({ gatewayPage }) => {
  gatewayPage.execute(createControlUiMockGatewayInitScript());
  const { request } = gatewayPage.connect();
  await flushMockTimers();

  const snapshot = await request("channel-status", "channels.status", { probe: false });

  expect(Compile(ChannelsStatusResultSchema).Check(snapshot)).toBe(true);
  expect([snapshot.channels, snapshot.channelAccounts]).toEqual([{}, {}]);

  const pairing = await request("channel-pairing", "channels.pairing.list", {});
  expect(Compile(ChannelsPairingListResultSchema).Check(pairing)).toBe(true);
  expect([pairing.accounts, pairing.requests]).toEqual([[], []]);
});

it("serves protocol-valid empty plugin discovery defaults", async ({ gatewayPage }) => {
  gatewayPage.execute(createControlUiMockGatewayInitScript());
  const { request } = gatewayPage.connect();
  await flushMockTimers();

  const categories = await request("plugin-categories", "plugins.catalog.categories", {});
  expect(Compile(PluginsCatalogCategoriesResultSchema).Check(categories)).toBe(true);
  expect(categories.categories).toEqual([]);

  const catalog = await request("plugin-catalog", "plugins.catalog.browse", {});
  expect(Compile(PluginsCatalogBrowseResultSchema).Check(catalog)).toBe(true);
  expect(catalog.items).toEqual([]);
});

it("serves protocol-valid empty memory plans for the requested agent", async ({ gatewayPage }) => {
  gatewayPage.execute(createControlUiMockGatewayInitScript());
  const { request } = gatewayPage.connect();
  await flushMockTimers();
  const validate = Compile(MigrationProtocolSchemas.MigrationsMemoryPlanResult);

  for (const agentId of ["main", "research"]) {
    const plan = await request(`memory-plan-${agentId}`, "migrations.memory.plan", { agentId });
    expect(validate.Check(plan)).toBe(true);
    expect(plan).toMatchObject({ agentId, providers: [] });
  }
  const fallback = await request("memory-plan-default", "migrations.memory.plan", {});
  expect(validate.Check(fallback)).toBe(true);
  expect(fallback.agentId).toBe("main");
});

it("keeps handler responses and events on the requesting socket", async ({ gatewayPage }) => {
  const { window, execute } = gatewayPage;
  execute(createControlUiMockGatewayInitScript());
  const gateway = getGateway(window);
  const pending: Parameters<ControlUiMockRequestHandler>[0][] = [];
  gateway.setRequestHandler("health", (request) => pending.push(request));
  const sockets = ["first", "second"].map((name) => gatewayPage.connect(`ws://mock/${name}`));
  await flushMockTimers();
  for (const [index, socket] of sockets.entries()) {
    socket.send(String(index), "health", { index });
  }
  await flushMockTimers();
  expect(pending.map((request) => request.params)).toEqual([{ index: 0 }, { index: 1 }]);
  for (const request of pending.toReversed()) {
    request.respond(request.params);
    request.emit("checked", request.params);
  }
  for (const index of [0, 1]) {
    expect(
      sockets[index]?.frames.filter((frame) => frame.event !== "connect.challenge"),
    ).toMatchObject([
      { type: "res", id: String(index), ok: true, payload: { index } },
      { type: "event", event: "checked", payload: { index } },
    ]);
  }
});

it("keeps sending events to the signed-in socket while another socket only checks the Gateway", async ({
  gatewayPage,
}) => {
  const { window, execute } = gatewayPage;
  execute(createControlUiMockGatewayInitScript());
  const gateway = getGateway(window);
  const app = gatewayPage.connect();
  await flushMockTimers();
  await app.request("app", "connect", {});
  const check = new window.WebSocket("ws://mock-gateway");
  await flushMockTimers();
  gateway.emit("checked", { during: true });
  check.close();
  gateway.emit("checked", { during: false });
  const checked = (socket: typeof app) =>
    socket.frames.flatMap((frame) => (frame.event === "checked" ? [frame.payload] : []));
  expect(checked(app)).toEqual([{ during: true }, { during: false }]);

  const replacement = gatewayPage.connect();
  await flushMockTimers();
  await replacement.request("replacement", "connect", {});
  gateway.emit("checked", { replacement: true });
  expect(checked(replacement)).toEqual([{ replacement: true }]);
  expect(checked(app)).toHaveLength(2);

  const provider = gatewayPage.connect("ws://voice-provider");
  await flushMockTimers();
  const setup = { type: "event", event: "setup" };
  gateway.deliverLatest(setup);
  expect(provider.frames).toContainEqual(setup);
});

it("takes existing mock sockets offline without closing their replacement", async ({
  gatewayPage,
}) => {
  const { window, execute } = gatewayPage;
  const passthroughPrefix = "ws://source-ui/?token=";
  const script = createControlUiMockGatewayInitScript({
    webSocketPassthroughPrefixes: [passthroughPrefix],
  });
  class PassthroughWebSocket extends window.EventTarget {
    static readonly CLOSED = 3;
    static readonly CLOSING = 2;
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    readyState = PassthroughWebSocket.OPEN;

    close(): void {
      this.readyState = PassthroughWebSocket.CLOSED;
    }
  }
  window.WebSocket = PassthroughWebSocket as unknown as typeof WebSocket;

  execute(script);

  const passthrough = new window.WebSocket(`${passthroughPrefix}vite`);
  const first = new window.WebSocket("ws://mock-gateway/first");
  const second = new window.WebSocket("ws://mock-gateway/second");
  await flushMockTimers();
  expect(passthrough.readyState).toBe(window.WebSocket.OPEN);
  expect(first.readyState).toBe(window.WebSocket.OPEN);
  expect(second.readyState).toBe(window.WebSocket.OPEN);

  let replacement: WebSocket | undefined;
  first.addEventListener("close", () => {
    replacement = new window.WebSocket("ws://mock-gateway/replacement");
  });

  const controls = getGateway(window);
  controls.setOnline(false);

  expect(passthrough.readyState).toBe(window.WebSocket.OPEN);
  expect(first.readyState).toBe(window.WebSocket.CLOSED);
  expect(second.readyState).toBe(window.WebSocket.CLOSED);
  expect(replacement?.readyState).toBe(window.WebSocket.CONNECTING);

  controls.setOnline(true);
  expect(replacement?.readyState).toBe(window.WebSocket.OPEN);
});

it("releases closed transports while preserving their connection history", async ({
  gatewayPage,
}) => {
  const { window, execute } = gatewayPage;
  execute(createControlUiMockGatewayInitScript());
  const retired = (() => {
    const socket = new window.WebSocket("ws://mock-gateway/retired");
    window.setTimeout(() => socket.close(), 0);
    return new WeakRef(socket);
  })();
  await flushMockTimers();
  const current = new window.WebSocket("ws://mock-gateway/current");
  await flushMockTimers();
  const gateway = getGateway(window);
  expect(gateway.socketCount()).toBe(2);
  expect(gateway.socketUrls()).toEqual(["ws://mock-gateway/retired", "ws://mock-gateway/current"]);
  expect(gateway.socketStates()).toEqual([
    { readyState: window.WebSocket.CLOSED, state: "closed", url: "ws://mock-gateway/retired" },
    { readyState: window.WebSocket.OPEN, state: "open", url: "ws://mock-gateway/current" },
  ]);

  const control = new WeakRef({ unowned: true });
  await collectGarbageForTest();
  expect(control.deref()).toBeUndefined();
  expect(retired.deref()).toBeUndefined();
  expect(current.readyState).toBe(window.WebSocket.OPEN);
});

it.for(["empty", "raw", "parsed"] as const)(
  "keeps preference patch receipts and reads consistent across reload with %s config",
  async (seed, { gatewayPage }) => {
    const initial = { logging: { level: "info" }, ui: { seamColor: "#abcdef" } };
    const original = seed === "empty" ? {} : initial;
    const effective = { models: { mode: "merge" } };
    const snapshotSeed = {
      hash: "initial",
      ...(seed === "raw"
        ? { raw: JSON.stringify(original), config: original }
        : {
            config: { ...original, ...effective },
            sourceConfig: original,
            resolved: original,
            runtimeConfig: { ...original, ...effective },
          }),
    };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: seed === "empty" ? {} : { "config.get": snapshotSeed },
    });
    gatewayPage.execute(script);
    const { request } = gatewayPage.connect();
    await flushMockTimers();
    const before = await request("before", "config.get", {});
    if (seed === "empty") {
      expect(before).toEqual({});
    } else {
      expect(before).toMatchObject(snapshotSeed);
    }
    const patch = (id: string, prefs: Record<string, unknown>) =>
      request(id, "config.patch", { raw: JSON.stringify({ ui: { prefs } }) });
    const prefs = { themeMode: "dark", chatShowThinking: false };
    const saved = await patch("save", prefs);
    expect(saved).toMatchObject({ ok: true, hash: "mock-config-hash-1" });
    const ui = seed === "empty" ? {} : initial.ui;
    expect(saved.config).toEqual({ ...original, ui: { ...ui, prefs } });

    const config = { ...original, ui: { ...ui, prefs: { chatShowThinking: false } } };
    const reset = await patch("reset", { themeMode: null });
    expect(reset).toMatchObject({ ok: true, hash: "mock-config-hash-2" });
    expect(reset.config).toEqual(config);
    expect(await patch("unchanged", { chatShowThinking: false })).toEqual({
      ok: true,
      noop: true,
      changedPaths: [],
      config: seed === "parsed" ? { ...config, ...effective } : config,
    });
    const gateway = getGateway(gatewayPage.window);
    const custom = { ok: true, hash: "from-fixture", config: original };
    gateway.setMethodResponse("config.patch", custom);
    expect(await patch("override", { themeMode: "light" })).toEqual(custom);

    gatewayPage.execute(script);
    const reloaded = gatewayPage.connect();
    await flushMockTimers();
    const snapshot = await reloaded.request("read", "config.get", {});
    expect(snapshot).toMatchObject({
      hash: reset.hash,
      configRevisionHash: reset.hash,
      appliedConfigHash: reset.hash,
    });
    if (seed === "parsed") {
      expect(snapshot.sourceConfig).toEqual(config);
      expect(snapshot.resolved).toEqual(config);
      expect(snapshot.runtimeConfig).toEqual({ ...config, ...effective });
      expect(snapshot.config).toEqual({ ...config, ...effective });
    } else {
      expect(snapshot.config).toEqual(config);
    }
  },
);

it.for(
  ["config.set", "config.apply"].flatMap((method) =>
    ["full", "parsed"].map((reply) => ({ method, reply })),
  ),
)(
  "keeps the saved $method revision and reads the $reply apply status",
  async ({ method, reply }, { gatewayPage }) => {
    const seed = { hash: "original", raw: "{}", config: {} };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: { "config.get": seed },
    });
    gatewayPage.execute(script);
    const { request, frames } = gatewayPage.connect();
    await flushMockTimers();
    const raw = JSON.stringify({ logging: { level: "debug" } });
    const saved = await request("save", method, { raw, baseHash: seed.hash });
    expect(saved).toMatchObject({ ok: true, hash: "mock-config-hash-1" });
    const gateway = getGateway(gatewayPage.window);
    const expected = {
      raw,
      config: saved.config,
      hash: saved.hash,
      configRevisionHash: saved.hash,
      appliedConfigHash: method === "config.apply" ? saved.hash : seed.hash,
    };
    gateway.setMethodResponse("config.get", seed);
    expect(await request("repeat", "config.get", {})).toMatchObject(expected);
    for (const [id, hash] of Object.entries({ initial: seed.hash, saved: saved.hash })) {
      gateway.setMethodResponse("config.get", { config: seed.config, hash });
      expect(await request(`parsed-${id}`, "config.get", {})).toMatchObject(expected);
      gateway.setMethodResponse("config.get", { config: seed.config, hash, raw: null });
      expect(await request(`ignored-${id}`, "config.get", {})).toMatchObject(expected);
    }
    const staleStatus = {
      config: {},
      hash: "older",
      configRevisionHash: saved.hash,
      applyFailed: true,
    };
    gateway.setMethodResponse(
      "config.get",
      reply === "full" ? staleStatus : { sequence: [staleStatus] },
    );
    const stale = await request("stale-status", "config.get", {});
    expect(stale).toMatchObject(expected);
    expect(stale).not.toHaveProperty("applyFailed");
    const refresh = { ...seed, appliedConfigHash: "earlier", applyFailed: true };
    gateway.setMethodResponse("config.get", refresh);
    expect(await request("refresh", "config.get", {})).toMatchObject(expected);
    const error = { code: "UNAVAILABLE", message: "Read failed" };
    gateway.setMethodResponse("config.get", { __mockError: error });
    await request("unavailable", "config.get", {});
    expect(frames.find((frame) => frame.id === "unavailable")).toMatchObject({ ok: false, error });
    gateway.setMethodResponse("config.get", seed);
    expect(await request("recovered", "config.get", {})).toMatchObject(expected);
    gateway.setMethodResponse("config.get", refresh);
    gatewayPage.execute(script);
    const reloaded = gatewayPage.connect();
    await flushMockTimers();
    const latest = await reloaded.request("reload", "config.get", {});
    expect(latest).toMatchObject(expected);
    expect(latest).not.toHaveProperty("applyFailed");
    const status = {
      hash: saved.hash,
      config: saved.config,
      appliedConfigHash: "earlier",
      applyFailed: true,
    };
    const failed = { ...expected, ...status };
    getGateway(gatewayPage.window).setMethodResponse(
      "config.get",
      reply === "full" ? failed : status,
    );
    expect(await reloaded.request("failed", "config.get", {})).toMatchObject(failed);
    gatewayPage.execute(script);
    const retry = gatewayPage.connect();
    await flushMockTimers();
    expect(await retry.request("status", "config.get", {})).toMatchObject(failed);
    expect(
      await retry.request("save-again", method, { raw: seed.raw, baseHash: saved.hash }),
    ).toMatchObject({ ok: true, config: seed.config, hash: "mock-config-hash-2" });
    const retried = await retry.request("retried", "config.get", {});
    expect(retried).not.toHaveProperty("applyFailed");
    expect(retried.appliedConfigHash).toBe(method === "config.apply" ? retried.hash : "earlier");
  },
);

it("refreshes the initial apply status after a limited read", async ({ gatewayPage }) => {
  const file = { raw: "{}", hash: "file", config: {} };
  const failed = { ...file, applyFailed: true, appliedConfigHash: "previous" };
  const script = createControlUiMockGatewayInitScript({
    methodResponses: { "config.get": failed },
  });
  gatewayPage.execute(script);
  const { request } = gatewayPage.connect();
  await flushMockTimers();
  const gateway = getGateway(gatewayPage.window);
  expect(await request("first", "config.get", {})).toMatchObject(failed);
  const view = { raw: null, parsed: null, config: {}, hash: "older" };
  gateway.setMethodResponse("config.get", view);
  expect(await request("limited", "config.get", {})).toEqual(view);
  const restored = { ...file, appliedConfigHash: file.hash };
  gateway.setMethodResponse("config.get", restored);
  const result = await request("current", "config.get", {});
  expect(result).not.toHaveProperty("applyFailed");
  expect(result).toMatchObject(restored);
  gatewayPage.execute(script);
  const reloaded = gatewayPage.connect();
  await flushMockTimers();
  expect(await reloaded.request("again", "config.get", {})).toEqual(result);
});

it.for(["config.set", "config.apply", "config.patch"] as const)(
  "keeps %s when only the original parsed file's apply status changes",
  async (method, { gatewayPage }) => {
    const seed = { config: {}, hash: "original" };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: { "config.get": seed },
    });
    gatewayPage.execute(script);
    const { request } = gatewayPage.connect();
    await flushMockTimers();
    const patch = method === "config.patch";
    const config = patch
      ? { ui: { prefs: { themeMode: "dark" } } }
      : { logging: { level: "debug" } };
    const raw = JSON.stringify(config);
    const saved = await request("save", method, patch ? { raw } : { raw, baseHash: seed.hash });
    expect(saved.hash).toBe("mock-config-hash-1");
    const expected = {
      config,
      raw,
      hash: saved.hash,
      appliedConfigHash: method === "config.set" ? seed.hash : saved.hash,
    };
    const gateway = getGateway(gatewayPage.window);
    const refresh = { ...seed, appliedConfigHash: "earlier", applyFailed: true };
    gateway.setMethodResponse("config.get", refresh);
    expect(await request("refresh", "config.get", {})).toMatchObject(expected);
    gateway.setMethodResponse("config.get", { ...refresh, config: { models: { mode: "merge" } } });
    expect(await request("defaults", "config.get", {})).toMatchObject(expected);
    gatewayPage.execute(script);
    const reloaded = gatewayPage.connect();
    await flushMockTimers();
    const latest = await reloaded.request("current", "config.get", {});
    expect(latest).toMatchObject(expected);
    expect(latest).not.toHaveProperty("applyFailed");
    expect(
      await reloaded.request("next", "config.set", { raw: "{}", baseHash: saved.hash }),
    ).toMatchObject({ ok: true, hash: "mock-config-hash-2" });
    const replacement = { ...seed, config: { logging: { level: "warn" } } };
    const restored = getGateway(gatewayPage.window);
    restored.setMethodResponse("config.get", replacement);
    expect(await reloaded.request("changed", "config.get", {})).toEqual(replacement);
    const edited = await reloaded.request("edit", "config.set", { raw: "{}", baseHash: seed.hash });
    expect(edited.ok).toBe(true);
    const other = { ...seed, config: { logging: { level: "info" } } };
    const withRaw = { ...other, raw: JSON.stringify(other.config) };
    restored.setMethodResponse("config.get", withRaw);
    expect(await reloaded.request("raw", "config.get", {})).toMatchObject(withRaw);
  },
);

it.for(["raw", "parsed", "expression", "sourceConfig", "resolved"] as const)(
  "recognizes edits under a reused label after a preference save without raw text (%s)",
  async (edit, { gatewayPage }) => {
    const config = { logging: { level: "info" } };
    const seed = { hash: "original", config, parsed: config, raw: null };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: { "config.get": seed },
    });
    gatewayPage.execute(script);
    const { request } = gatewayPage.connect();
    await flushMockTimers();
    const raw = JSON.stringify({ ui: { prefs: { themeMode: "dark" } } });
    expect(await request("patch", "config.patch", { raw })).toMatchObject({
      hash: "mock-config-hash-1",
    });
    const changed = { logging: { level: "warn" } };
    const authored = edit === "expression" ? { logging: { level: "${LOG_LEVEL}" } } : changed;
    const replacement =
      edit === "sourceConfig" || edit === "resolved"
        ? { hash: seed.hash, config, [edit]: {} }
        : {
            hash: seed.hash,
            config: edit === "expression" ? config : changed,
            ...(edit === "parsed"
              ? { raw: null, parsed: authored }
              : { raw: JSON.stringify(authored) }),
          };
    getGateway(gatewayPage.window).setMethodResponse("config.get", replacement);
    expect(await request("changed", "config.get", {})).toMatchObject(replacement);
    gatewayPage.execute(script);
    const reloaded = gatewayPage.connect();
    await flushMockTimers();
    expect(await reloaded.request("again", "config.get", {})).toMatchObject(replacement);
  },
);

it.for(
  ["raw", "withheld"].flatMap((text) =>
    ["original", "saved"].flatMap((revision) =>
      ["parsed", "sourceConfig", "resolved"].map((field) => ({ text, revision, field })),
    ),
  ),
)(
  "recognizes a $field edit under the $revision label with $text text",
  async ({ text, revision, field }, { gatewayPage }) => {
    const config = { logging: { level: "info" } };
    const seed = {
      hash: "original",
      raw: text === "raw" ? JSON.stringify(config) : null,
      parsed: config,
      config,
    };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: { "config.get": seed },
    });
    gatewayPage.execute(script);
    const { request } = gatewayPage.connect();
    await flushMockTimers();
    const ui = { prefs: { themeMode: "dark" } };
    const saved = await request("patch", "config.patch", { raw: JSON.stringify({ ui }) });
    expect(saved.hash).toBe("mock-config-hash-1");
    const hash = revision === "saved" ? saved.hash : seed.hash;
    const gateway = getGateway(gatewayPage.window);
    const unchanged = revision === "saved" ? { ...config, ui } : config;
    gateway.setMethodResponse("config.get", {
      hash,
      config: unchanged,
      [field]: unchanged,
      appliedConfigHash: "previous",
    });
    expect(await request("same", "config.get", {})).toMatchObject({
      hash: saved.hash,
      config: { ...config, ui },
      appliedConfigHash: revision === "saved" ? "previous" : saved.hash,
    });
    const changed = { logging: { level: "warn" } };
    const replacement = { hash, config: changed, [field]: changed };
    gateway.setMethodResponse("config.get", replacement);
    expect(await request("changed", "config.get", {})).toEqual(replacement);
    gatewayPage.execute(script);
    const reloaded = gatewayPage.connect();
    await flushMockTimers();
    expect(await reloaded.request("again", "config.get", {})).toEqual(replacement);
    const light = { prefs: { themeMode: "light" } };
    const raw = JSON.stringify({ ui: light });
    expect(await reloaded.request("edit", "config.patch", { raw })).toMatchObject({
      hash: "mock-config-hash-2",
      config: { ...changed, ui: light },
    });
  },
);

it.for(["initial", "saved", "stale"] as const)(
  "keeps authored values through status updates without raw text (%s)",
  async (revision, { gatewayPage }) => {
    const parsed = { logging: { level: "${LOG_LEVEL}" } };
    const config = { logging: { level: "info" } };
    const seed = { hash: "original", raw: null, parsed, config };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: { "config.get": seed },
    });
    gatewayPage.execute(script);
    const { request } = gatewayPage.connect();
    await flushMockTimers();
    const ui = { prefs: { themeMode: "dark" } };
    const initial = revision === "initial";
    const saved = initial
      ? seed
      : await request("patch", "config.patch", { raw: JSON.stringify({ ui }) });
    const status = {
      hash: revision === "saved" ? saved.hash : seed.hash,
      config: revision === "saved" ? { ...config, ui } : config,
      appliedConfigHash: "previous",
      applyFailed: true,
    };
    const appliedConfigHash = revision === "stale" ? saved.hash : status.appliedConfigHash;
    const expected = {
      hash: saved.hash,
      raw: null,
      parsed: initial ? parsed : { ...parsed, ui },
      config: initial ? config : { ...config, ui },
      appliedConfigHash,
      ...(revision === "stale" ? {} : { applyFailed: true }),
    };
    getGateway(gatewayPage.window).setMethodResponse("config.get", status);
    expect(await request("failure", "config.get", {})).toMatchObject(expected);
    gatewayPage.execute(script);
    const reloaded = gatewayPage.connect();
    await flushMockTimers();
    const current = await reloaded.request("again", "config.get", {});
    expect(current).toMatchObject(expected);
    if (revision === "stale") {
      expect(current).not.toHaveProperty("applyFailed");
    }
    const light = { prefs: { themeMode: "light" } };
    const raw = JSON.stringify({ ui: light });
    const edit = await reloaded.request("edit", "config.patch", { raw });
    expect(edit).toMatchObject({ hash: initial ? "mock-config-hash-1" : "mock-config-hash-2" });
    const latest = await reloaded.request("final", "config.get", {});
    expect(latest).toMatchObject({
      hash: edit.hash,
      raw: null,
      parsed: { ...parsed, ui: light },
      config: { ...config, ui: light },
      appliedConfigHash: revision === "stale" ? edit.hash : appliedConfigHash,
    });
    getGateway(gatewayPage.window).setMethodResponse("config.get", seed);
    expect(await reloaded.request("original", "config.get", {})).toEqual(latest);
    gatewayPage.execute(script);
    const restored = gatewayPage.connect();
    await flushMockTimers();
    expect(await restored.request("reload", "config.get", {})).toEqual(latest);
  },
);

it.for(["direct", "cases", "sequence"] as const)(
  "refreshes defaults without exposing withheld text through a %s status",
  async (mode, { gatewayPage }) => {
    const file = { hash: "start", raw: null, parsed: {}, config: {} };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: { "config.get": file },
    });
    gatewayPage.execute(script);
    const { request } = gatewayPage.connect();
    await flushMockTimers();
    const prefs = (themeMode: string) => ({ ui: { prefs: { themeMode } } });
    const patch = (themeMode: string) => ({ raw: JSON.stringify(prefs(themeMode)) });
    const saved = await request("save", "config.patch", patch("dark"));
    const effective = (themeMode: string) => ({
      ui: { prefs: { themeMode, chatShowThinking: true } },
    });
    const status = {
      hash: saved.hash,
      configRevisionHash: "resolved",
      appliedConfigHash: null,
      config: effective("dark"),
    };
    const replies = {
      direct: status,
      cases: { cases: [{ match: { probe: true }, response: status }] },
      sequence: { sequence: [status] },
    };
    getGateway(gatewayPage.window).setMethodResponse("config.get", replies[mode]);
    const expected = { ...status, raw: null, parsed: prefs("dark") };
    expect(await request("refresh", "config.get", { probe: true })).toMatchObject(expected);
    gatewayPage.execute(script);
    const client = gatewayPage.connect();
    await flushMockTimers();
    expect(await client.request("again", "config.get", {})).toMatchObject(expected);
    const edited = await client.request("edit", "config.patch", patch("light"));
    expect(edited.config).toEqual(prefs("light"));
    const after = await client.request("read", "config.get", { probe: true });
    expect(after).toMatchObject({ hash: edited.hash, raw: null, appliedConfigHash: null });
    expect(after.parsed).toEqual(prefs("light"));
    expect(after.config).toEqual(effective("light"));

    const replacement = { hash: edited.hash, config: { logging: { level: "warn" } } };
    getGateway(gatewayPage.window).setMethodResponse("config.get", replacement);
    expect(await client.request("replace", "config.get", {})).toEqual(replacement);
    gatewayPage.execute(script);
    const restored = gatewayPage.connect();
    await flushMockTimers();
    expect(await restored.request("reopen", "config.get", {})).toEqual(replacement);
    const next = await restored.request("next", "config.patch", patch("dark"));
    expect(next.config).toEqual({ ...replacement.config, ...prefs("dark") });
  },
);

it.for(
  (["direct", "cases", "sequence"] as const).flatMap((mode) =>
    ["initial", "saved"].map((source) => ({ mode, source })),
  ),
)(
  "keeps the $source file editable when a $mode status withholds raw text",
  async ({ mode, source }, { gatewayPage }) => {
    const raw = "{ logging: { level: 'debug' } }";
    const initial = source === "initial" ? { hash: "file", raw } : { hash: "initial", config: {} };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: { "config.get": initial },
    });
    gatewayPage.execute(script);
    const { request } = gatewayPage.connect();
    await flushMockTimers();
    const config = { logging: { level: "debug" } };
    const saved =
      source === "initial"
        ? initial
        : await request("save", "config.set", { baseHash: initial.hash, raw });
    const status = {
      hash: saved.hash,
      raw: null,
      configRevisionHash: "resolved",
      appliedConfigHash: null,
      config: { ...config, ui: { prefs: { chatShowThinking: true } } },
    };
    const replies = {
      direct: status,
      cases: { cases: [{ match: { probe: true }, response: status }] },
      sequence: { sequence: [status] },
    };
    getGateway(gatewayPage.window).setMethodResponse("config.get", replies[mode]);
    const expected = { ...status, sourceConfig: config };
    expect(await request("status", "config.get", { probe: true })).toMatchObject(expected);
    gatewayPage.execute(script);
    const client = gatewayPage.connect();
    await flushMockTimers();
    expect(await client.request("reload", "config.get", { probe: true })).toMatchObject(expected);
    if (mode === "cases") {
      expect(await client.request("file", "config.get", {})).toMatchObject({ ...expected, raw });
    }
    const prefs = { themeMode: "dark" };
    const edited = await client.request("edit", "config.patch", {
      raw: JSON.stringify({ ui: { prefs } }),
    });
    const authored = { ...config, ui: { prefs } };
    expect(edited.config).toEqual(authored);
    const current = await client.request("read", "config.get", { probe: true });
    expect(current).toMatchObject({ hash: edited.hash, appliedConfigHash: null });
    expect(current.config).toEqual({
      ...config,
      ui: { prefs: { ...prefs, chatShowThinking: true } },
    });
    expect(JSON.parse(String(current.raw))).toEqual(authored);
  },
);

it.for(["initial", "config.set", "config.apply"] as const)(
  "matches a parsed apply status against the %s file after reload",
  async (source, { gatewayPage }) => {
    const raw = "{ logging: { level: 'debug' } }";
    const file = { config: { logging: { level: "debug" } }, hash: "file" };
    const seed = source === "initial" ? { ...file, raw } : { config: {}, hash: "blank" };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: { "config.get": seed },
    });
    gatewayPage.execute(script);
    const { request } = gatewayPage.connect();
    await flushMockTimers();
    const saved =
      source === "initial" ? file : await request("save", source, { raw, baseHash: seed.hash });
    const status = {
      config: file.config,
      hash: saved.hash,
      configRevisionHash: "resolved",
      appliedConfigHash: "previous",
      applyFailed: true,
    };
    getGateway(gatewayPage.window).setMethodResponse("config.get", status);
    expect(await request("failed", "config.get", {})).toMatchObject({ ...status, raw });
    gatewayPage.execute(script);
    const reloaded = gatewayPage.connect();
    await flushMockTimers();
    expect(await reloaded.request("again", "config.get", {})).toMatchObject({ ...status, raw });
    const applied = {
      ...status,
      raw,
      appliedConfigHash: "resolved",
      applyFailed: false,
      runtimeConfig: file.config,
      includedPaths: ["logging.json"],
    };
    getGateway(gatewayPage.window).setMethodResponse("config.get", applied);
    expect(await reloaded.request("applied", "config.get", {})).toMatchObject(applied);
    gatewayPage.execute(script);
    const recovered = gatewayPage.connect();
    await flushMockTimers();
    expect(await recovered.request("current", "config.get", {})).toMatchObject(applied);
    const next = await recovered.request("edit", "config.set", { raw: "{}", baseHash: saved.hash });
    expect(next).toMatchObject({ ok: true, config: {} });
    gatewayPage.execute(script);
    const edited = gatewayPage.connect();
    await flushMockTimers();
    expect(await edited.request("latest", "config.get", {})).toMatchObject({
      hash: next.hash,
      raw: "{}",
      runtimeConfig: {},
      appliedConfigHash: applied.appliedConfigHash,
    });
  },
);

it.for(["config.set", "config.apply"] as const)(
  "keeps the original file writable before the first %s through a limited read",
  async (method, { gatewayPage }) => {
    const file = { exists: true, valid: true, hash: "current", raw: "{}", config: {} };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: { "config.get": file },
    });
    gatewayPage.execute(script);
    const { request, frames } = gatewayPage.connect();
    await flushMockTimers();
    const missing = { ...file, exists: false, raw: null, hash: "missing" };
    getGateway(gatewayPage.window).setMethodResponse("config.get", missing);
    expect(await request("missing", "config.get", {})).toEqual(missing);
    const view = { raw: null, parsed: null, config: {}, hash: "older" };
    getGateway(gatewayPage.window).setMethodResponse("config.get", view);
    expect(await request("limited", "config.get", {})).toEqual(view);
    await request("stale", method, { baseHash: view.hash, raw: "{}" });
    expect(frames.find((frame) => frame.id === "stale")).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    gatewayPage.execute(script);
    const reloaded = gatewayPage.connect();
    await flushMockTimers();
    expect(await reloaded.request("repeat", "config.get", {})).toEqual(view);
    const raw = JSON.stringify({ logging: { level: "debug" } });
    const saved = await reloaded.request("save", method, { raw, baseHash: file.hash });
    expect(saved).toMatchObject({ ok: true, hash: "mock-config-hash-1" });
    getGateway(gatewayPage.window).setMethodResponse("config.get", file);
    expect(await reloaded.request("full", "config.get", {})).toMatchObject({
      raw,
      hash: saved.hash,
    });
  },
);

it.for(
  ["config.set", "config.apply"].flatMap((method) =>
    ["earlier", "saved", "invalid", "missing"].map((revision) => ({ method, revision })),
  ),
)(
  "keeps the saved $method file separate from a limited view of the $revision revision",
  async ({ method, revision }, { gatewayPage }) => {
    const seed = { hash: "initial", raw: "{}", config: {} };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: { "config.get": seed },
    });
    gatewayPage.execute(script);
    const { request } = gatewayPage.connect();
    await flushMockTimers();
    const config = { logging: { level: "debug" } };
    const raw = JSON.stringify(config);
    const gateway = getGateway(gatewayPage.window);
    const file = revision === "earlier" ? seed : { ...seed, hash: "replacement" };
    gateway.setMethodResponse("config.get", file);
    const saved = await request("save", method, { raw, baseHash: file.hash });
    const hash = revision === "saved" ? saved.hash : file.hash;
    const view = {
      hash,
      raw: null,
      parsed: null,
      config: {},
      applyFailed: true,
      ...(revision === "invalid"
        ? { valid: false, exists: true, hash: "older", configRevisionHash: null }
        : {}),
      ...(revision === "missing" ? { exists: false, valid: true, hash: "absent" } : {}),
    };
    gateway.setMethodResponse("config.get", view);
    expect(await request("limited", "config.get", {})).toEqual(view);
    gateway.setMethodResponse("config.get", file);
    const full = await request("full", "config.get", {});
    expect(full).toMatchObject({ config, raw, hash: saved.hash });
    gateway.setMethodResponse("config.get", view);
    gatewayPage.execute(script);
    const reloaded = gatewayPage.connect();
    await flushMockTimers();
    expect(await reloaded.request("repeat", "config.get", {})).toEqual(view);
    getGateway(gatewayPage.window).setMethodResponse("config.get", file);
    const current = await reloaded.request("current", "config.get", {});
    expect(current).toMatchObject({ config, raw, hash: saved.hash });
    expect(current).not.toHaveProperty("applyFailed");
    expect(
      await reloaded.request("save-again", method, { raw: seed.raw, baseHash: saved.hash }),
    ).toMatchObject({ ok: true, hash: "mock-config-hash-2" });
    const replacement = { ...file, hash: "another-file" };
    getGateway(gatewayPage.window).setMethodResponse("config.get", replacement);
    expect(await reloaded.request("new", "config.get", {})).toMatchObject(replacement);
  },
);

it.for(["config.set", "config.apply"] as const)(
  "retains resolved values through %s until the authored value changes",
  async (method, { gatewayPage }) => {
    const parsed = { ui: { seamColor: "${THEME_COLOR}" } };
    const config = { ui: { seamColor: "#abcdef" } };
    const seed = {
      hash: "file",
      raw: JSON.stringify(parsed),
      parsed,
      config,
      sourceConfig: config,
      resolved: config,
      runtimeConfig: config,
    };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: { "config.get": seed },
    });
    gatewayPage.execute(script);
    const { request } = gatewayPage.connect();
    await flushMockTimers();
    const saved = await request("save", method, { raw: seed.raw, baseHash: seed.hash });
    const read = await request("saved", "config.get", {});
    expect(read).toMatchObject({ ...seed, hash: saved.hash });
    const logging = { level: "debug" };
    const raw = JSON.stringify({ ...parsed, logging });
    const next = await request("edit", method, { raw, baseHash: saved.hash });
    gatewayPage.execute(script);
    const reloaded = gatewayPage.connect();
    await flushMockTimers();
    const resolved = { ...config, logging };
    expect(await reloaded.request("reload", "config.get", {})).toMatchObject({
      raw,
      parsed: { ...parsed, logging },
      config: resolved,
      sourceConfig: resolved,
      resolved,
      runtimeConfig: resolved,
      hash: next.hash,
    });
    const replacement = { ui: { seamColor: "#123456" } };
    await reloaded.request("replace", method, {
      raw: JSON.stringify(replacement),
      baseHash: next.hash,
    });
    const after = await reloaded.request("after", "config.get", {});
    expect(after.config).toEqual(replacement);
    expect(after.sourceConfig).toEqual(replacement);
    expect(after.parsed).toEqual(replacement);
  },
);

it.for(["config.set", "config.apply"] as const)(
  "keeps the %s revision guard when a scripted read omits the file hash",
  async (method, { gatewayPage }) => {
    const seed = { raw: "{}", config: {}, hash: "file" };
    const script = createControlUiMockGatewayInitScript();
    gatewayPage.execute(script);
    getGateway(gatewayPage.window).setMethodResponse("config.get", seed);
    gatewayPage.execute(script);
    const gateway = getGateway(gatewayPage.window);
    const { request, frames } = gatewayPage.connect();
    await flushMockTimers();
    const original = await request("original", "config.get", {});
    expect(original).toMatchObject(seed);
    gateway.setMethodResponse("config.get", { sequence: [{ config: {} }] });
    gateway.setMethodResponse(method, { sequence: [{ marker: "first" }, { marker: "second" }] });
    const read = await request("read", "config.get", {});
    await request("stale", method, { baseHash: "stale", raw: "{}" });
    const receipt = await request("save", method, { baseHash: seed.hash, raw: "{}" });
    expect(frames.find((frame) => frame.id === "stale")).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    expect(read).toEqual(original);
    expect(receipt).toMatchObject({ ok: true, marker: "first", hash: "mock-config-hash-1" });
  },
);

it.for(
  ["config.set", "config.apply"].flatMap((method) =>
    ["direct", "sequence", "cases"].map((read) => ({ method, read })),
  ),
)(
  "keeps the saved file and checks $method revisions across a $read status reload",
  async ({ method, read }, { gatewayPage }) => {
    const initial = { hash: "initial", raw: "{}", config: {} };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: { "config.get": initial },
    });
    gatewayPage.execute(script);
    const client = gatewayPage.connect();
    await flushMockTimers();
    const config = { logging: { level: "debug" } };
    const raw = JSON.stringify(config);
    const saved = await client.request("save", method, { baseHash: initial.hash, raw });
    const gateway = getGateway(gatewayPage.window);
    const status = { config: {} };
    gateway.setMethodResponse(
      "config.get",
      read === "direct"
        ? { hash: saved.hash, config }
        : read === "sequence"
          ? { sequence: [status] }
          : { cases: [{ match: {}, response: status }] },
    );
    gateway.setMethodResponse(method, { sequence: [{ marker: "first" }, { marker: "second" }] });
    const before = await client.request("before", "config.get", {});
    expect(before).toMatchObject({ raw, config, hash: "mock-config-hash-1" });

    gatewayPage.execute(script);
    const { request, frames } = gatewayPage.connect();
    await flushMockTimers();
    expect(await request("after", "config.get", {})).toEqual(before);
    await request("stale", method, { baseHash: initial.hash, raw: "{}" });
    expect(frames.find((frame) => frame.id === "stale")).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    expect(await request("retry", method, { baseHash: saved.hash, raw: "{}" })).toMatchObject({
      ok: true,
      marker: "first",
      hash: "mock-config-hash-2",
    });
  },
);

it.for(
  ["config.patch", "config.set", "config.apply"].flatMap((method) =>
    (["miss", "status", "projection", "echo", "file"] as const).map((read) => ({ method, read })),
  ),
)(
  "keeps a parsed fixture's $method save through a scripted $read until a replacement",
  async ({ method, read }, { gatewayPage }) => {
    const initial = { hash: "initial", config: {} };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: { "config.get": initial },
    });
    gatewayPage.execute(script);
    const client = gatewayPage.connect();
    await flushMockTimers();
    const patch = method === "config.patch";
    const config = patch
      ? { ui: { prefs: { themeMode: "dark" } } }
      : { logging: { level: "debug" } };
    const raw = JSON.stringify(config);
    const saved = await client.request(
      "save",
      method,
      patch ? { raw } : { raw, baseHash: initial.hash },
    );
    const committed = await client.request("saved", "config.get", {});
    expect(committed).toMatchObject({ config, hash: saved.hash });
    const replacement = { config: { logging: { level: "info" } }, hash: "external" };
    const responses = {
      miss: {},
      status: { config: {} },
      projection: { config, sourceConfig: config, appliedConfigHash: saved.hash },
      echo: committed,
      file: { hash: saved.hash, raw },
    };
    const reads = {
      cases: [
        { match: { probe: true }, response: responses[read] },
        { match: { info: true }, response: { hash: saved.hash, config } },
        { match: { replace: true }, response: replacement },
      ],
    };
    getGateway(gatewayPage.window).setMethodResponse("config.get", reads);
    const params = read === "miss" ? {} : { probe: true };
    expect(await client.request("match", "config.get", params)).toEqual(committed);
    expect(await client.request("ordinary", "config.get", {})).toEqual(committed);
    gatewayPage.execute(script);
    const { request } = gatewayPage.connect();
    await flushMockTimers();
    expect(await request("after-reload", "config.get", {})).toEqual(committed);
    expect(await request("reload", "config.get", params)).toEqual(committed);
    expect(await request("ordinary", "config.get", {})).toEqual(committed);
    expect(await request("info", "config.get", { info: true })).toEqual(committed);
    const edited = await request("edit", "config.set", { raw: "{}", baseHash: saved.hash });
    const latest = await request("latest", "config.get", {});
    expect(latest).toMatchObject({ hash: edited.hash, config: {} });
    expect(await request("repeat", "config.get", params)).toEqual(latest);
    gatewayPage.execute(script);
    const restored = gatewayPage.connect();
    await flushMockTimers();
    expect(await restored.request("again", "config.get", params)).toEqual(latest);
    expect(await restored.request("status", "config.get", { info: true })).toEqual(latest);
    expect(await restored.request("next", "config.get", { replace: true })).toEqual(replacement);
    expect(await restored.request("old", "config.get", { info: true })).toEqual(replacement);
    const changed = { logging: { level: "warn" } };
    const write = await restored.request("write", "config.set", {
      baseHash: replacement.hash,
      raw: JSON.stringify(changed),
    });
    expect(write).toMatchObject({ hash: "mock-config-hash-3", config: changed });
    gatewayPage.execute(script);
    const latestClient = gatewayPage.connect();
    await flushMockTimers();
    const current = { hash: write.hash, config: changed };
    expect(await latestClient.request("info", "config.get", { info: true })).toMatchObject(current);
    expect(await latestClient.request("confirm", "config.get", params)).toMatchObject(current);
    getGateway(gatewayPage.window).setMethodResponse("config.get", reads);
    expect(await latestClient.request("same", "config.get", { info: true })).toMatchObject(current);
  },
);

it("rejects a stale full save after patching a scripted revision", async ({ gatewayPage }) => {
  const file = { hash: "mock-config-hash-1", raw: "{}", config: {} };
  const script = createControlUiMockGatewayInitScript({
    methodResponses: { "config.get": { cases: [{ match: { probe: true }, response: file }] } },
  });
  gatewayPage.execute(script);
  const { request, frames } = gatewayPage.connect();
  await flushMockTimers();
  const before = await request("before", "config.get", { probe: true });
  expect(before).toMatchObject(file);
  const config = { ui: { prefs: { theme: "claw" } } };
  const saved = await request("theme", "config.patch", { raw: JSON.stringify(config) });
  await request("stale", "config.set", { baseHash: before.hash, raw: before.raw });
  expect(frames.find((frame) => frame.id === "stale")).toMatchObject({
    ok: false,
    error: { code: "INVALID_REQUEST" },
  });
  expect(saved).toMatchObject({ ok: true, config, hash: "mock-config-hash-2" });
  gatewayPage.execute(script);
  const restored = gatewayPage.connect();
  await flushMockTimers();
  expect(await restored.request("read", "config.get", { probe: true })).toMatchObject({
    config,
    hash: saved.hash,
    appliedConfigHash: saved.hash,
  });
});

it("keeps a full save pending past both scripted status labels", async ({ gatewayPage }) => {
  const file = {
    hash: "file",
    config: {},
    configRevisionHash: "mock-config-hash-2",
    appliedConfigHash: "mock-config-hash-1",
  };
  const script = createControlUiMockGatewayInitScript({ methodResponses: { "config.get": file } });
  gatewayPage.execute(script);
  const { request } = gatewayPage.connect();
  await flushMockTimers();
  const config = { logging: { level: "debug" } };
  const raw = JSON.stringify(config);
  const saved = await request("save", "config.set", { baseHash: file.hash, raw });
  expect(saved).toMatchObject({ ok: true, config, hash: "mock-config-hash-3" });
  gatewayPage.execute(script);
  const restored = gatewayPage.connect();
  await flushMockTimers();
  expect(await restored.request("pending", "config.get", {})).toMatchObject({
    hash: saved.hash,
    configRevisionHash: saved.hash,
    appliedConfigHash: file.appliedConfigHash,
    config,
  });
  expect(
    await restored.request("apply", "config.apply", { baseHash: saved.hash, raw }),
  ).toMatchObject({
    ok: true,
    hash: "mock-config-hash-4",
  });
});

it.for(["success", "persisted", "rollback", "disconnected"] as const)(
  "reserves only delivered config revisions across reload for %s",
  async (outcome, { gatewayPage }) => {
    const file = { hash: "initial", config: {} };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: { "config.get": file },
    });
    gatewayPage.execute(script);
    const { frames, send } = gatewayPage.connect();
    await flushMockTimers();
    const gateway = getGateway(gatewayPage.window);
    const config = { ui: { prefs: { theme: "claw" } } };
    const receipt = { hash: "mock-config-hash-1", config };
    const method = outcome === "disconnected" ? "config.get" : "config.apply";
    gateway.deferNext(method);
    const params =
      method === "config.get" ? {} : { baseHash: file.hash, raw: JSON.stringify(config) };
    send("held", method, params);
    await flushMockTimers();
    if (outcome === "disconnected") {
      gateway.closeLatest();
      gateway.resolveDeferred(method, receipt);
      expect(frames.some((frame) => frame.id === "held")).toBe(false);
    } else if (outcome === "success") {
      gateway.resolveDeferred(method, { ok: true, ...receipt });
      expect(frames.find((frame) => frame.id === "held")).toMatchObject({
        ok: true,
        payload: receipt,
      });
    } else {
      const details = {
        persistedConfig: receipt,
        ...(outcome === "rollback" ? { publication: "partial", rollbackStatus: "restored" } : {}),
      };
      gateway.rejectDeferred(method, { code: "UNAVAILABLE", message: "Apply failed", details });
      expect(frames.find((frame) => frame.id === "held")).toMatchObject({
        ok: false,
        error: { code: "UNAVAILABLE", details },
      });
    }
    gatewayPage.execute(script);
    const restored = gatewayPage.connect();
    await flushMockTimers();
    expect(await restored.request("file", "config.get", {})).toEqual(file);
    const saved = await restored.request("save", "config.set", {
      baseHash: file.hash,
      raw: '{"logging":{"level":"debug"}}',
    });
    const reserved = outcome === "success" || outcome === "persisted";
    expect(saved).toMatchObject({
      hash: reserved ? "mock-config-hash-2" : "mock-config-hash-1",
      config: { logging: { level: "debug" } },
    });
  },
);

it("leaves a scripted file available when a deferred read loses its socket", async ({
  gatewayPage,
}) => {
  const file = { hash: "initial", config: {} };
  const replacement = { hash: "mock-config-hash-9", config: { logging: { level: "debug" } } };
  gatewayPage.execute(
    createControlUiMockGatewayInitScript({
      methodResponses: {
        "config.get": { sequence: [file, replacement, { hash: "last", config: {} }] },
      },
    }),
  );
  const gateway = getGateway(gatewayPage.window);
  const first = gatewayPage.connect();
  await flushMockTimers();
  expect(await first.request("load", "config.get", {})).toEqual(file);
  gateway.deferNext("config.get");
  first.send("lost", "config.get", {});
  await flushMockTimers();
  gateway.closeLatest();
  gateway.resolveDeferred("config.get");
  expect(first.frames.some((frame) => frame.id === "lost")).toBe(false);
  const next = gatewayPage.connect();
  await flushMockTimers();
  const config = { ui: { prefs: { theme: "claw" } } };
  expect(await next.request("save", "config.patch", { raw: JSON.stringify(config) })).toMatchObject(
    {
      hash: "mock-config-hash-1",
      config,
    },
  );
  expect(await next.request("selected", "config.get", {})).toMatchObject(replacement);
});

it.for(["cases", "sequence"] as const)(
  "keeps edits when the startup script replays a saved reply from %s",
  async (mode, { gatewayPage }) => {
    const initial = { hash: "initial", config: {} };
    const config = { logging: { level: "debug" } };
    const raw = JSON.stringify(config);
    const echo = { hash: "mock-config-hash-1", raw, config };
    const startup = (reply: typeof echo) =>
      createControlUiMockGatewayInitScript({
        methodResponses: {
          "config.get":
            mode === "sequence"
              ? { sequence: [initial, reply] }
              : {
                  cases: [
                    { match: { first: true }, response: initial },
                    { match: { probe: true }, response: reply },
                  ],
                },
        },
      });
    const script = startup(echo);
    gatewayPage.execute(script);
    const { request } = gatewayPage.connect();
    await flushMockTimers();
    await request("first", "config.get", { first: true });
    const saved = await request("save", "config.set", { baseHash: initial.hash, raw });
    expect(saved.hash).toBe(echo.hash);
    expect(await request("probe", "config.get", { probe: true })).toMatchObject(echo);
    const edit = { logging: { level: "warn" } };
    const next = await request("edit", "config.set", {
      baseHash: saved.hash,
      raw: JSON.stringify(edit),
    });
    expect(next).toMatchObject({ hash: "mock-config-hash-2", config: edit });
    const replacement = { ...echo, hash: "external" };
    for (const [input, expected] of [
      [script, { hash: next.hash, config: edit }],
      [startup(replacement), replacement],
    ] as const) {
      gatewayPage.execute(input);
      const client = gatewayPage.connect();
      await flushMockTimers();
      await client.request("first", "config.get", { first: true });
      expect(await client.request("again", "config.get", { probe: true })).toMatchObject(expected);
      expect(await client.request("repeat", "config.get", { probe: true })).toMatchObject(expected);
    }
  },
);

it.for(["cases", "sequence"] as const)(
  "lets an unused entry in %s select the same file as a confirmed read",
  async (mode, { gatewayPage }) => {
    const initial = { hash: "initial", config: {} };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: { "config.get": initial },
    });
    gatewayPage.execute(script);
    const { request } = gatewayPage.connect();
    await flushMockTimers();
    const config = { logging: { level: "debug" } };
    const raw = JSON.stringify(config);
    const saved = await request("save", "config.set", { baseHash: initial.hash, raw });
    const reply = { hash: saved.hash, raw, config };
    getGateway(gatewayPage.window).setMethodResponse(
      "config.get",
      mode === "sequence"
        ? { sequence: [reply, reply] }
        : {
            cases: [
              { match: { restore: true }, response: reply },
              { match: { confirm: true }, response: reply },
            ],
          },
    );
    expect(await request("confirm", "config.get", { confirm: true })).toMatchObject(reply);
    const edit = { logging: { level: "warn" } };
    const next = await request("edit", "config.set", {
      baseHash: reply.hash,
      raw: JSON.stringify(edit),
    });
    gatewayPage.execute(script);
    const client = gatewayPage.connect();
    await flushMockTimers();
    expect(await client.request("replay", "config.get", { confirm: true })).toMatchObject({
      hash: next.hash,
      config: edit,
    });
    expect(await client.request("restore", "config.get", { restore: true })).toMatchObject(reply);
    expect(
      await client.request("write", "config.set", { baseHash: reply.hash, raw: "{}" }),
    ).toMatchObject({
      ok: true,
      config: {},
    });
  },
);

it.for(["config.patch", "config.set", "config.apply"] as const)(
  "refreshes the defaults of the same saved file after %s",
  async (method, { gatewayPage }) => {
    const initial = { hash: "initial", config: {} };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: { "config.get": initial },
    });
    gatewayPage.execute(script);
    const { request } = gatewayPage.connect();
    await flushMockTimers();
    const patch = method === "config.patch";
    const config = patch
      ? { ui: { prefs: { themeMode: "dark" } } }
      : { logging: { level: "debug" } };
    const raw = JSON.stringify(config);
    const saved = await request("save", method, patch ? { raw } : { raw, baseHash: initial.hash });
    const defaults = { models: { mode: "merge" } };
    const effective = { ...config, ...defaults };
    const refreshed = { hash: saved.hash, raw, config: effective };
    getGateway(gatewayPage.window).setMethodResponse("config.get", {
      cases: [{ match: { probe: true }, response: refreshed }],
    });
    expect(await request("match", "config.get", { probe: true })).toMatchObject(refreshed);
    expect(await request("ordinary", "config.get", {})).toMatchObject(refreshed);
    gatewayPage.execute(script);
    const client = gatewayPage.connect();
    await flushMockTimers();
    expect(await client.request("reload", "config.get", {})).toMatchObject(refreshed);
    const next = await client.request("edit", "config.set", { raw: "{}", baseHash: saved.hash });
    expect(next.config).toEqual({});
    expect(await client.request("again", "config.get", { probe: true })).toMatchObject({
      hash: next.hash,
      raw: "{}",
      sourceConfig: {},
      config: defaults,
    });
  },
);

it.for(["removed override", "separate runtime"] as const)(
  "preserves a refreshed default across the next preference change (%s)",
  async (mode, { gatewayPage }) => {
    const reset = mode === "removed override";
    const config = reset ? { ui: { prefs: { chatShowThinking: false } } } : {};
    const extra = reset ? {} : { logging: { level: "info" } };
    const file = {
      hash: "start",
      raw: JSON.stringify(config),
      config,
      runtimeConfig: { ...config, ...extra },
    };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: { "config.get": file },
    });
    gatewayPage.execute(script);
    const { request } = gatewayPage.connect();
    await flushMockTimers();
    const prefs = reset ? { chatShowThinking: null } : { themeMode: "light" };
    await request("save", "config.patch", { raw: JSON.stringify({ ui: { prefs } }) });
    const saved = await request("read", "config.get", {});
    const defaults = { chatShowThinking: true };
    const effective = { ui: { prefs: reset ? defaults : { ...defaults, themeMode: "light" } } };
    const refreshed = { ...saved, config: effective, runtimeConfig: { ...effective, ...extra } };
    getGateway(gatewayPage.window).setMethodResponse("config.get", refreshed);
    expect(await request("refreshed", "config.get", {})).toMatchObject(refreshed);
    gatewayPage.execute(script);
    const client = gatewayPage.connect();
    await flushMockTimers();
    const ui = { prefs: { themeMode: "dark" } };
    const raw = JSON.stringify({ ui });
    const next = await client.request("edit", "config.patch", { raw });
    const display = { ui: { prefs: { ...defaults, ...ui.prefs } } };
    expect(await client.request("after", "config.get", {})).toMatchObject({
      hash: next.hash,
      raw,
      config: display,
      runtimeConfig: { ...display, ...extra },
    });
  },
);

it("restores updated validation before the first write to the same raw file", async ({
  gatewayPage,
}) => {
  const script = createControlUiMockGatewayInitScript({
    methodResponses: { "config.get": { hash: "previous", config: {} } },
  });
  const file = { hash: "file", raw: "{}", config: {}, valid: true, issues: [] };
  const invalid = {
    ...file,
    valid: false,
    issues: [{ path: "logging.level", message: "Unsupported level" }],
  };
  gatewayPage.execute(script);
  const gateway = getGateway(gatewayPage.window);
  gateway.setMethodResponse("config.get", file);
  gateway.setMethodResponse("config.get", invalid);
  const raw = JSON.stringify({ ui: { prefs: { themeMode: "dark" } } });
  for (const phase of ["live", "reload"]) {
    if (phase === "reload") {
      gatewayPage.execute(script);
    }
    const { request, frames } = gatewayPage.connect();
    await flushMockTimers();
    expect(await request("read", "config.get", {})).toMatchObject(invalid);
    await request("patch", "config.patch", { raw });
    expect(frames.find((frame) => frame.id === "patch")).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
  }
  getGateway(gatewayPage.window).setMethodResponse("config.get", file);
  gatewayPage.execute(script);
  const repaired = gatewayPage.connect();
  await flushMockTimers();
  expect(await repaired.request("valid", "config.get", {})).toMatchObject(file);
  expect(await repaired.request("retry", "config.patch", { raw })).toMatchObject({
    ok: true,
    hash: "mock-config-hash-1",
  });
});

it.for(["direct", "scripted"] as const)(
  "honors a %s validation change on a saved file",
  async (mode, { gatewayPage }) => {
    const file = { hash: "initial", raw: "{}", config: {} };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: { "config.get": file },
    });
    gatewayPage.execute(script);
    const { request, frames } = gatewayPage.connect();
    await flushMockTimers();
    const raw = "{ logging: { level: 'debug' } }";
    const saved = await request("save", "config.set", { raw, baseHash: file.hash });
    const invalid = {
      ...(await request("read", "config.get", {})),
      configRevisionHash: null,
      valid: false,
      issues: [{ path: "logging.level", message: "Unsupported level" }],
    };
    getGateway(gatewayPage.window).setMethodResponse(
      "config.get",
      mode === "direct" ? invalid : { sequence: [invalid] },
    );
    expect(await request("invalid", "config.get", {})).toMatchObject(invalid);
    await request("patch", "config.patch", {
      raw: JSON.stringify({ ui: { prefs: { themeMode: "dark" } } }),
    });
    expect(frames.find((frame) => frame.id === "patch")).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    const repaired = await request("repair", "config.set", { baseHash: saved.hash, raw: "{}" });
    expect(await request("current", "config.get", {})).toMatchObject({
      hash: repaired.hash,
      valid: true,
      issues: [],
    });
  },
);

it("keeps unmatched config reads independent of the last matched case", async ({ gatewayPage }) => {
  const file = { raw: "{}", hash: "file", config: {} };
  const reads = { cases: [{ match: { probe: true }, response: file }] };
  gatewayPage.execute(
    createControlUiMockGatewayInitScript({ methodResponses: { "config.get": reads } }),
  );
  const { request } = gatewayPage.connect();
  await flushMockTimers();
  expect(await request("match", "config.get", { probe: true })).toEqual(file);
  expect(await request("miss", "config.get", {})).toEqual({});
  expect(await request("rematch", "config.get", { probe: true })).toEqual(file);
});

it("restores the startup text after a matched case reuses its revision label", async ({
  gatewayPage,
}) => {
  const initial = { hash: "file", raw: "{}" };
  gatewayPage.execute(
    createControlUiMockGatewayInitScript({ methodResponses: { "config.get": initial } }),
  );
  const { request } = gatewayPage.connect();
  await flushMockTimers();
  const other = { ...initial, raw: "{ logging: { level: 'debug' } }" };
  getGateway(gatewayPage.window).setMethodResponse("config.get", {
    cases: [{ match: { probe: true }, response: other }],
  });
  expect(await request("match", "config.get", { probe: true })).toMatchObject(other);
  expect(await request("miss", "config.get", {})).toMatchObject(initial);
  const edit = { ui: { prefs: { themeMode: "dark" } } };
  const saved = await request("edit", "config.patch", { raw: JSON.stringify(edit) });
  expect(saved.config).toEqual(edit);
});

it.for(["config.set", "config.apply"] as const)(
  "uses the startup file for %s after a scripted read misses",
  async (method, { gatewayPage }) => {
    const initial = { raw: "{}", hash: "initial", config: {} };
    const file = { ...initial, hash: "matched" };
    const reads = { cases: [{ match: { probe: true }, response: file }] };
    gatewayPage.execute(
      createControlUiMockGatewayInitScript({
        methodResponses: { "config.get": initial },
      }),
    );
    const { request, frames } = gatewayPage.connect();
    await flushMockTimers();
    const gateway = getGateway(gatewayPage.window);
    gateway.setMethodResponse("config.get", reads);
    expect(await request("match", "config.get", { probe: true })).toMatchObject(file);
    expect(await request("miss", "config.get", {})).toMatchObject(initial);
    gateway.setMethodResponse(method, { sequence: [{ marker: "first" }, { marker: "second" }] });
    await request("stale", method, { baseHash: file.hash, raw: "{}" });
    expect(frames.find((frame) => frame.id === "stale")).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    const saved = await request("current", method, { baseHash: initial.hash, raw: "{}" });
    expect(saved).toMatchObject({ ok: true, marker: "first", hash: "mock-config-hash-1" });
    expect(await request("repeat", "config.get", {})).toMatchObject({ hash: saved.hash });
  },
);

it.for(
  ["config.set", "config.apply"].flatMap((method) =>
    ["sequence", "parsed", "absent", "direct"].map((start) => ({ method, start })),
  ),
)(
  "keeps scripted $method replies when a read selects a raw file ($start fixture)",
  async ({ method, start }, { gatewayPage }) => {
    const initial = { raw: "{}", hash: "initial", config: {} };
    const reads = { sequence: [initial] };
    const seed = start === "sequence" ? reads : { config: {}, hash: "previous" };
    const first = { ok: true, hash: "scripted" };
    const second = { ok: true, hash: "next" };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: {
        ...(start === "absent" ? {} : { "config.get": seed }),
        [method]: {
          cases: [
            { match: { baseHash: initial.hash }, response: first },
            { match: { baseHash: first.hash }, response: second },
          ],
        },
      },
    });
    gatewayPage.execute(script);
    const { request } = gatewayPage.connect();
    await flushMockTimers();
    if (start !== "sequence") {
      getGateway(gatewayPage.window).setMethodResponse(
        "config.get",
        start === "direct" ? initial : reads,
      );
    }
    const expected =
      start === "direct"
        ? { ...initial, configRevisionHash: initial.hash, appliedConfigHash: initial.hash }
        : initial;
    expect(await request("before", "config.get", {})).toEqual(expected);
    expect(await request("one", method, { baseHash: initial.hash, raw: "{}" })).toEqual(first);
    expect(await request("two", method, { baseHash: first.hash, raw: "{}" })).toEqual(second);
    expect(await request("after", "config.get", {})).toEqual(expected);
    gatewayPage.execute(script);
    const reloaded = gatewayPage.connect();
    await flushMockTimers();
    expect(await reloaded.request("again", method, { baseHash: first.hash, raw: "{}" })).toEqual(
      second,
    );
    expect(await reloaded.request("read", "config.get", {})).toEqual(expected);
  },
);

it.for(["config.set", "config.apply"] as const)(
  "uses each scripted file revision for %s and retains edits after the last reply",
  async (method, { gatewayPage }) => {
    const seed = { hash: "seed", raw: "{}", config: {} };
    const first = { ...seed, hash: "first" };
    const second = { ...seed, hash: "second" };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: { "config.get": seed },
    });
    gatewayPage.execute(script);
    const { request } = gatewayPage.connect();
    await flushMockTimers();
    const gateway = getGateway(gatewayPage.window);
    gateway.setMethodResponse("config.get", { sequence: [first, second] });
    const config = { logging: { level: "debug" } };
    const raw = JSON.stringify(config);
    for (const entry of [first, second]) {
      expect(await request(entry.hash, "config.get", {})).toMatchObject({
        ...entry,
        configRevisionHash: entry.hash,
        appliedConfigHash: entry.hash,
      });
      const saved = await request(`save-${entry.hash}`, method, { baseHash: entry.hash, raw });
      expect(saved).toMatchObject({ ok: true, config });
    }
    expect(await request("latest", "config.get", {})).toMatchObject({
      config,
      raw,
      hash: "mock-config-hash-2",
    });
    gatewayPage.execute(script);
    const reloaded = gatewayPage.connect();
    await flushMockTimers();
    expect(await reloaded.request("restart", "config.get", {})).toEqual(first);
    expect(await reloaded.request("resave", method, { baseHash: first.hash, raw })).toMatchObject({
      ok: true,
      config,
      hash: "mock-config-hash-3",
    });
  },
);

it("merges preferences into the selected parsed file and preserves its withheld text", async ({
  gatewayPage,
}) => {
  gatewayPage.execute(
    createControlUiMockGatewayInitScript({
      methodResponses: { "config.get": { raw: "{}", hash: "previous" } },
    }),
  );
  const { request } = gatewayPage.connect();
  await flushMockTimers();
  const config = { logging: { level: "info" } };
  const selected = { config, parsed: config, raw: null, hash: "current" };
  getGateway(gatewayPage.window).setMethodResponse("config.get", {
    cases: [{ match: {}, response: selected }],
  });
  expect(await request("read", "config.get", {})).toEqual(selected);
  const patch = { ui: { prefs: { themeMode: "dark" } } };
  const saved = await request("save", "config.patch", { raw: JSON.stringify(patch) });
  const expected = { ...config, ...patch };
  expect(saved).toMatchObject({ ok: true, config: expected });
  const current = {
    raw: null,
    config: expected,
    parsed: expected,
    hash: saved.hash,
  };
  expect(await request("again", "config.get", {})).toMatchObject(current);
  const gateway = getGateway(gatewayPage.window);
  const limited = { config: {}, hash: saved.hash, parsed: null, raw: null };
  gateway.setMethodResponse("config.get", limited);
  expect(await request("limited", "config.get", {})).toEqual(limited);
  gateway.setMethodResponse("config.get", selected);
  expect(await request("restored", "config.get", {})).toMatchObject(current);
});

it.for(["config.set", "config.apply"] as const)(
  "uses a parsed replacement as the base for %s after a preference save",
  async (method, { gatewayPage }) => {
    const script = createControlUiMockGatewayInitScript();
    gatewayPage.execute(script);
    const { request, frames } = gatewayPage.connect();
    await flushMockTimers();
    const raw = JSON.stringify({ ui: { prefs: { themeMode: "dark" } } });
    const previous = await request("save", "config.patch", { raw });
    const replacement = { config: { logging: { level: "info" } }, hash: "external" };
    getGateway(gatewayPage.window).setMethodResponse("config.get", replacement);
    expect(await request("latest", "config.get", {})).toEqual(replacement);

    await request("stale", method, { baseHash: previous.hash, raw: "{}" });
    expect(frames.find((frame) => frame.id === "stale")).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    expect(await request("unchanged", "config.get", {})).toEqual(replacement);
    const scripted = { ok: true, hash: "scripted", config: replacement.config };
    const followUp = { ok: true, hash: "next", config: {} };
    const scriptedRaw = JSON.stringify(replacement.config);
    getGateway(gatewayPage.window).setMethodResponse(method, {
      cases: [
        { match: { raw: scriptedRaw }, response: scripted },
        { match: { baseHash: scripted.hash }, response: followUp },
      ],
    });
    expect(
      await request("custom", method, { baseHash: replacement.hash, raw: scriptedRaw }),
    ).toEqual(scripted);
    expect(await request("follow-up", method, { baseHash: scripted.hash, raw: "{}" })).toEqual(
      followUp,
    );
    expect(await request("after-custom", "config.get", {})).toEqual(replacement);
    const saved = await request("write", method, { baseHash: replacement.hash, raw: "{}" });
    expect(saved).toEqual({ ok: true, config: {}, hash: "mock-config-hash-2" });
    gatewayPage.execute(script);
    const reloaded = gatewayPage.connect();
    await flushMockTimers();
    const read = await reloaded.request("reload", "config.get", {});
    expect(read.config).toEqual({});
    expect(read).toMatchObject({
      raw: "{}",
      hash: saved.hash,
      configRevisionHash: saved.hash,
      appliedConfigHash: method === "config.set" ? replacement.hash : saved.hash,
    });
  },
);

it.for(["config.set", "config.apply"] as const)(
  "keeps parsed %s replies in control after a preference save and reload",
  async (method, { gatewayPage }) => {
    const first = { ok: true, hash: "scripted", config: {} };
    const second = { ok: true, hash: "next", config: { logging: { level: "info" } } };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: {
        "config.get": { config: {}, hash: "original" },
        [method]: {
          cases: [
            { match: { raw: "{}" }, response: first },
            { match: { baseHash: first.hash }, response: second },
          ],
        },
      },
    });
    gatewayPage.execute(script);
    const client = gatewayPage.connect();
    await flushMockTimers();
    const config = { ui: { prefs: { themeMode: "dark" } } };
    const saved = await client.request("theme", "config.patch", { raw: JSON.stringify(config) });
    gatewayPage.execute(script);
    const { request, frames } = gatewayPage.connect();
    await flushMockTimers();
    const current = await request("before", "config.get", {});
    expect(current).toMatchObject({ config, hash: saved.hash });
    expect(await request("custom", method, { baseHash: current.hash, raw: "{}" })).toEqual(first);
    const raw = JSON.stringify(second.config);
    expect(await request("follow", method, { baseHash: first.hash, raw })).toEqual(second);
    await request("stale", method, { baseHash: "original", raw });
    expect(frames.find((frame) => frame.id === "stale")).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    expect(await request("after", "config.get", {})).toEqual(current);
    expect(await request("default", method, { baseHash: current.hash, raw })).toEqual({
      ok: true,
      hash: "mock-config-hash-2",
      config: second.config,
    });
  },
);

it.for(["unversioned", "versioned"] as const)(
  "refreshes an unchanged preference from %s parsed settings",
  async (kind, { gatewayPage }) => {
    const config = { ui: { prefs: { themeMode: "dark" } } };
    const replacement = { config, hash: "external" };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: { "config.get": { config } },
    });
    gatewayPage.execute(script);
    const { request } = gatewayPage.connect();
    await flushMockTimers();
    if (kind === "versioned") {
      getGateway(gatewayPage.window).setMethodResponse("config.get", replacement);
    }
    const repeat = await request("repeat", "config.patch", { raw: JSON.stringify(config) });
    expect(repeat).toEqual({ ok: true, noop: true, changedPaths: [], config });
    const read = await request("refresh", "config.get", {});
    if (kind === "versioned") {
      expect(read).toEqual(replacement);
    } else {
      expect(read).toMatchObject({ config, hash: "mock-config-hash-0" });
    }
    gatewayPage.execute(script);
    const reloaded = gatewayPage.connect();
    await flushMockTimers();
    expect(await reloaded.request("after", "config.get", {})).toEqual(read);
    expect(
      await reloaded.request("save", "config.set", { baseHash: read.hash, raw: "{}" }),
    ).toMatchObject({ ok: true, hash: "mock-config-hash-1" });
  },
);

it.for([{ appliedConfigHash: "running" }, { appliedConfigHash: null }])(
  "keeps a full save pending through a preference change with applied revision $appliedConfigHash",
  async ({ appliedConfigHash }, { gatewayPage }) => {
    const config = { gateway: { port: 18789, reload: { mode: "off" } } };
    const snapshot = {
      config,
      raw: JSON.stringify(config),
      hash: "file",
      configRevisionHash: "running",
      appliedConfigHash,
      ...(appliedConfigHash === null ? { applyFailed: true } : {}),
    };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: { "config.get": snapshot },
    });
    gatewayPage.execute(script);
    const { request } = gatewayPage.connect();
    await flushMockTimers();
    const gateway = { ...config.gateway, port: 18790 };
    const saved = await request("port", "config.set", {
      baseHash: snapshot.hash,
      raw: JSON.stringify({ gateway }),
    });
    const ui = { prefs: { themeMode: "dark" } };
    const patch = { raw: JSON.stringify({ ui }) };
    const edited = await request("theme", "config.patch", patch);
    expect(saved).toMatchObject({ ok: true, hash: "mock-config-hash-1" });
    expect(edited).toMatchObject({ ok: true, hash: "mock-config-hash-2" });
    expect(edited.config).toEqual({ gateway, ui });
    gatewayPage.execute(script);
    const reloaded = gatewayPage.connect();
    await flushMockTimers();
    const pending = await reloaded.request("pending", "config.get", {});
    expect(pending).toMatchObject({
      config: edited.config,
      hash: edited.hash,
      configRevisionHash: edited.hash,
      appliedConfigHash,
    });
    expect(pending).not.toHaveProperty("applyFailed");
    expect(await reloaded.request("repeat", "config.patch", patch)).toMatchObject({ noop: true });
    expect(await reloaded.request("after", "config.get", {})).toEqual(pending);
    const applied = await reloaded.request("apply", "config.apply", {
      baseHash: pending.hash,
      raw: pending.raw,
    });
    expect(await reloaded.request("current", "config.get", {})).toMatchObject({
      config: edited.config,
      configRevisionHash: applied.hash,
      appliedConfigHash: applied.hash,
    });
  },
);

it("projects replaced preferences without losing runtime defaults", async ({ gatewayPage }) => {
  const defaults = { models: { mode: "merge" }, ui: { prefs: { chatShowThinking: true } } };
  const snapshot = { config: defaults, sourceConfig: {}, runtimeConfig: defaults };
  const script = createControlUiMockGatewayInitScript({
    methodResponses: { "config.get": snapshot },
  });
  gatewayPage.execute(script);
  const { request } = gatewayPage.connect();
  await flushMockTimers();
  const saved = await request("save", "config.patch", {
    raw: JSON.stringify({ ui: { prefs: { themeMode: "dark" } } }),
  });
  const replacement = { ui: { prefs: { themeMode: "light" } } };
  const updated = await request("update", "config.set", {
    baseHash: saved.hash,
    raw: JSON.stringify(replacement),
  });
  expect(updated).toEqual({ ok: true, hash: "mock-config-hash-2", config: replacement });
  const effective = {
    ...defaults,
    ui: { prefs: { ...defaults.ui.prefs, themeMode: "light" } },
  };
  const pending = await request("pending", "config.get", {});
  expect(pending.config).toEqual(effective);
  expect(pending.runtimeConfig).toEqual(effective);
  expect(pending.appliedConfigHash).toBe(saved.hash);
  const applied = await request("apply", "config.apply", { baseHash: updated.hash, raw: "{}" });
  expect(applied).toEqual({ ok: true, hash: "mock-config-hash-3", config: {} });
  gatewayPage.execute(script);
  const reloaded = gatewayPage.connect();
  await flushMockTimers();
  const refreshed = await reloaded.request("applied", "config.get", {});
  expect(refreshed.config).toEqual(defaults);
  expect(refreshed.runtimeConfig).toEqual(defaults);
  expect(refreshed.sourceConfig).toEqual({});
  expect(refreshed.appliedConfigHash).toBe(applied.hash);

  const change = (chatShowThinking: boolean | null) =>
    JSON.stringify({ ui: { prefs: { chatShowThinking } } });
  const disabled = await reloaded.request("disable", "config.patch", { raw: change(false) });
  expect(disabled.config).toEqual({ ui: { prefs: { chatShowThinking: false } } });
  gatewayPage.execute(script);
  const resumed = gatewayPage.connect();
  await flushMockTimers();
  const reset = await resumed.request("reset", "config.patch", { raw: change(null) });
  expect(reset.config).toEqual({ ui: { prefs: {} } });
  const restored = await resumed.request("restored", "config.get", {});
  expect(restored.config).toEqual(defaults);
  expect(restored.runtimeConfig).toEqual(defaults);
  expect(restored.sourceConfig).toEqual(reset.config);
});

it("saves and resets an explicit default when the fixture withholds raw text", async ({
  gatewayPage,
}) => {
  const config = { ui: { prefs: { chatShowThinking: true } } };
  const script = createControlUiMockGatewayInitScript({
    methodResponses: { "config.get": { raw: null, parsed: {}, config } },
  });
  gatewayPage.execute(script);
  const { request } = gatewayPage.connect();
  await flushMockTimers();
  const patch = { raw: JSON.stringify(config) };
  const saved = await request("save", "config.patch", patch);
  expect(saved).toEqual({ ok: true, config, hash: "mock-config-hash-1" });
  gatewayPage.execute(script);
  const reloaded = gatewayPage.connect();
  await flushMockTimers();
  expect(await reloaded.request("read", "config.get", {})).toMatchObject({
    raw: null,
    parsed: config,
    hash: saved.hash,
  });
  expect(await reloaded.request("repeat", "config.patch", patch)).toMatchObject({ noop: true });
  const reset = await reloaded.request("reset", "config.patch", {
    raw: JSON.stringify({ ui: { prefs: { chatShowThinking: null } } }),
  });
  expect(reset.hash).toBe("mock-config-hash-2");
  const latest = await reloaded.request("latest", "config.get", {});
  expect(latest.raw).toBeNull();
  expect(latest.parsed).toEqual({ ui: { prefs: {} } });
  expect(latest.config).toEqual(config);
});

it("keeps separate raw and applied revisions after an unchanged preference", async ({
  gatewayPage,
}) => {
  const config = { ui: { prefs: { themeMode: "dark" } } };
  const snapshot = {
    config,
    valid: true,
    raw: null,
    parsed: null,
    hash: "file",
    configRevisionHash: "resolved",
    appliedConfigHash: "resolved",
  };
  const script = createControlUiMockGatewayInitScript({
    methodResponses: { "config.get": snapshot },
  });
  gatewayPage.execute(script);
  const { request } = gatewayPage.connect();
  await flushMockTimers();
  expect(await request("repeat", "config.patch", { raw: JSON.stringify(config) })).toMatchObject({
    noop: true,
  });
  expect(await request("read", "config.get", {})).toMatchObject(snapshot);
  gatewayPage.execute(script);
  const reloaded = gatewayPage.connect();
  await flushMockTimers();
  expect(await reloaded.request("after", "config.get", {})).toMatchObject(snapshot);
  const edited = { ui: { prefs: { themeMode: "light" } } };
  const write = await reloaded.request("edit", "config.patch", { raw: JSON.stringify(edited) });
  expect(write.config).toEqual(edited);
  expect(await reloaded.request("written", "config.get", {})).toMatchObject({
    raw: null,
    parsed: null,
    config: edited,
    hash: write.hash,
    appliedConfigHash: write.hash,
  });
});

it.for(["absent", "null", "sourceConfig", "resolved", "both"] as const)(
  "keeps authored and effective values separate with %s projections",
  async (shape, { gatewayPage }) => {
    const authored = { ui: { seamColor: "${THEME_COLOR}" } };
    const config = { ui: { seamColor: "#abcdef" } };
    const explicit = shape !== "absent" && shape !== "null";
    const snapshot = {
      parsed: authored,
      ...(shape === "sourceConfig" || shape === "both" ? { sourceConfig: config } : {}),
      ...(shape === "resolved" || shape === "both" ? { resolved: config } : {}),
      raw: JSON.stringify(authored),
      config,
      runtimeConfig: config,
      ...(shape === "null" ? { sourceConfig: null, resolved: null } : {}),
    };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: { "config.get": snapshot },
    });
    gatewayPage.execute(script);
    const { request } = gatewayPage.connect();
    await flushMockTimers();
    const prefs = { themeMode: "dark" };
    const saved = await request("edit", "config.patch", { raw: JSON.stringify({ ui: { prefs } }) });
    const written = { ui: { ...authored.ui, prefs } };
    const effective = { ui: { ...config.ui, prefs } };
    expect(saved.config).toEqual(explicit ? effective : written);
    const read = await request("read", "config.get", {});
    expect(read.sourceConfig ?? read.resolved).toEqual(saved.config);
    expect(JSON.parse(String(read.raw))).toEqual(written);
    expect(read.parsed).toEqual(written);
    expect(read.config).toEqual(effective);
    expect(read.runtimeConfig).toEqual(effective);
    expect(
      await request("repeat", "config.patch", { raw: JSON.stringify({ ui: { prefs } }) }),
    ).toMatchObject({ noop: true });
    gatewayPage.execute(script);
    const reloaded = gatewayPage.connect();
    await flushMockTimers();
    const latest = await reloaded.request("reload", "config.get", {});
    expect(latest).toEqual(read);

    const defaults = { models: { mode: "merge" } };
    const seamColor = explicit ? "#123456" : config.ui.seamColor;
    const refreshed = { ui: { seamColor, prefs }, ...defaults };
    getGateway(gatewayPage.window).setMethodResponse("config.get", {
      ...latest,
      config: refreshed,
      runtimeConfig: refreshed,
    });
    expect((await reloaded.request("refresh", "config.get", {})).config).toEqual(refreshed);
    gatewayPage.execute(script);
    const client = gatewayPage.connect();
    await flushMockTimers();
    const light = { themeMode: "light" };
    const raw = JSON.stringify({ ui: { prefs: light } });
    const next = await client.request("edit", "config.patch", { raw });
    const changed = { ...defaults, ui: { seamColor, prefs: light } };
    const after = await client.request("after", "config.get", {});
    expect(JSON.parse(String(after.raw))).toEqual({ ui: { ...authored.ui, prefs: light } });
    expect(after.config).toEqual(changed);
    expect(after.runtimeConfig).toEqual(changed);
    const literal = await client.request("literal", "config.apply", {
      baseHash: next.hash,
      raw: JSON.stringify(config),
    });
    const replaced = { ...defaults, ...config };
    const applied = await client.request("applied", "config.get", {});
    expect(applied.config).toEqual(replaced);
    expect(applied.runtimeConfig).toEqual(replaced);
    await client.request("remove", "config.set", { baseHash: literal.hash, raw: "{}" });
    expect(await client.request("reset", "config.get", {})).toMatchObject({
      raw: "{}",
      config: defaults,
      runtimeConfig: defaults,
    });
  },
);

it("publishes a missing file after the first preference save and reload", async ({
  gatewayPage,
}) => {
  const missing = { exists: false, valid: true, raw: null, config: {} };
  const script = createControlUiMockGatewayInitScript({
    methodResponses: { "config.get": missing },
  });
  gatewayPage.execute(script);
  const { request } = gatewayPage.connect();
  await flushMockTimers();
  expect(await request("before", "config.get", {})).toMatchObject(missing);
  const config = { ui: { prefs: { themeMode: "dark" } } };
  const saved = await request("create", "config.patch", { raw: JSON.stringify(config) });
  expect(saved).toEqual({ ok: true, config, hash: "mock-config-hash-1" });
  const read = await request("read", "config.get", {});
  expect(read).toMatchObject({ exists: true, valid: true, hash: saved.hash, config });
  expect(JSON.parse(String(read.raw))).toEqual(config);
  gatewayPage.execute(script);
  const reloaded = gatewayPage.connect();
  await flushMockTimers();
  expect(await reloaded.request("reload", "config.get", {})).toEqual(read);
});

it.for([
  ["config.set", "{"],
  ["config.apply", "{"],
  ["replacement", "{"],
  ["config.set", null],
  ["config.apply", null],
] as const)(
  "rejects a preference patch until the invalid configuration is repaired by %s with initial raw %j",
  async ([repair, initialRaw], { gatewayPage }) => {
    const invalid = {
      valid: false,
      raw: initialRaw,
      config: {},
      hash: "invalid",
      writeError: { code: "UNAVAILABLE", message: "Earlier save failed" },
      ...(initialRaw === null
        ? { parsed: null, configRevisionHash: null, appliedConfigHash: null }
        : {}),
    };
    gatewayPage.execute(
      createControlUiMockGatewayInitScript({ methodResponses: { "config.get": invalid } }),
    );
    const { request, frames } = gatewayPage.connect();
    await flushMockTimers();
    const raw = JSON.stringify({ ui: { prefs: { themeMode: "dark" } } });
    const rejected = { ok: false, error: { code: "INVALID_REQUEST" } };
    if (repair !== "replacement") {
      for (const [id, value] of Object.entries({ syntax: "{oops", array: "[]", nonString: null })) {
        await request(id, repair, { baseHash: invalid.hash, raw: value });
        expect(frames.find((frame) => frame.id === id)).toMatchObject(rejected);
      }
    }
    await request("patch", "config.patch", { raw });
    expect(frames.find((frame) => frame.id === "patch")).toMatchObject(rejected);
    expect(await request("read", "config.get", {})).toMatchObject(invalid);
    if (repair === "replacement") {
      getGateway(gatewayPage.window).setMethodResponse("config.get", {
        valid: true,
        raw: "{}",
        config: {},
        hash: "replaced",
      });
    } else {
      expect(await request("repair", repair, { baseHash: invalid.hash, raw: "{}" })).toMatchObject({
        ok: true,
      });
      const repaired = await request("repaired", "config.get", {});
      expect(repaired).toMatchObject({ valid: true, issues: [] });
      expect(repaired).not.toHaveProperty("writeError");
      if (initialRaw === null) {
        expect(repaired.parsed).toEqual({});
      }
    }
    expect(await request("save", "config.patch", { raw })).toMatchObject({
      ok: true,
      hash: repair === "replacement" ? "mock-config-hash-1" : "mock-config-hash-2",
    });
    if (initialRaw === null) {
      expect(await request("edited", "config.get", {})).toMatchObject({
        parsed: JSON.parse(raw),
        appliedConfigHash: repair === "config.set" ? null : "mock-config-hash-2",
      });
    }
  },
);

it.for(["config.patch", "config.set", "config.apply"] as const)(
  "restores a hashless startup override after %s",
  async (method, { gatewayPage }) => {
    const file = { raw: "{}", hash: "file", config: {} };
    const script = createControlUiMockGatewayInitScript(
      method === "config.patch" ? {} : { methodResponses: { "config.get": file } },
    );
    gatewayPage.execute(script);
    const { request } = gatewayPage.connect();
    await flushMockTimers();
    const raw = JSON.stringify({ ui: { prefs: { themeMode: "dark" } } });
    const saved = await request(
      "save",
      method,
      method === "config.patch" ? { raw } : { raw, baseHash: file.hash },
    );
    expect(saved.hash).toBe("mock-config-hash-1");
    const replacement = { config: { logging: { level: "info" } } };
    getGateway(gatewayPage.window).setMethodResponse("config.get", replacement);
    const live = await request("read", "config.get", {});
    if (method === "config.patch") {
      expect(live).toEqual(replacement);
    } else {
      expect(live).toMatchObject({ raw, hash: saved.hash });
    }
    gatewayPage.execute(script);
    const reloaded = gatewayPage.connect();
    await flushMockTimers();
    expect(await reloaded.request("again", "config.get", {})).toEqual(replacement);
    const next = await reloaded.request("next", "config.patch", { raw });
    expect(next).toMatchObject({
      ok: true,
      hash: "mock-config-hash-2",
      config: { ...replacement.config, ui: { prefs: { themeMode: "dark" } } },
    });
  },
);

it.for(
  ["config.set", "config.apply"].flatMap((method) =>
    ["absent", "raw"].map((seed) => ({ method, seed })),
  ),
)(
  "keeps the saved preference revision when $method is rejected ($seed fixture)",
  async ({ method, seed }, { gatewayPage }) => {
    const error = { code: "FORBIDDEN", message: "Write rejected" };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: {
        ...(seed === "raw" ? { "config.get": { hash: "initial", raw: "{}", config: {} } } : {}),
        [method]: { cases: [{ match: { raw: "{}" }, response: { __mockError: error } }] },
      },
    });
    gatewayPage.execute(script);
    const { request, frames } = gatewayPage.connect();
    await flushMockTimers();
    const config = { ui: { prefs: { themeMode: "dark" } } };
    const saved = await request("save", "config.patch", { raw: JSON.stringify(config) });
    await request("rejected", method, { baseHash: saved.hash, raw: "{}" });
    expect(frames.find((frame) => frame.id === "rejected")).toMatchObject({ ok: false, error });
    const declined = { ok: false, error };
    getGateway(gatewayPage.window).setMethodResponse(method, declined);
    await request("declined", method, { baseHash: saved.hash, raw: "{}" });
    expect(frames.find((frame) => frame.id === "declined")).toEqual({
      type: "res",
      id: "declined",
      ...declined,
    });
    const expected = { config, hash: saved.hash, appliedConfigHash: saved.hash };
    expect(await request("read", "config.get", {})).toMatchObject(expected);
    gatewayPage.execute(script);
    const reloaded = gatewayPage.connect();
    await flushMockTimers();
    expect(await reloaded.request("reload", "config.get", {})).toMatchObject(expected);
    getGateway(gatewayPage.window).setMethodResponse(method, { cases: [] });
    expect(
      await reloaded.request("retry", method, { raw: "{}", baseHash: saved.hash }),
    ).toMatchObject({
      ok: true,
      hash: "mock-config-hash-2",
    });
  },
);

it.for(["config.get", "config.patch", "config.set", "config.apply"])(
  "delivers a deferred %s refusal as an RPC error",
  async (method, { gatewayPage }) => {
    const file = { hash: "file", raw: "{}", config: {} };
    gatewayPage.execute(
      createControlUiMockGatewayInitScript({ methodResponses: { "config.get": file } }),
    );
    const gateway = getGateway(gatewayPage.window);
    const { send, request, frames } = gatewayPage.connect();
    await flushMockTimers();
    const error = { code: "UNAVAILABLE", message: "Try later", retryable: true };
    gateway.deferNext(method);
    send("pending", method, { baseHash: file.hash, raw: "{}" });
    await flushMockTimers();
    gateway.resolveDeferred(method, { ok: false, error });
    expect(frames.find((frame) => frame.id === "pending")).toEqual({
      type: "res",
      id: "pending",
      ok: false,
      error,
    });
    expect(await request("read", "config.get", {})).toMatchObject(file);
  },
);

it.for(["absent", "null", "explicit"] as const)(
  "round-trips config.set through config.get with %s source projections and an advancing hash",
  async (projectionShape, { gatewayPage }) => {
    const { execute } = gatewayPage;
    const raw = '{\n  "logging": {\n    "level": "info"\n  }\n}\n';
    const config = (level: string) => ({ logging: { level } });
    const initialConfig = config("info");
    const runtimeDefaults = { agents: { defaults: { thinkingDefault: "low" } } };
    const projections =
      projectionShape === "explicit"
        ? {
            sourceConfig: initialConfig,
            resolved: initialConfig,
            runtimeConfig: { ...initialConfig, ...runtimeDefaults },
          }
        : projectionShape === "null"
          ? { sourceConfig: null, resolved: null, runtimeConfig: null }
          : {};
    const expectProjections = (snapshot: Record<string, unknown>, source: unknown) => {
      if (projectionShape === "explicit") {
        expect(snapshot.sourceConfig).toEqual(source);
        expect(snapshot.resolved).toEqual(source);
        expect(snapshot.runtimeConfig).toMatchObject(runtimeDefaults);
      } else {
        for (const key of ["sourceConfig", "resolved", "runtimeConfig"]) {
          if (projectionShape === "null") {
            expect(snapshot[key]).toBeNull();
          } else {
            expect(Object.hasOwn(snapshot, key)).toBe(false);
          }
        }
      }
    };
    const script = createControlUiMockGatewayInitScript({
      methodResponses: {
        "config.get": {
          raw,
          config: initialConfig,
          ...projections,
          hash: "fixture-hash",
          valid: true,
          issues: [],
        },
      },
    });
    execute(script);

    const { request, send, frames } = gatewayPage.connect();
    await flushMockTimers();

    const expectSnapshot = (
      snapshot: Record<string, unknown>,
      level: string,
      expected: Record<string, unknown>,
    ) => {
      expect(snapshot).toMatchObject(expected);
      expect(snapshot.config).toEqual(config(level));
      expectProjections(snapshot, config(level));
    };
    const writeConfig = async (
      method: string,
      sequence: number,
      updatedRaw: string,
      level: string,
      appliedHash: string,
    ) => {
      const hash = `mock-config-hash-${sequence}`;
      const baseHash = sequence === 1 ? "fixture-hash" : `mock-config-hash-${sequence - 1}`;
      expect(await request(`write-${sequence}`, method, { raw: updatedRaw, baseHash })).toEqual({
        ok: true,
        hash,
        config: config(level),
      });
      expectSnapshot(await request(`read-${sequence}`, "config.get", {}), level, {
        raw: updatedRaw,
        hash,
        configRevisionHash: hash,
        appliedConfigHash: appliedHash,
      });
    };
    expectSnapshot(await request("get-1", "config.get", {}), "info", {
      raw,
      hash: "fixture-hash",
      configRevisionHash: "fixture-hash",
      appliedConfigHash: "fixture-hash",
    });
    const nextRaw = raw.replace("info", "debug");
    await writeConfig("config.set", 1, nextRaw, "debug", "fixture-hash");
    await writeConfig("config.apply", 2, nextRaw, "debug", "mock-config-hash-2");
    const json5Raw = '{\n  // Keep this comment.\n  logging: { level: "warn", },\n}\n';
    await writeConfig("config.set", 3, json5Raw, "warn", "mock-config-hash-2");

    const gateway = getGateway(gatewayPage.window);
    const replacement = config("error");
    gateway.deferNext("config.patch");
    send("pending-replacement", "config.patch", {
      raw: JSON.stringify(replacement),
      baseHash: "mock-config-hash-3",
    });
    await flushMockTimers();
    const persisted = {
      raw: JSON.stringify(replacement),
      config: replacement,
      hash: "replacement-hash",
      appliedConfigHash: "replacement-applied-hash",
      valid: true,
      issues: [],
    };
    gateway.setMethodResponse("config.get", persisted);
    gateway.resolveDeferred("config.patch", { ok: true, hash: "replacement-hash" });
    expect(frames.find((frame) => frame.id === "pending-replacement")).toMatchObject({
      ok: true,
    });
    execute(script);
    const reconnected = gatewayPage.connect();
    await flushMockTimers();
    expect(await reconnected.request("get-replaced", "config.get", {})).toMatchObject(persisted);
    getGateway(gatewayPage.window).setMethodResponse("config.set", {
      sequence: [{ marker: "first", hash: "scripted" }, { marker: "second" }],
    });
    await reconnected.request("stale-replacement", "config.set", { baseHash: "stale", raw: "{}" });
    expect(reconnected.frames.find((frame) => frame.id === "stale-replacement")).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    expect(
      await reconnected.request("set-after-replacement", "config.set", {
        raw: JSON.stringify(replacement),
        baseHash: "replacement-hash",
      }),
    ).toMatchObject({ ok: true, hash: "mock-config-hash-4", marker: "first" });
  },
);
it("publishes a catalog adoption only after its deferred response succeeds", async ({
  gatewayPage,
}) => {
  const { execute } = gatewayPage;
  const sessionKey = "agent:main:deferred-catalog-adoption";
  const script = createControlUiMockGatewayInitScript({
    deferredMethods: ["sessions.catalog.continue"],
    methodResponses: {
      "sessions.catalog.continue": { sessionKey },
    },
  });
  execute(script);

  const { frames, send, request } = gatewayPage.connect();
  await flushMockTimers();

  send("deferred-adoption", "sessions.catalog.continue", {
    catalogId: "codex",
    hostId: "gateway:local",
    threadId: "thread-1",
  });
  await flushMockTimers();
  expect(frames.find((frame) => frame.id === "deferred-adoption")).toBeUndefined();

  const gateway = getGateway(gatewayPage.window);
  gateway.resolveDeferred("sessions.catalog.continue", { sessionKey });
  await flushMockTimers();
  expect(frames.find((frame) => frame.id === "deferred-adoption")?.payload).toEqual({
    sessionKey,
  });

  expect(
    await request("list-after-deferred-adoption", "sessions.list", {
      agentId: "main",
      search: "deferred-catalog-adoption",
    }),
  ).toMatchObject({
    count: 2,
    sessions: [
      expect.objectContaining({ key: "agent:main:main" }),
      expect.objectContaining({ key: sessionKey }),
    ],
  });
});

it("keeps a same-session observer subscribed when another observer releases", async ({
  gatewayPage,
}) => {
  gatewayPage.execute(createControlUiMockGatewayInitScript());
  const gateway = getGateway(gatewayPage.window);
  const { frames, request } = gatewayPage.connect();
  await flushMockTimers();
  await request("connect", "connect", { caps: ["session-scoped-events"] });
  const key = "agent:main:shared-observers";
  await request("first", "sessions.messages.subscribe", { key, subscriptionId: "first" });
  await request("second", "sessions.messages.subscribe", { key, subscriptionId: "second" });
  await request("release-first", "sessions.messages.unsubscribe", { key, subscriptionId: "first" });
  const final = { sessionKey: key, runId: "shared-run", state: "final" };
  gateway.emit("chat", final);
  expect(frames.filter((frame) => frame.type === "event" && frame.event === "chat")).toEqual([
    expect.objectContaining({ payload: final }),
  ]);
  await request("release-second", "sessions.messages.unsubscribe", {
    key,
    subscriptionId: "second",
  });
  gateway.emit("chat", final);
  expect(frames.filter((frame) => frame.type === "event" && frame.event === "chat")).toHaveLength(
    1,
  );
});

it("keeps repeated events scoped after unsubscribe and reconnect without filtering roster messages", async ({
  gatewayPage,
}) => {
  vi.useFakeTimers();
  const { execute } = gatewayPage;
  const sessionKey = "agent:main:sidebar-narration-demo";
  const otherKey = "agent:main:other-session";
  try {
    execute(
      createControlUiMockGatewayInitScript({
        repeatingSessionEvents: {
          intervalMs: 250,
          events: [
            {
              event: "agent",
              payload: {
                sessionKey,
                stream: "assistant",
                data: { text: "Working", replace: true },
              },
            },
            {
              event: "session.tool",
              payload: { sessionKey, stream: "tool", data: { name: "exec" } },
            },
            { event: "session.observer", payload: { sessionKey, headline: "Verifying" } },
          ],
        },
      }),
    );
    const gateway = getGateway(gatewayPage.window);
    const { frames, send } = gatewayPage.connect();
    await vi.advanceTimersByTimeAsync(0);
    send("subscribe", "sessions.messages.subscribe", { key: sessionKey });
    await vi.advanceTimersByTimeAsync(750);
    const repeated = () =>
      frames.filter((frame) => frame.type === "event" && frame.event !== "connect.challenge");
    expect(repeated().map((frame) => frame.event)).toEqual([
      "agent",
      "session.tool",
      "session.observer",
      "agent",
    ]);
    expect(repeated().at(-1)?.payload).toMatchObject({
      sessionKey,
      data: { replace: true, text: "Working" },
    });

    send("keep-timer", "sessions.messages.subscribe", { key: otherKey });
    send("unsubscribe", "sessions.messages.unsubscribe", { key: sessionKey });
    await vi.advanceTimersByTimeAsync(0);
    const before = repeated().length;
    await vi.advanceTimersByTimeAsync(750);
    expect(repeated()).toHaveLength(before);
    send("connect-scoped", "connect", { caps: ["session-scoped-events"] });
    await vi.advanceTimersByTimeAsync(0);
    gateway.emit("session.message", { sessionKey, messageId: "roster-message" });
    expect(repeated().at(-1)).toMatchObject({
      event: "session.message",
      payload: { sessionKey, messageId: "roster-message" },
    });

    gateway.closeLatest();
    const replacement = gatewayPage.connect();
    await vi.advanceTimersByTimeAsync(0);
    replacement.send("replace-other", "sessions.messages.subscribe", { key: otherKey });
    await vi.advanceTimersByTimeAsync(750);
    expect(
      replacement.frames.filter((frame) => frame.type === "event").map((frame) => frame.event),
    ).toEqual(["connect.challenge"]);
  } finally {
    gatewayPage.close();
    vi.useRealTimers();
  }
});
