import {
  agent,
  client as createClient,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";
import { expect, it, vi } from "vitest";
import { createDeferred, nextEventLoopTurn } from "../../test/helpers/promise.js";
import type { GatewayClient } from "../gateway/client.js";
import {
  createNewSessionRequest,
  createPromptRequest,
  createSetSessionConfigOptionRequest,
} from "./translator.bridge-test-helpers.js";
import {
  createAcpConnection,
  createAcpGateway,
  createAcpGatewayAgent,
} from "./translator.test-helpers.js";

function fixture(denied?: string, automatic = false, catalog = "ready") {
  let preparing = catalog === "recovering";
  let roster = ["main", "review"];
  const rows = new Map<string, { model: string; thinkingLevel: string }>();
  const request = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    if (method === denied) {
      throw new Error("Gateway denied request");
    }
    const key = String(params.key);
    switch (method) {
      case "commands.list":
        return { commands: [] };
      case "agents.list":
        return { defaultId: "main", agents: roster.map((id) => ({ id })) };
      case "sessions.create": {
        const canonical = key.startsWith("agent:") ? key : `agent:main:${key}`;
        rows.set(canonical, {
          model: canonical.startsWith("agent:main:") ? (automatic ? "automatic" : "one") : "two",
          thinkingLevel: "off",
        });
        return { key: canonical };
      }
      case "sessions.list":
        return {
          sessions: Array.from(rows, ([rowKey, row]) => ({
            key: rowKey,
            ...row,
            modelProvider: "example",
            thinkingLevels: (row.model === "three" ? ["off", "high"] : ["off"]).map((id) => ({
              id,
              label: id,
            })),
          })),
        };
      case "models.list":
        if (preparing) {
          preparing = false;
          throw new Error("catalog preparing");
        }
        return {
          ...(catalog === "legacy" ? {} : { supportsSessionModelSelection: true }),
          models: [
            ...(String(params.sessionKey).startsWith("agent:review:")
              ? ["two", "three"]
              : automatic
                ? ["one", "three"]
                : ["one"]
            ).map((id) => ({ provider: "example", id, name: id, available: true })),
            { provider: "example", id: "automatic", manualSelectionAllowed: false },
            { provider: "example", id: "hidden", available: false },
            { provider: "example", id: "denied", manualSelectionAllowed: false },
          ],
        };
      case "sessions.patch": {
        const row = rows.get(key);
        if (!row) {
          throw new Error("unknown key");
        }
        if (typeof params.model === "string") {
          row.model = params.model.slice("example/".length);
        }
        if (typeof params.thinkingLevel === "string") {
          if (params.thinkingLevel === "high" && row.model !== "three") {
            throw new Error("Gateway rejected unsupported effort");
          }
          row.thinkingLevel = params.thinkingLevel;
        }
        return { ok: true };
      }
      case "chat.send":
        if (String(params.message).includes("/model example/three")) {
          const row = rows.get(String(params.sessionKey));
          if (row) {
            row.model = "three";
          }
        }
        return { status: "ok" };
      default:
        return { ok: true };
    }
  });
  return {
    request,
    gateway: createAcpGateway(request as GatewayClient["request"]),
    revoke: () => {
      roster = ["main"];
    },
  };
}

