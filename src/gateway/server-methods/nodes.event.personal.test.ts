import { expect, it, vi } from "vitest";
import { personalNodeSubscriptionId } from "../server-chat-state.js";
import { nodeEventHandlers } from "./nodes.event.js";
import { NodeEventHarness } from "./nodes.event.test-support.js";
import { invokeNodeRequest } from "./nodes.invoke.test-support.js";
import type { GatewayClient } from "./types.js";

const forwarded = vi.hoisted(() => [] as { method: string; params: Record<string, unknown> }[]);
const admission = vi.hoisted(() => ({ ok: true }));

vi.mock("../server-methods.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../server-methods.js")>()),
  handleGatewayRequest: vi.fn(
    async ({
      req,
      respond,
    }: {
      req: { method: string; params: Record<string, unknown> };
      respond: (ok: boolean, payload?: unknown) => void;
    }) => {
      forwarded.push({ method: req.method, params: req.params });
      respond(admission.ok, {});
    },
  ),
}));

vi.mock("../session-utils-store-worker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-utils-store-worker.js")>()),
  loadGatewaySessionEntryReadOnlyInWorker: async ({ key }: { key: string }) => ({
    canonicalKey: key.toLowerCase(),
  }),
}));

vi.mock("./gateway-personal-caller.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gateway-personal-caller.js")>()),
  resolveAuthenticatedPersonalGatewayProfileId: (client: GatewayClient | null) =>
    client?.connect.role === "operator" ? "phone-owner" : undefined,
}));

function personalNode() {
  const harness = new NodeEventHarness();
  const node = harness.register("node-conn", "phone-1", "openclaw-ios", "iOS");
  Object.assign(node.connect.device!, { publicKey: "phone-key" });
  node.internal = { ...node.internal, personalNodeOwnerProfileId: "phone-owner" };
  const operator = {
    connId: "operator-conn",
    connect: { role: "operator", scopes: [], device: { id: "phone-1", publicKey: "phone-key" } },
  } as unknown as GatewayClient;
  Object.assign(harness.context, {
    getRuntimeConfig: () => ({}),
    getClientConnIds: (match: (client: GatewayClient) => boolean) => {
      match(operator);
      return [];
    },
  });
  const send = (event: string, payload: Record<string, unknown>, id: string) =>
    invokeNodeRequest(
      nodeEventHandlers["node.event"]!,
      harness.context,
      node,
      "node.event",
      { event, payload },
      id,
    );
  return { send };
}

it("forwards a personal node agent link's thinking and timeout to chat.send", async () => {
  forwarded.length = 0;
  const { send } = personalNode();
  await send(
    "agent.request",
    { message: "hi", sessionKey: "agent:main:open", thinking: "high", timeoutSeconds: 45 },
    "link-1",
  );
  expect(forwarded).toEqual([
    {
      method: "chat.send",
      params: expect.objectContaining({
        sessionKey: "agent:main:open",
        message: "hi",
        thinking: "high",
        timeoutMs: 45_000,
      }),
    },
  ]);
});

it("records a personal node voice transcript only after chat.send admits it", async () => {
  forwarded.length = 0;
  const { send } = personalNode();
  const transcript = { text: "lights off", sessionKey: "agent:main:refused", eventId: "e-2" };
  admission.ok = false;
  try {
    await send("voice.transcript", transcript, "voice-refused");
  } finally {
    admission.ok = true;
  }
  const retried = await send("voice.transcript", transcript, "voice-restored");
  expect(forwarded.map((entry) => entry.method)).toEqual(["chat.send", "chat.send"]);
  expect(retried).toHaveBeenCalledWith(
    true,
    expect.objectContaining({ reason: "accepted" }),
    undefined,
  );
});

it("deduplicates personal node voice transcripts on the canonical session key", async () => {
  forwarded.length = 0;
  const { send } = personalNode();
  const transcript = { text: "open the door", eventId: "e-3" };
  await send("voice.transcript", { ...transcript, sessionKey: "Agent:Main:Door" }, "voice-a");
  const replay = await send(
    "voice.transcript",
    { ...transcript, sessionKey: "agent:main:door" },
    "voice-b",
  );
  expect(forwarded.map((entry) => entry.method)).toEqual(["chat.send"]);
  expect(replay).toHaveBeenCalledWith(
    true,
    expect.objectContaining({ reason: "dedupe" }),
    undefined,
  );
});

it("gives a personal node its own chat subscription on the owner's connection", async () => {
  forwarded.length = 0;
  const { send } = personalNode();
  await send("chat.subscribe", { sessionKey: "agent:main:open" }, "sub-1");
  await send("chat.unsubscribe", { sessionKey: "agent:main:open" }, "unsub-1");
  expect(forwarded).toEqual([
    {
      method: "sessions.messages.subscribe",
      params: { key: "agent:main:open", subscriptionId: "personal-node:phone-1" },
    },
    {
      method: "sessions.messages.unsubscribe",
      params: { key: "agent:main:open", subscriptionId: "personal-node:phone-1" },
    },
  ]);
});

it("drops a personal node's chat subscription when the node disconnects", () => {
  const harness = new NodeEventHarness();
  const subscribers = harness.runtime.sessionMessageSubscribers;
  subscribers.subscribe("operator-conn", "agent:main:open");
  subscribers.subscribe("operator-conn", "agent:main:open", {
    subscriptionId: personalNodeSubscriptionId("phone-1"),
  });
  subscribers.subscribe("operator-conn", "agent:main:node-only", {
    subscriptionId: personalNodeSubscriptionId("phone-1"),
  });
  harness.runtime.nodeUnsubscribeAll("phone-1");
  expect([...subscribers.get("agent:main:open")]).toEqual(["operator-conn"]);
  expect([...subscribers.get("agent:main:node-only")]).toEqual([]);
});

it("sends a replayed personal node voice transcript only once", async () => {
  forwarded.length = 0;
  const { send } = personalNode();
  const transcript = { text: "turn on the lights", sessionKey: "agent:main:voice", eventId: "e-1" };
  const first = await send("voice.transcript", transcript, "voice-1");
  const replay = await send("voice.transcript", transcript, "voice-2");
  expect(forwarded.map((entry) => entry.method)).toEqual(["chat.send"]);
  expect(first).toHaveBeenCalledWith(true, expect.objectContaining({ handled: true }), undefined);
  expect(replay).toHaveBeenCalledWith(
    true,
    expect.objectContaining({ handled: true, reason: "dedupe" }),
    undefined,
  );
});
