import { expect, it, vi } from "vitest";
import type { GatewayWsClient } from "../server/ws-types.js";
import { NodeEventHarness, personalNode } from "./nodes.event.test-support.js";
import type { GatewayClient } from "./types.js";

const forwarded = vi.hoisted(() => [] as { method: string; params: Record<string, unknown> }[]);
const admission = vi.hoisted(() => ({ ok: true }));

vi.mock("../server-methods.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../server-methods.js")>()),
  handleGatewayRequest: vi.fn(
    async ({
      req,
      respond,
      personalNodeSubscriptionOwner,
    }: {
      req: { method: string; params: Record<string, unknown> };
      personalNodeSubscriptionOwner?: GatewayWsClient;
      respond: (ok: boolean, payload?: unknown) => void;
    }) => {
      forwarded.push({
        method: req.method,
        params: req.params,
        ...(personalNodeSubscriptionOwner
          ? { ownerConnId: personalNodeSubscriptionOwner.connId }
          : {}),
      });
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

it("gives a personal node its own chat subscription on the owner's connection", async () => {
  forwarded.length = 0;
  const { send } = personalNode();
  await send("chat.subscribe", { sessionKey: "agent:main:open" }, "sub-1");
  await send("chat.unsubscribe", { sessionKey: "agent:main:open" }, "unsub-1");
  expect(forwarded).toEqual([
    {
      method: "sessions.messages.subscribe",
      params: { key: "agent:main:open" },
      ownerConnId: "node-conn",
    },
    {
      method: "sessions.messages.unsubscribe",
      params: { key: "agent:main:open" },
      ownerConnId: "node-conn",
    },
  ]);
});

it("drops a personal node's chat subscription when the node disconnects", () => {
  const harness = new NodeEventHarness();
  const subscribers = harness.runtime.sessionMessageSubscribers;
  const phone = harness.register("phone-conn", "phone-1");
  phone.internal = { personalNodeOwnerProfileId: "owner" };
  subscribers.subscribe("operator-conn", "agent:main:open");
  subscribers.subscribe("operator-conn", "agent:main:open", {
    subscriptionId: phone,
  });
  subscribers.subscribe("operator-conn", "agent:main:node-only", {
    subscriptionId: phone,
  });
  subscribers.subscribe("independent-conn", "agent:main:node-only", {
    subscriptionId: "personal-node:phone-1",
  });
  const replacement = harness.register("replacement-conn", "phone-1");
  replacement.internal = { personalNodeOwnerProfileId: "owner" };
  subscribers.subscribe("operator-conn", "replacement-session", { subscriptionId: replacement });
  harness.nodeRegistry.unregister(phone.connId);
  expect([...subscribers.get("replacement-session")]).toEqual(["operator-conn"]);
  harness.nodeRegistry.unregister(replacement.connId);
  expect([...subscribers.get("replacement-session")]).toEqual([]);
  expect([...subscribers.get("agent:main:open")]).toEqual(["operator-conn"]);
  expect([...subscribers.get("agent:main:node-only")]).toEqual(["independent-conn"]);
});

const voiceKeys = () =>
  forwarded
    .filter((entry) => entry.method === "chat.send")
    .map((entry) => entry.params.idempotencyKey);

it("gives replayed personal node voice transcripts one chat.send idempotency key", async () => {
  forwarded.length = 0;
  const { send } = personalNode();
  const transcript = { text: "turn on the lights", sessionKey: "agent:main:voice", eventId: "e-1" };
  await send("voice.transcript", transcript, "voice-1");
  await send("voice.transcript", transcript, "voice-2");
  const [first, replay] = voiceKeys();
  expect(first).toEqual(expect.stringMatching(/^personal-node-voice:/));
  expect(replay).toBe(first);
});

it("reserves one chat.send idempotency key for overlapping personal node voice deliveries", async () => {
  const { reservePersonalVoiceTranscript } = await import("../server-node-events.js");
  const delivery = {
    cfg: {},
    nodeId: "phone-1",
    payload: { eventId: "e-4" },
    text: "close the blinds",
    sessionKey: "agent:main:overlap",
  };
  const [first, second] = await Promise.all([
    reservePersonalVoiceTranscript(delivery),
    reservePersonalVoiceTranscript(delivery),
  ]);
  expect(first.idempotencyKey).toEqual(expect.stringMatching(/^personal-node-voice:/));
  expect(second.idempotencyKey).toBe(first.idempotencyKey);
});

it("keys personal node voice deliveries on the canonical session key", async () => {
  forwarded.length = 0;
  const { send } = personalNode();
  const transcript = { text: "open the door", eventId: "e-3" };
  await send("voice.transcript", { ...transcript, sessionKey: "Agent:Main:Door" }, "voice-a");
  await send("voice.transcript", { ...transcript, sessionKey: "agent:main:door" }, "voice-b");
  const [first, second] = voiceKeys();
  expect(second).toBe(first);
});

it("releases a refused personal node voice delivery so a retry is sent fresh", async () => {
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
  const [refused, fresh] = voiceKeys();
  expect(fresh).not.toBe(refused);
  expect(retried).toHaveBeenCalledWith(
    true,
    expect.objectContaining({ reason: "accepted" }),
    undefined,
  );
});

it("keeps the same voice transcript from two personal nodes as separate deliveries", async () => {
  forwarded.length = 0;
  const transcript = { text: "yes", sessionKey: "agent:main:shared-chat" };
  await personalNode("phone-1").send("voice.transcript", transcript, "phone-1-yes");
  await personalNode("phone-2").send("voice.transcript", transcript, "phone-2-yes");
  const [first, second] = voiceKeys();
  expect(first).toEqual(expect.stringMatching(/^personal-node-voice:/));
  expect(second).toEqual(expect.stringMatching(/^personal-node-voice:/));
  expect(second).not.toBe(first);
});