it("negotiates, selects and prompts through the SDK over newline-delimited JSON-RPC", async () => {
  const { gateway, request } = fixture();
  const inbound = new TransformStream<Uint8Array, Uint8Array>();
  const outbound = new TransformStream<Uint8Array, Uint8Array>();
  const updates: SessionUpdate[] = [];
  let bridge: ReturnType<typeof createAcpGatewayAgent>;
  const rpc = methods.agent.session;
  const server = agent()
    .onConnect(({ client }) => {
      bridge = createAcpGatewayAgent(client, gateway);
    })
    .onRequest(methods.agent.initialize, ({ params }) => bridge.initialize(params))
    .onRequest(rpc.new, ({ params }) => bridge.newSession(params))
    .onRequest(rpc.setConfigOption, ({ params }) => bridge.setSessionConfigOption(params))
    .onRequest(rpc.prompt, ({ params }) => bridge.prompt(params))
    .connect(ndJsonStream(outbound.writable, inbound.readable));
  const host = createClient()
    .onNotification(methods.client.session.update, ({ params }) => {
      updates.push(params.update);
    })
    .connect(ndJsonStream(inbound.writable, outbound.readable));
  try {
    const init = await host.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
    });
    expect(init.protocolVersion).toBe(PROTOCOL_VERSION);
    const { sessionId, configOptions } = await host.agent.request(
      rpc.new,
      createNewSessionRequest(),
    );
    expect(configOptions?.map((o) => o.id).slice(0, 3)).toEqual([
      "agent",
      "model",
      "thought_level",
    ]);
    const set = (id: string, value: string) =>
      host.agent.request(
        rpc.setConfigOption,
        createSetSessionConfigOptionRequest(sessionId, id, value),
      );
    await expect(set("agent", "other")).rejects.toThrow();
    await expect(set("model", "example/three")).rejects.toThrow();
    const selected = await set("agent", "review");
    expect(selected.configOptions[1]).toMatchObject({
      category: "model",
      currentValue: "example/two",
      options: [{ value: "example/two" }, { value: "example/three" }],
    });
    await expect(set("model", "example/denied")).rejects.toThrow();
    expect(request.mock.calls.filter(([m]) => m === "sessions.patch")).toHaveLength(0);
    await expect(set("thought_level", "high")).rejects.toThrow();
    expect(request).toHaveBeenCalledWith("sessions.patch", {
      key: expect.stringMatching(/^agent:review:acp-bridge:/u),
      thinkingLevel: "high",
    });
    const changed = await set("model", "example/three");
    expect(changed.configOptions[2]).toMatchObject({
      category: "thought_level",
      options: [{ value: "off" }, { value: "high" }],
    });
    const effort = await set("thought_level", "high");
    expect(effort.configOptions[2]).toMatchObject({ currentValue: "high" });
    expect(updates).toContainEqual({
      sessionUpdate: "config_option_update",
      configOptions: effort.configOptions,
    });
    await expect(
      host.agent.request(rpc.prompt, createPromptRequest(sessionId, "hello")),
    ).resolves.toMatchObject({ stopReason: "end_turn" });
    const sent = request.mock.calls.find(([method]) => method === "chat.send")?.[1];
    expect(sent?.sessionKey).toMatch(/^agent:review:acp-bridge:/u);
    expect(request).toHaveBeenCalledWith("sessions.patch", {
      key: sent?.sessionKey,
      thinkingLevel: "high",
    });
    await expect(set("agent", "main")).rejects.toThrow();
  } finally {
    await bridge!.shutdown();
    host.close();
    server.close();
  }
});

it.each(["agents.list", "models.list", "sessions.patch"])(
  "keeps the original route when %s is denied",
  async (denied) => {
    const { gateway, request } = fixture(denied);
    const bridge = createAcpGatewayAgent(createAcpConnection(), gateway);
    try {
      const { sessionId, configOptions } = await bridge.newSession(createNewSessionRequest());
      const id = denied === "agents.list" ? "agent" : "model";
      expect(configOptions?.some((option) => option.id === id)).toBe(denied === "sessions.patch");
      await expect(
        bridge.setSessionConfigOption(
          createSetSessionConfigOptionRequest(
            sessionId,
            id,
            id === "agent" ? "review" : "example/one",
          ),
        ),
      ).rejects.toThrow();
      await bridge.prompt(createPromptRequest(sessionId, "hello"));
      expect(request.mock.calls.find(([m]) => m === "chat.send")?.[1]?.sessionKey).toBe(
        `agent:main:acp-bridge:${sessionId}`,
      );
    } finally {
      await bridge.shutdown();
    }
  },
);

it("offers manual alternatives and drops stale effort after a model change", async () => {
  const { gateway, request } = fixture(undefined, true);
  const bridge = createAcpGatewayAgent(createAcpConnection(), gateway);
  try {
    const { sessionId, configOptions } = await bridge.newSession(createNewSessionRequest());
    const set = (id: string, value: string) =>
      bridge.setSessionConfigOption(createSetSessionConfigOptionRequest(sessionId, id, value));
    expect(configOptions?.find((o) => o.id === "model")).toMatchObject({
      currentValue: "example/automatic",
      options: [{ value: "example/one" }, { value: "example/three" }],
    });
    await expect(set("model", "example/automatic")).rejects.toThrow();
    await set("model", "example/three");
    expect(request).toHaveBeenCalledWith("sessions.patch", {
      key: expect.any(String),
      model: "example/three",
      modelSelectionScope: "session",
    });
    await set("thought_level", "high");
    const changed = await set("model", "example/one");
    expect(changed.configOptions.find((o) => o.id === "thought_level")).toMatchObject({
      currentValue: "off",
      options: [{ value: "off" }],
    });
  } finally {
    await bridge.shutdown();
  }
});

