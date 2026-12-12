import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CallGatewayOptions } from "../../gateway/call.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { createSessionConversationTestRegistry } from "../../test-utils/session-conversation-registry.js";
import type { GatewaySessionListRow } from "./sessions-helpers.js";
import { runSessionsSendA2AFlow } from "./sessions-send-tool.a2a.js";

const callGatewayMock = vi.hoisted(() => vi.fn());
const agentWaitMock = vi.hoisted(() => vi.fn());
const requesterDeliveryGeneration = chatRef({
  agentId: "main",
  storePath: "/test/agents/main/sessions/sessions.json",
  sessionKey: "agent:main:discord:channel:target-room",
});

vi.mock("../../gateway/call.js", () => ({
  callGateway: (opts: unknown) => callGatewayMock(opts),
}));

function deliveredReceipt(runId: string) {
  const model = { provider: "openai", model: "gpt-5.6-luna" };
  return {
    runId,
    sessionId: "session-source",
    turnId: "turn-source",
    requested: model,
    effective: { ...model, responseModel: model.model },
    successfulToolNames: ["message"],
    rerouted: false,
    terminalDisposition: "visible",
    sourceReplyDelivered: true,
  };
}

type FlowOptions = Parameters<typeof runSessionsSendA2AFlow>[0];
function runFlow(options: Partial<FlowOptions>) {
  const targetSessionKey = options.targetSessionKey ?? requesterDeliveryGeneration.sessionKey;
  return runSessionsSendA2AFlow({
    targetAgentId: "main",
    runId: "run-test",
    replyTimeoutMs: 10_000,
    targetSessionKey,
    displayKey: targetSessionKey,
    requesterSessionKey: targetSessionKey,
    ...options,
  });
}
function deliveryTarget(sessionKey: string, agentId = "main") {
  return {
    callGateway: callGatewayMock,
    targetSessionKey: sessionKey,
    targetAgentId: agentId,
    requesterDeliveryGeneration: chatRef({ ...requesterDeliveryGeneration, agentId, sessionKey }),
  };
}
function visibleReply(text: string) {
  return {
    status: "ok" as const,
    replyText: text,
    terminalReply: { disposition: "visible" as const, text },
  };
}

