/* @vitest-environment jsdom */
import { expect, vi } from "vitest";
import type { MockGatewayWindow } from "./control-ui-e2e-contract.ts";
import { createControlUiMockGatewayInitScript } from "./control-ui-e2e.ts";
import {
  flushMockTimers as flush,
  mockGatewayTest as it,
} from "./mock-gateway-page.test-support.ts";

const ids = (items: readonly { id?: string }[]) => items.map(({ id }) => id);
function expectReply(frames: readonly unknown[], id: string, payload?: unknown) {
  const result = { id, ok: true };
  expect(frames.at(-1)).toMatchObject(payload === undefined ? result : { ...result, payload });
}

it("reads only the current model while full choices and commands are independent", async ({
  gatewayPage,
}) => {
  const sessionKey = "agent:main:composer";
  const currentModel = { id: "chosen", provider: "example", name: "Chosen", available: false };
  const recording = { supported: false, revision: "disabled" };
  const catalog = {
    models: [{ ...currentModel, id: "first" }, currentModel],
    recording,
    accountSelection: { kind: "automatic", label: "Automatic" },
  };
  const commands = { commands: [{ name: "help" }] };
  gatewayPage.execute(
    createControlUiMockGatewayInitScript({
      sessionKey,
      sessions: [{ key: sessionKey, modelProvider: "example", model: "chosen" }],
      heldMethods: ["models.list"],
      methodResponses: { "models.list": catalog, "chat.metadata": commands },
    }),
  );
  const { request, send } = gatewayPage.connect();
  send("full", "models.list", { sessionKey, view: "configured" });
  expect(await request("composer", "chat.metadata", { sessionKey, mode: "composer" })).toEqual({
    currentModel,
    recording,
    hasChoices: true,
    pending: false,
  });
  expect(await request("commands", "chat.metadata", { sessionKey, includeModels: false })).toEqual(
    commands,
  );
  expect(ids(gatewayPage.responses)).toEqual(["composer", "commands"]);
  const gateway = (gatewayPage.window as MockGatewayWindow).openclawControlUiE2eGateway!;
  gateway.resolveDeferred("models.list");
  await flush();
  expectReply(gatewayPage.responses, "full", catalog);
});