it("publishes current effort choices after a prompt changes the model", async () => {
  const { gateway, request } = fixture(undefined, true);
  const connection = createAcpConnection();
  const bridge = createAcpGatewayAgent(connection, gateway);
  try {
    const { sessionId } = await bridge.newSession(createNewSessionRequest());
    const catalogCalls = () =>
      request.mock.calls.filter(([method]) => method === "models.list").length;
    await bridge.prompt(createPromptRequest(sessionId, "hello"));
    expect(catalogCalls()).toBe(1);
    await bridge.prompt(createPromptRequest(sessionId, "/model example/three"));
    expect(catalogCalls()).toBe(2);
    expect(connection["__sessionUpdateMock"]).toHaveBeenCalledWith(
      expect.objectContaining({
        update: {
          sessionUpdate: "config_option_update",
          configOptions: expect.arrayContaining([
            expect.objectContaining({
              id: "thought_level",
              options: expect.arrayContaining([expect.objectContaining({ value: "high" })]),
            }),
          ]),
        },
      }),
    );
    await bridge.setSessionConfigOption(
      createSetSessionConfigOptionRequest(sessionId, "thought_level", "high"),
    );
  } finally {
    await bridge.shutdown();
  }
});

it.each(["pending", "drained", "next input cycle"])(
  "admits cancellation with the first picker notification %s",
  async (phase) => {
    const { gateway, request } = fixture();
    const connection = createAcpConnection();
    const bridge = createAcpGatewayAgent(connection, gateway);
    const gate = createDeferred();
    try {
      const { sessionId } = await bridge.newSession(createNewSessionRequest());
      connection["__sessionUpdateMock"].mockImplementationOnce(() => gate.promise);
      const pending = bridge.prompt(createPromptRequest(sessionId, "hello"));
      if (phase !== "pending") {
        gate.resolve();
        await nextEventLoopTurn();
        if (phase === "next input cycle") {
          await nextEventLoopTurn();
        }
      }
      const cancel = bridge.cancel({ sessionId });
      gate.resolve();
      await cancel;
      await expect(pending).resolves.toMatchObject({ stopReason: "cancelled" });
      expect(request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
    } finally {
      gate.resolve();
      await bridge.shutdown();
    }
  },
);

it.each(["thought_level", "agent"])(
  "closes during a pending %s write without reviving the session",
  async (id) => {
    const { gateway, request } = fixture();
    const bridge = createAcpGatewayAgent(createAcpConnection(), gateway);
    const gate = createDeferred();
    const entered = createDeferred();
    const sent = createDeferred();
    try {
      const { sessionId } = await bridge.newSession(createNewSessionRequest());
      const original = request.getMockImplementation()!;
      request.mockImplementation(async (method, params) => {
        if (method === "chat.send") {
          sent.resolve();
          return { status: "started" };
        }
        if (method === "sessions.patch" || method === "sessions.create") {
          entered.resolve();
          await gate.promise;
        }
        return original(method, params);
      });
      const turn =
        id === "thought_level" ? bridge.prompt(createPromptRequest(sessionId, "hello")) : undefined;
      if (turn) {
        await sent.promise;
      }
      const setting = bridge.setSessionConfigOption(
        createSetSessionConfigOptionRequest(sessionId, id, id === "agent" ? "review" : "off"),
      );
      await entered.promise;
      await expect(bridge.closeSession({ sessionId })).resolves.toEqual({});
      if (turn) {
        await expect(turn).resolves.toEqual({ stopReason: "cancelled" });
        const send = request.mock.calls.find(([method]) => method === "chat.send")?.[1];
        expect(request).toHaveBeenCalledWith("chat.abort", {
          sessionKey: send?.sessionKey,
          runId: send?.idempotencyKey,
        });
      }
      gate.resolve();
      await expect(setting).rejects.toThrow(/closed/);
      await expect(bridge.prompt(createPromptRequest(sessionId, "hello"))).rejects.toThrow(
        /not found/,
      );
    } finally {
      gate.resolve();
      await bridge.shutdown();
    }
  },
);

it("accepts a prompt while the mode notification is pending", async () => {
  const { gateway, request } = fixture();
  const connection = createAcpConnection();
  const bridge = createAcpGatewayAgent(connection, gateway);
  const gate = createDeferred();
  const entered = createDeferred();
  try {
    const { sessionId } = await bridge.newSession(createNewSessionRequest());
    connection["__sessionUpdateMock"].mockImplementationOnce(() => {
      entered.resolve();
      return gate.promise;
    });
    const mode = bridge.setSessionMode({ sessionId, modeId: "off" });
    await entered.promise;
    const prompt = bridge.prompt(createPromptRequest(sessionId, "next"));
    gate.resolve();
    await mode;
    await expect(prompt).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(request.mock.calls.some(([method]) => method === "chat.send")).toBe(true);
  } finally {
    gate.resolve();
    await bridge.shutdown();
  }
});

it.each(["legacy", "recovering"])("handles a %s model catalog", async (kind) => {
  const { gateway, request } = fixture(undefined, false, kind);
  const connection = createAcpConnection();
  const bridge = createAcpGatewayAgent(connection, gateway);
  try {
    const { sessionId, configOptions } = await bridge.newSession(createNewSessionRequest());
    expect(configOptions?.some((o) => o.id === "model")).toBe(false);
    await bridge.prompt(createPromptRequest(sessionId, "hello"));
    const select = () =>
      bridge.setSessionConfigOption(
        createSetSessionConfigOptionRequest(sessionId, "model", "example/one"),
      );
    if (kind === "legacy") {
      await expect(select()).rejects.toThrow(/Unavailable/);
      expect(request.mock.calls.some(([method]) => method === "sessions.patch")).toBe(false);
      await expect(bridge.setSessionMode({ sessionId, modeId: "off" })).resolves.toEqual({});
    } else {
      expect(connection["__sessionUpdateMock"]).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            configOptions: expect.arrayContaining([expect.objectContaining({ id: "model" })]),
          }),
        }),
      );
      await select();
    }
  } finally {
    await bridge.shutdown();
  }
});

