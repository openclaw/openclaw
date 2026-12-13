import { expect, it, vi } from "vitest";
import { nodeEventHandlers } from "./nodes.event.js";
import { NodeEventHarness } from "./nodes.event.test-support.js";
import { invokeNodeRequest } from "./nodes.invoke.test-support.js";
import type { GatewayClient } from "./types.js";

const forwarded = vi.hoisted(() => [] as { method: string; params: Record<string, unknown> }[]);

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
      respond(true, {});
    },
  ),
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
