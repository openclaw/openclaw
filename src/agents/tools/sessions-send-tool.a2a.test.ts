import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { CallGatewayOptions } from "../../gateway/call.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { createSessionConversationTestRegistry } from "../../test-utils/session-conversation-registry.js";
import type { GatewaySessionListRow } from "./sessions-helpers.js";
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
    {
      name: "visible literal NO_REPLY",
      reply: "NO_REPLY",
      expected: { message: "NO_REPLY", agentId: "orion" },
    },
    {
      name: "separate relative files without a requester origin",
      reply: "Ready\nMEDIA:art/cover other/detail.png",
      expected: {
        message: "Ready",
        mediaUrls: ["art/cover", "other/detail.png"],
        agentId: "orion",
      },
    },
    {
      name: "a caption between relative files without a requester origin",
      reply: "Ready\nMEDIA:art/cover and other/detail.png\nDone",
      expected: {
        message: "Ready\nand\nDone",
        mediaUrls: ["art/cover", "other/detail.png"],
        agentId: "orion",
      },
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

  const list = "art/one.png and other/two.png";
  it.each([
    {
      name: "withholds a file the room denies to read",
      deny: ["read"],
      files: ["plans.txt"],
      message: "Here are the plans.\n⚠️ plans.txt: Delivery failed. Try again.",
    },
    {
      name: "sends a file the room allows to read",
      deny: [],
      files: ["plans.txt"],
      message: "Here are the plans.",
    },
    {
      name: "keeps the caption between readable files",
      deny: [],
      files: ["art/one.png", "other/two.png"],
      message: "Ready\nand",
    },
    {
      name: "keeps the word in a single filename out of the caption",
      deny: [],
      files: [list],
      message: "Ready",
    },
    {
      name: "retains the caption and reports both denied files",
      deny: ["read"],
      files: ["art/one.png", "other/two.png"],
      message:
        "Ready\nand\n⚠️ one.png: Delivery failed. Try again.\n⚠️ two.png: Delivery failed. Try again.",
    },
  ])(
    "reads same-session reply media under the requester's room policy: $name",
    async ({ deny, files, message }) => {
      const workspace = tempDirs.make("a2a-reply-media-workspace-");
      vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("a2a-reply-media-state-"));
      const plans = files[0] === "plans.txt";
      const reply = plans
        ? `Here are the plans.\nMEDIA:${path.join(workspace, "plans.txt")}`
        : `Ready\nMEDIA:${list}`;
      const expected: Buffer[] = [];
      for (const [index, file] of files.entries()) {
        const bytes = plans
          ? Buffer.from("room plans")
          : createSolidPngBuffer(1, 1, { r: index * 255, g: 0, b: 255 });
        expected.push(bytes);
        const target = path.join(workspace, file);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, bytes);
      }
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
        reply: visibleReply(reply),
      });
      vi.unstubAllEnvs();

      const sendParams = requireGatewayCall("send").params as {
        message: string;
        mediaUrls?: string[];
      };
      expect(sendParams.message).toBe(message);
      if (deny.length) {
        expect(sendParams.mediaUrls).toBeUndefined();
      } else {
        const sent = await Promise.all((sendParams.mediaUrls ?? []).map((url) => fs.readFile(url)));
        expect(sent).toEqual(expected);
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