it("discards a delayed completion catalog after a newer selection", async () => {
  const { gateway, request } = fixture(undefined, true);
  const connection = createAcpConnection();
  const bridge = createAcpGatewayAgent(connection, gateway);
  const gate = createDeferred();
  const entered = createDeferred();
  try {
    const { sessionId } = await bridge.newSession(createNewSessionRequest());
    const original = request.getMockImplementation()!;
    let delay = true;
    request.mockImplementation(async (method, params) => {
      if (method === "models.list" && delay) {
        delay = false;
        entered.resolve();
        await gate.promise;
      }
      return original(method, params);
    });
    const turn = bridge.prompt(createPromptRequest(sessionId, "/model example/three"));
    await entered.promise;
    const selected = await bridge.setSessionConfigOption(
      createSetSessionConfigOptionRequest(sessionId, "model", "example/one"),
    );
    expect(selected.configOptions.find((o) => o.id === "model")?.currentValue).toBe("example/one");
    const updates = connection["__sessionUpdateMock"];
    updates.mockClear();
    gate.resolve();
    await turn;
    expect(updates).not.toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ sessionUpdate: "config_option_update" }),
      }),
    );
  } finally {
    gate.resolve();
    await bridge.shutdown();
  }
});

it("stops a prompt waiting for an agent handoff without sending to either route", async () => {
  const { gateway, request } = fixture();
  const bridge = createAcpGatewayAgent(createAcpConnection(), gateway);
  const gate = createDeferred();
  const entered = createDeferred();
  try {
    const { sessionId } = await bridge.newSession(createNewSessionRequest());
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (method, params) => {
      if (method === "sessions.create") {
        entered.resolve();
        await gate.promise;
      }
      return original(method, params);
    });
    const change = bridge.setSessionConfigOption(
      createSetSessionConfigOptionRequest(sessionId, "agent", "review"),
    );
    await entered.promise;
    const pending = bridge.prompt(createPromptRequest(sessionId, "hello"));
    await bridge.cancel({ sessionId });
    await expect(pending).resolves.toEqual({ stopReason: "cancelled" });
    gate.resolve();
    await change;
    expect(request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
  } finally {
    gate.resolve();
    await bridge.shutdown();
  }
});

it("checks the current roster and never retargets an explicit route", async () => {
  const { gateway, revoke, request } = fixture();
  const bridge = createAcpGatewayAgent(createAcpConnection(), gateway);
  try {
    const pinned = await bridge.newSession({
      ...createNewSessionRequest(),
      _meta: { sessionKey: "agent:main:work" },
    });
    const fresh = await bridge.newSession(createNewSessionRequest());
    const change = (id: string) =>
      bridge.setSessionConfigOption(createSetSessionConfigOptionRequest(id, "agent", "review"));
    await expect(change(pinned.sessionId)).rejects.toThrow();
    revoke();
    await expect(change(fresh.sessionId)).rejects.toThrow();
    expect(request.mock.calls.filter(([m]) => m === "sessions.create")).toHaveLength(1);
  } finally {
    await bridge.shutdown();
  }
});
