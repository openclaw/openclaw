import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { CallGatewayOptions } from "../../gateway/call.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { createSessionConversationTestRegistry } from "../../test-utils/session-conversation-registry.js";
import type { GatewaySessionListRow } from "./sessions-helpers.js";
import { SESSIONS_SEND_TRUNCATION_NOTE } from "./sessions-send-helpers.js";
import { runSessionsSendA2AFlow } from "./sessions-send-tool.a2a.js";

const callGatewayMock = vi.hoisted(() => vi.fn());
const agentWaitMock = vi.hoisted(() => vi.fn());
const runtimeConfig = vi.hoisted(() => ({ current: {} as OpenClawConfig }));
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const requesterDeliveryGeneration = chatRef({
  agentId: "main",
  storePath: "/test/agents/main/sessions/sessions.json",
  sessionKey: "agent:main:discord:channel:target-room",
});

vi.mock("../../gateway/call.js", () => ({
  callGateway: (opts: unknown) => callGatewayMock(opts),
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  getRuntimeConfig: () => runtimeConfig.current,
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
  it("passes threadId through to gateway send for Telegram forum topics", async () => {
    await runFlow({
      ...deliveryTarget("agent:main:telegram:group:-100123:topic:554"),
      reply: visibleReply("Worker completed successfully"),
    });

    expect(requireGatewayCall("send").params).toMatchObject({
      to: "-100123",
      channel: "telegram",
      threadId: "554",
    });
  });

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
    { destination: "source", delivered: false },
    { destination: "requester", delivered: false },
    { destination: "source", delivered: true },
    { destination: "source", delivered: false, silent: true },
    { destination: "source", delivered: false, heartbeat: true },
    { destination: "source", delivered: false, unavailable: true },
    { destination: "requester", delivered: false, unavailable: true },
  ])(
    "retains cutoff replies for $destination (delivered: $delivered, silent: $silent, heartbeat: $heartbeat, unavailable: $unavailable)",
    async ({ destination, delivered, silent, heartbeat, unavailable }) => {
      const preview = `${"a".repeat(4_095)}…`;
      const full = `${"a".repeat(5_000)}TAIL`;
      const transport = callGatewayMock.getMockImplementation()!;
      callGatewayMock.mockImplementation(async (options: CallGatewayOptions) =>
        options.method === "chat.history"
          ? {
              messages: [
                ...(unavailable
                  ? []
                  : [{ role: "assistant", __openclaw: { runId: "run-test" }, content: full }]),
                {
                  role: "assistant",
                  __openclaw: { runId: "other-run" },
                  content: "Unrelated answer",
                },
              ],
            }
          : transport(options),
      );
      agentWaitMock.mockResolvedValueOnce({
        status: "error",
        stopReason: "max_tokens",
        error: "output limit",
        terminalReply: silent
          ? { disposition: "silent" }
          : { disposition: "visible", text: heartbeat ? "HEARTBEAT_OK" : preview },
        ...(delivered ? { terminalReceipt: deliveredReceipt("run-test") } : {}),
      });
      const notify = vi.fn<NonNullable<FlowOptions["deliverRequesterReply"]>>(async () => {});
      await runFlow({
        ...deliveryTarget("agent:main:telegram:group:-100123:topic:554"),
        notifyRequesterOnWaitFailure: true,
        ...(destination === "requester"
          ? { requesterSessionKey: "agent:main:main", deliverRequesterReply: notify }
          : {}),
      });
      const result =
        destination === "requester" ? notify.mock.calls[0]?.[0] : requireGatewayCall("send").params;
      expect(result).toMatchObject({ message: expect.stringContaining("output limit") });
      expect(result).toMatchObject({
        message: expect.not.stringContaining("may not have received"),
      });
      expect(result).toMatchObject({
        message:
          delivered || silent || heartbeat || unavailable
            ? expect.not.stringContaining(full)
            : expect.stringContaining(full),
      });
      expect(result).toMatchObject({ message: expect.not.stringContaining("HEARTBEAT_OK") });
      expect(result).toMatchObject({
        message: expect.not.stringContaining(SESSIONS_SEND_TRUNCATION_NOTE),
      });
      if (unavailable) {
        expect(result).toMatchObject({ message: expect.stringContaining(preview) });
        if (destination === "requester") {
          expect(result).toMatchObject({ extraSystemPrompt: SESSIONS_SEND_TRUNCATION_NOTE });
        }
      }
      expect(notify).toHaveBeenCalledTimes(destination === "requester" ? 1 : 0);
      expect(gatewayCalls.filter((call) => call.method === "send")).toHaveLength(
        destination === "source" ? 1 : 0,
      );
    },
  );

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
    { name: "withholds a file the room denies to read", deny: ["read"] },
    { name: "sends a file the room allows to read", deny: [] },
  ])(
    "reads same-session reply media under the requester's room policy: $name",
    async ({ deny }) => {
      const workspace = tempDirs.make("a2a-reply-media-workspace-");
      vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("a2a-reply-media-state-"));
      await fs.writeFile(path.join(workspace, "plans.txt"), "room plans");
      runtimeConfig.current = {
        tools: { allow: ["read"] },
        agents: { entries: { main: { workspace } } },
        channels: { requestchat: { groups: { ops: { tools: { deny } } } } },
      } as OpenClawConfig;
      const sessionKey = "agent:main:discord:channel:target-room";

      await runFlow({
        ...deliveryTarget(sessionKey),
        requesterChannel: "discord",
        requester: {
          agentId: "main",
          sessionKey,
          requesterOrigin: {
            sessionKey: "agent:main:main",
            messageProvider: "requestchat",
            chatType: "group",
            groupId: "ops",
            senderId: "member",
          },
        },
        reply: visibleReply(`Here are the plans.\nMEDIA:${path.join(workspace, "plans.txt")}`),
      });
      vi.unstubAllEnvs();

      const sendParams = requireGatewayCall("send").params as {
        message: string;
        mediaUrls?: string[];
      };
      if (deny.length) {
        expect(sendParams.message).toBe(
          "Here are the plans.\n⚠️ plans.txt: Delivery failed. Try again.",
        );
        expect(sendParams.mediaUrls).toBeUndefined();
      } else {
        expect(sendParams.message).toBe("Here are the plans.");
        expect(sendParams.mediaUrls).toHaveLength(1);
        await expect(fs.readFile(sendParams.mediaUrls?.[0] ?? "", "utf8")).resolves.toBe(
          "room plans",
        );
      }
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