it.for(["models.list", "sessions.messages.subscribe"])(
  "delays the %s wire request once while unrelated RPCs complete",
  async (method, { gatewayPage }) => {
    vi.useFakeTimers();
    try {
      gatewayPage.execute(
        createControlUiMockGatewayInitScript({
          methodDelays: { [method]: 3000, "chat.startup": 3000 },
        }),
      );
      const { send } = gatewayPage.connect();
      await vi.advanceTimersByTimeAsync(1);
      send("slow", method, { key: "agent:main:main", initialHistory: {} });
      send("fast", "health");
      await vi.advanceTimersByTimeAsync(2999);
      expect(ids(gatewayPage.responses)).toEqual(["fast"]);
      await vi.advanceTimersByTimeAsync(2);
      expect(ids(gatewayPage.responses)).toEqual(["fast", "slow"]);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("releases a forever delay and ignores its closed connection", async ({ gatewayPage }) => {
  gatewayPage.execute(
    createControlUiMockGatewayInitScript({ methodDelays: { "models.list": "forever" } }),
  );
  const first = gatewayPage.connect();
  await flush();
  first.send("closed", "models.list");
  await flush();
  const gateway = (gatewayPage.window as MockGatewayWindow).openclawControlUiE2eGateway!;
  gateway.closeLatest();
  const second = gatewayPage.connect();
  await flush();
  second.send("held", "models.list");
  second.send("fast", "health");
  await flush();
  expect(ids(gatewayPage.responses)).toEqual(["fast"]);
  gateway.setMethodDelay("models.list", null);
  expect(ids(gatewayPage.responses)).toEqual(["fast", "held"]);
  second.send("released", "models.list");
  await flush();
  expect(ids(gatewayPage.responses)).toEqual(["fast", "held", "released"]);
});

it.for(["resolve", "reject"] as const)(
  "%ss every held request without changing one-shot deferrals",
  async (outcome, { gatewayPage }) => {
    const { window, execute, responses: frames } = gatewayPage;
    const catalog = { environments: [], profiles: [{ id: "aws" }] };
    const scenario = {
      heldMethods: ["environments.list"],
      deferredMethods: ["models.list"],
      methodResponses: { "environments.list": catalog },
    };
    execute(createControlUiMockGatewayInitScript(scenario));
    const sockets = [
      gatewayPage.connect("ws://mock-gateway/first"),
      gatewayPage.connect("ws://mock-gateway/second"),
    ] as const;
    const gateway = (window as MockGatewayWindow).openclawControlUiE2eGateway;
    if (!gateway) {
      throw new Error("Mock Gateway was not installed");
    }
    await flush();
    sockets[0].send("catalog-first", "environments.list");
    sockets[1].send("catalog-replacement", "environments.list");
    sockets[0].send("model-held", "models.list");
    sockets[0].send("model-next", "models.list");
    await flush();
    expect(ids(frames)).toEqual(["model-next"]);

    if (outcome === "resolve") {
      gateway.resolveDeferred("environments.list");
    } else {
      gateway.rejectDeferred("environments.list", { message: "catalog unavailable" });
    }
    const released =
      outcome === "resolve"
        ? { ok: true, payload: catalog }
        : { ok: false, error: expect.objectContaining({ message: "catalog unavailable" }) };
    expect(frames.slice(1)).toEqual(
      ["catalog-first", "catalog-replacement"].map((id) =>
        expect.objectContaining({ id, ...released }),
      ),
    );
    sockets[1].send("catalog-after-release", "environments.list");
    await flush();
    expectReply(frames, "catalog-after-release", catalog);
    gateway.resolveDeferred("models.list");
    expectReply(frames, "model-held");

    gateway.deferNext("environments.list");
    sockets[0].send("catalog-one-shot", "environments.list");
    sockets[0].send("catalog-unblocked", "environments.list");
    await flush();
    expectReply(frames, "catalog-unblocked");
    expect(frames.some((frame) => frame.id === "catalog-one-shot")).toBe(false);
    gateway.resolveDeferred("environments.list");
    expectReply(frames, "catalog-one-shot");
  },
);

it("keeps roster deferrals separate from child queries", async ({ gatewayPage }) => {
  const { window, execute, responses: frames } = gatewayPage;
  execute(createControlUiMockGatewayInitScript());
  const gateway = (window as MockGatewayWindow).openclawControlUiE2eGateway;
  if (!gateway) {
    throw new Error("Mock Gateway was not installed");
  }
  const { send } = gatewayPage.connect("ws://mock-gateway/roster");
  await flush();

  const rosterMatch = { includeGlobal: true };
  const childQuery = { includeGlobal: false, spawnedBy: "agent:main:parent" };
  expect(gateway.deferNext("sessions.list", rosterMatch)).toBe(0);
  send("child-before", "sessions.list", childQuery);
  send("roster-held", "sessions.list", rosterMatch);
  send("child-after", "sessions.list", childQuery);
  send("health", "health", {});
  await flush();

  expect(ids(frames)).toEqual(["child-before", "child-after", "health"]);
  expect(ids(gateway.findRequests("sessions.list", rosterMatch))).toEqual(["roster-held"]);
  expect(ids(gateway.findRequests("sessions.list"))).toEqual([
    "child-before",
    "roster-held",
    "child-after",
  ]);
  expect(gateway.findRequests()).toHaveLength(4);

  gateway.resolveDeferred("sessions.list");
  expectReply(frames, "roster-held");
  send("roster-next", "sessions.list", rosterMatch);
  await flush();
  expectReply(frames, "roster-next");
  const rosterRequests = gateway.findRequests("sessions.list", rosterMatch);
  expect(ids(rosterRequests)).toEqual(["roster-held", "roster-next"]);
  expect(gateway.deferNext("sessions.list", rosterMatch)).toBe(rosterRequests.length);
});

it.for(["resolve", "reject"] as const)(
  "%ss startup held inside the subscription response without a second wire request",
  async (outcome, { gatewayPage }) => {
    const messages = [{ role: "assistant", content: "Live witness" }];
    gatewayPage.execute(
      createControlUiMockGatewayInitScript({
        deferredMethods: ["chat.startup"],
        historyMessages: messages,
      }),
    );
    const { send, frames } = gatewayPage.connect();
    const gateway = (gatewayPage.window as MockGatewayWindow).openclawControlUiE2eGateway!;
    await flush();
    send("subscription", "sessions.messages.subscribe", {
      key: "agent:main:main",
      initialHistory: {},
    });
    await flush();
    expect(frames.filter((frame) => frame.type === "res")).toEqual([]);
    expect(gateway.findRequests("chat.startup")).toEqual([]);
    expect(gateway.findRequests("sessions.messages.subscribe")).toHaveLength(1);

    if (outcome === "resolve") {
      gateway.resolveDeferred("chat.startup");
    } else {
      gateway.rejectDeferred("chat.startup", { message: "History unavailable" });
    }
    expectReply(frames, "subscription", {
      key: "agent:main:main",
      initialHistory:
        outcome === "resolve"
          ? { ok: true, payload: expect.objectContaining({ messages }) }
          : { ok: false, error: expect.objectContaining({ message: "History unavailable" }) },
    });
  },
);

it("preserves explicitly supplied deferred subscription payloads", async ({ gatewayPage }) => {
  gatewayPage.execute(
    createControlUiMockGatewayInitScript({
      heldMethods: ["chat.startup"],
    }),
  );
  const { send, frames } = gatewayPage.connect();
  const gateway = (gatewayPage.window as MockGatewayWindow).openclawControlUiE2eGateway!;
  await flush();
  const key = "agent:main:main";
  const payloads = [
    { key },
    { key, initialHistory: { ok: true, payload: { messages: ["Explicit history"] } } },
  ];
  for (const [index, payload] of payloads.entries()) {
    const id = `explicit-${index}`;
    gateway.deferNext("sessions.messages.subscribe");
    send(id, "sessions.messages.subscribe", { key, initialHistory: {} });
    await flush();
    gateway.resolveDeferred("sessions.messages.subscribe", payload);
    expect(frames.at(-1)).toMatchObject({ id, ok: true });
    expect(frames.at(-1)?.payload).toEqual(payload);
  }
});

it("replaces the static startup and history transcript together", async ({ gatewayPage }) => {
  const stale = { messages: [{ role: "assistant", content: "Saved witness" }], hasMore: false };
  gatewayPage.execute(
    createControlUiMockGatewayInitScript({
      methodResponses: { "chat.startup": stale, "chat.history": stale },
    }),
  );
  const { request } = gatewayPage.connect();
  const gateway = (gatewayPage.window as MockGatewayWindow).openclawControlUiE2eGateway!;
  await flush();
  const messages = [{ role: "assistant", content: "Live witness" }];
  gateway.setHistoryMessages(messages);
  for (const method of ["chat.startup", "chat.history"]) {
    expect(await request(method, method, { sessionKey: "agent:main:main" })).toEqual({
      messages,
      hasMore: false,
    });
  }
  expect(
    await request("subscription", "sessions.messages.subscribe", {
      key: "agent:main:main",
      initialHistory: {},
    }),
  ).toEqual({
    key: "agent:main:main",
    initialHistory: { ok: true, payload: { messages, hasMore: false } },
  });
});