describe("runSessionsSendA2AFlow reply delivery", () => {
  let gatewayCalls: CallGatewayOptions[];
  let sessionListRows: GatewaySessionListRow[];

  beforeEach(() => {
    setActivePluginRegistry(createSessionConversationTestRegistry());
    gatewayCalls = [];
    sessionListRows = [];
    callGatewayMock.mockReset();
    callGatewayMock.mockImplementation(async (opts: CallGatewayOptions) => {
      if (opts.method === "agent.wait") {
        return await agentWaitMock(opts);
      }
      gatewayCalls.push(opts);
      if (opts.method === "sessions.describe") {
        const params = opts.params as { key: string; agentId?: string };
        return {
          session:
            sessionListRows.find(
              (row) => row.key === params.key && row.agentId === params.agentId,
            ) ?? null,
        };
      }
      return {};
    });
    vi.clearAllMocks();
    agentWaitMock.mockReset().mockResolvedValue({
      status: "ok",
      terminalReply: { disposition: "visible", text: "Test reply" },
    });
  });

  function requireGatewayCall(method: string): CallGatewayOptions {
    const call = gatewayCalls.find((entry) => entry.method === method);
    if (!call) {
      throw new Error(`expected gateway call ${method}`);
    }
    return call;
  }
  function expectNoSend() {
    expect(gatewayCalls.find((call) => call.method === "send")).toBeUndefined();
  }
  it("keeps a delayed reply with the sender that owns delivery to its Telegram topic", async () => {
    const flow = deliveryTarget("agent:main:telegram:group:-100123:topic:554");
    const reply = visibleReply("Worker completed successfully");
    const route = { channel: "telegram", to: "-100123", threadId: 554 };
    for (const status of ["confirmed", "pending"] as const) {
      await runFlow({
        ...flow,
        reply: { ...reply, finalParts: [{ text: reply.replyText, delivery: { status, route } }] },
      });
    }
    expectNoSend();
    await runFlow({
      ...flow,
      reply: {
        ...reply,
        finalParts: [
          {
            text: reply.replyText,
            delivery: { status: "pending", route: { ...route, threadId: 555 } },
          },
        ],
      },
    });

    expect(requireGatewayCall("send").params).toMatchObject({
      to: "-100123",
      channel: "telegram",
      threadId: "554",
    });
  });

  it.each(["refused file", "missing caption"])(
    "sends only the outstanding part after a grouped send (%s)",
    async (mode) => {
      const route = { channel: "telegram", to: "-100123", threadId: 554 };
      const files = [
        "https://example.invalid/a",
        "https://example.invalid/b",
        "https://example.invalid/c",
      ];
      const caption = mode === "missing caption";
      await runFlow({
        ...deliveryTarget("agent:main:telegram:group:-100123:topic:554"),
        reply: {
          ...visibleReply("Report"),
          finalParts: [
            {
              text: "Report",
              mediaUrls: caption ? files.slice(0, 2) : files,
              delivery: {
                status: "pending",
                route: caption ? undefined : route,
                mediaRoutes: caption ? [route, route] : [route, "rejected", undefined],
              },
            },
          ],
        },
      });
      expect(gatewayCalls.filter((call) => call.method === "send")).toHaveLength(1);
      const send = requireGatewayCall("send");
      expect(send.params).toMatchObject({ message: caption ? "Report" : "" });
      if (caption) {
        expect(send.params).not.toHaveProperty("mediaUrls");
      } else {
        expect(send.params).toMatchObject({ mediaUrls: [files[2]] });
      }
    },
  );

  it.each([
    { start: 0, topics: [554, 554], sentMedia: false, expected: "" },
    { start: 2, topics: [554, 554], sentMedia: false, expected: "Command finished" },
    { start: 0, topics: [554, 555], sentMedia: false, expected: "finished" },
    { start: 0, topics: [555, 555], sentMedia: true, expected: "Command finished" },
    { start: 0, topics: [554, 555], sentMedia: true, expected: "finished" },
  ])(
    "reconciles streamed items across a commentary gap (start=$start, topics=$topics, final media=$sentMedia)",
    async ({ start, topics, sentMedia, expected }) => {
      const mediaUrl = "https://example.org/result.png";
      const route = { channel: "telegram", to: "-100123", threadId: 554 };
      const delivery = { status: "confirmed" as const, route };
      const streamedParts = [sentMedia ? "Command" : "Command ", "finished"].map(
        (sourceText, index) => ({
          sourceText,
          assistantMessageIndex: index * 2,
          assistantMessageStartIndex: index === 0 ? 0 : start,
          mediaUrls: [],
          delivery: {
            status: index === 0 ? ("confirmed" as const) : ("pending" as const),
            route: { ...route, threadId: topics[index] },
          },
        }),
      );
      await runFlow({
        ...deliveryTarget("agent:main:telegram:group:-100123:topic:554"),
        reply: {
          ...visibleReply(`Command finished\nMEDIA:${mediaUrl}`),
          streamedParts,
          finalParts: sentMedia ? [{ text: "", mediaUrls: [mediaUrl], delivery }] : [],
        },
      });
      expect(gatewayCalls.filter((call) => call.method === "send")).toHaveLength(1);
      const send = requireGatewayCall("send");
      expect(send.params).toMatchObject({ message: expected, threadId: "554" });
      if (sentMedia) {
        expect(send.params).not.toHaveProperty("mediaUrls");
      } else {
        expect(send.params).toMatchObject({ mediaUrls: [mediaUrl] });
      }
    },
  );

  it.each([
    { caption: false, covered: 1, expected: "alpha gamma" },
    { caption: true, covered: 1, expected: "alpha gamma" },
    { caption: true, covered: 2, expected: "alpha beta" },
  ])(
    "preserves missing spans across topics (caption=$caption, covered=$covered)",
    async ({ caption, covered, expected }) => {
      const mediaUrl = "https://example.org/result.png";
      const text = "alpha beta gamma";
      const sent = (threadId: number) => ({
        status: "confirmed" as const,
        route: { channel: "telegram", to: "-100123", threadId },
      });
      await runFlow({
        ...deliveryTarget("agent:main:telegram:group:-100123:topic:554"),
        reply: {
          ...visibleReply(`${text}\nMEDIA:${mediaUrl}`),
          streamedParts: ["alpha", "beta", "gamma"].map((sourceText, i) => ({
            sourceText,
            mediaUrls: [],
            delivery: sent(i === covered ? 554 : 555),
          })),
          finalParts: caption ? [{ text, mediaUrls: [mediaUrl], delivery: sent(555) }] : [],
        },
      });
      expect(gatewayCalls.filter((call) => call.method === "send")).toMatchObject([
        {
          params: {
            message: expected,
            mediaUrls: [mediaUrl],
            threadId: "554",
          },
        },
      ]);
    },
  );

  it("posts a failed self-send's notice to its own channel without starting a turn", async () => {
    await runFlow({
      ...deliveryTarget("agent:main:telegram:group:-100123:topic:554"),
      notifyRequesterOnWaitFailure: true,
      reply: { status: "error", error: "provider refused the request" },
    });

    expect(requireGatewayCall("send").params).toMatchObject({
      to: "-100123",
      channel: "telegram",
      message: expect.stringContaining("provider refused the request"),
    });
    expect(gatewayCalls.find((call) => call.method === "agent")).toBeUndefined();
  });

  it.each([
    {
      name: "visible literal NO_REPLY",
      reply: "NO_REPLY",
      expected: { message: "NO_REPLY", agentId: "orion" },
    },
    {
      name: "a generated voice note",
      reply:
        'The log says "Agent couldn\'t generate a response", but the retry succeeded.\nMEDIA:./generated.ogg\n[[audio_as_voice]]',
      expected: {
        message: 'The log says "Agent couldn\'t generate a response", but the retry succeeded.',
        mediaUrls: ["./generated.ogg"],
        agentId: "orion",
        asVoice: true,
      },
    },
  ])(
    "projects $name into the same-session source delivery contract",
    async ({ reply, expected }) => {
      await runFlow({
        ...deliveryTarget("agent:orion:discord:channel:target-room", "orion"),
        requesterChannel: "discord",
        reply: visibleReply(reply),
      });

      const sendParams = requireGatewayCall("send").params as Record<string, unknown>;
      expect(sendParams).toMatchObject(expected);
      expect(sendParams).not.toHaveProperty("sessionKey");
    },
  );

  it.each([
    { name: "successive wait timeouts", waits: [{ status: "timeout" }, { status: "timeout" }] },
    { name: "queued execution", waits: [{ status: "pending", timeoutPhase: "queue" }] },
    {
      name: "a retried provider error",
      waits: [{ status: "timeout", pendingError: true, error: "retrying provider" }],
    },
  ])("delivers a same-session reply after $name", async ({ waits }) => {
    for (const wait of waits) {
      agentWaitMock.mockResolvedValueOnce(wait);
    }
    agentWaitMock.mockResolvedValueOnce({
      status: "ok",
      terminalReply: { disposition: "visible", text: "Delayed channel reply" },
    });

    await runFlow({
      callGateway: callGatewayMock,
      requesterDeliveryGeneration,
      requesterChannel: "discord",
      runId: "run-delayed-channel",
    });

    expect(agentWaitMock.mock.calls[0]?.[0].params).toMatchObject({
      runId: "run-delayed-channel",
    });
    const sendParams = requireGatewayCall("send").params;
    expect(sendParams).toMatchObject({
      channel: "discord",
      to: "channel:target-room",
      message: "Delayed channel reply",
      agentId: "main",
    });
    expect(sendParams).not.toHaveProperty("sessionKey");
  });

  it.each([
    { terminalReply: { disposition: "silent" as const }, replyText: "stale visible result" },
    {
      terminalReply: { disposition: "visible" as const, text: "HEARTBEAT_OK" },
      replyText: "HEARTBEAT_OK",
    },
  ])("does not deliver silent completion or the exact heartbeat acknowledgement", async (reply) => {
    await runFlow({
      requesterChannel: "discord",
      runId: "run-silent",
      reply: { status: "ok", ...reply },
    });

    expectNoSend();
  });

  it.each(["discord", "webchat"])(
    "does not send an unbound same-session reply to %s",
    async (requesterChannel) => {
      await runFlow({ requesterChannel, reply: visibleReply("Task complete") });
      expectNoSend();
    },
  );

  it("routes an already delivered same-session reply nowhere", async () => {
    agentWaitMock.mockResolvedValueOnce({
      status: "ok",
      terminalReply: { disposition: "visible", text: "Already delivered source reply" },
      terminalReceipt: deliveredReceipt("run-test"),
    });
    await runFlow({ requesterChannel: "webchat" });
    expect(gatewayCalls).toEqual([]);
  });

  it.each([
    { captured: false, generation: false },
    { captured: true, generation: true },
  ])(
    "uses a captured route without current route metadata only with generation custody (%j)",
    async ({ captured, generation }) => {
      const sessionKey = "agent:main:direct:alice";
      sessionListRows = [
        { key: sessionKey, agentId: "main", kind: "direct", classification: "channel" },
      ];
      await runFlow({
        callGateway: callGatewayMock,
        requesterDeliveryGeneration: generation
          ? chatRef({ ...requesterDeliveryGeneration, sessionKey })
          : undefined,
        targetSessionKey: sessionKey,
        requesterChannel: "qa-channel",
        requesterOrigin: captured
          ? { channel: "qa-channel", to: "dm:alice", accountId: "default" }
          : undefined,
        reply: visibleReply("Delayed result for a session with no saved route"),
      });

      if (generation) {
        expect(requireGatewayCall("send").params).toMatchObject({
          channel: "qa-channel",
          to: "dm:alice",
          accountId: "default",
          message: "Delayed result for a session with no saved route",
        });
      } else {
        expectNoSend();
      }
    },
  );

  it("uses the projected delivery context for the Discord source account", async () => {
    sessionListRows = [
      {
        key: requesterDeliveryGeneration.sessionKey,
        agentId: "main",
        kind: "group",
        classification: "channel",
        channel: "discord",
        deliveryContext: {
          channel: "discord",
          to: "channel:target-room",
          accountId: "thinker",
        },
      },
    ];

    await runFlow({
      callGateway: callGatewayMock,
      requesterDeliveryGeneration,
      reply: visibleReply("Worker completed successfully"),
    });

    requireGatewayCall("sessions.describe");
    expect(requireGatewayCall("send").params).toMatchObject({
      channel: "discord",
      to: "channel:target-room",
      accountId: "thinker",
    });
  });
});
