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
  it.each(["confirmed", "unsent", "unrelated"])(
    "reconciles a %s stream with approved text",
    async (mode) => {
      const unrelated = mode === "unrelated";
      const text = unrelated ? "Finished" : "Original revised";
      await runFlow({
        ...deliveryTarget("agent:main:telegram:group:-100123:topic:554"),
        reply: {
          ...visibleReply(text),
          streamedParts: unrelated
            ? [
                { sourceText: "Checking", mediaUrls: [], delivery: { status: "rejected" } },
                { sourceText: text, mediaUrls: [] },
              ]
            : [
                {
                  sourceText: "Original",
                  approvedText: text,
                  mediaUrls: [file],
                  delivery: mode === "confirmed" ? sent : undefined,
                },
              ],
          finalParts: unrelated ? [] : [{ text, mediaUrls: [file] }],
        },
      });
      expect(gatewayCalls.filter((c) => c.method === "send")).toMatchObject(
        mode === "confirmed" ? [] : [{ params: { message: text } }],
      );
    },
  );
  it.each(["one delivered", "both owed", "first vetoed"])(
    "keeps repeated stream occurrences independent (%s)",
    async (mode) => {
      const { sha256Hex } = await import("@openclaw/normalization-core/node-crypto");
      const digest = sha256Hex("Same");
      const veto = mode === "first vetoed";
      const files = veto ? [] : [file];
      const rejected = { status: "rejected" as const };
      await runFlow({
        ...topic,
        reply: {
          ...(veto
            ? visibleReply("Same")
            : { status: "ok" as const, terminalReply: { disposition: "empty" as const } }),
          streamedParts: [
            {
              sourceText: veto ? { length: 4, digest } : "",
              mediaUrls: files,
              delivery: veto ? rejected : mode === "one delivered" ? sent : undefined,
            },
            { sourceText: veto ? "Same" : "", mediaUrls: files },
          ],
          finalParts: veto
            ? [{ text: "", delivery: rejected, rejectedTextDigest: digest }, { text: "Same" }]
            : [],
        },
      });
      const sends = gatewayCalls.filter((c) => c.method === "send").map((c) => c.params);
      expect(sends).toMatchObject(
        veto
          ? [{ message: "Same" }]
          : Array.from({ length: mode === "both owed" ? 2 : 1 }, () => ({ mediaUrls: [file] })),
      );
    },
  );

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

  const topic = deliveryTarget("agent:main:telegram:group:-100123:topic:554");
  const route = { channel: "telegram", to: "-100123", threadId: 554 };
  const sent = { status: "confirmed" as const, route };
  const pending = { status: "pending" as const, route };
  const elsewhere = { ...pending, route: { ...route, threadId: 555 } };
  const file = "https://example.org/result.png";
  it("respects a plugin veto, confirmed delivery and queue custody for each part in a topic", async () => {
    await runFlow({
      ...topic,
      reply: {
        ...visibleReply("Report"),
        finalParts: [
          { text: "Hidden", delivery: { status: "rejected" } },
          { text: "Uploaded", delivery: sent },
          { text: "Report", mediaUrls: [file], delivery: { ...pending, mediaRoutes: [undefined] } },
          {
            text: "Missing caption",
            mediaUrls: [file],
            delivery: { ...pending, route: undefined, mediaRoutes: [route] },
          },
          { text: "Another topic", delivery: elsewhere },
        ],
      },
    });
    expect(gatewayCalls.filter((c) => c.method === "send").map((c) => c.params)).toMatchObject([
      { message: "", mediaUrls: [file], threadId: "554" },
      { message: "Missing caption", threadId: "554" },
      { message: "Another topic", threadId: "554", channel: "telegram", to: "-100123" },
    ]);
    expect(gatewayCalls.filter((c) => c.method === "send")[1]?.params).not.toHaveProperty(
      "mediaUrls",
    );
  });
  it.each(["confirmed", "vetoed", "rewritten", "partial"])(
    "intersects a pending final caption with a %s stream",
    async (mode) => {
      const text = "alpha beta gamma";
      const captionRemainder = mode === "rewritten" ? "edited" : "beta gamma";
      await runFlow({
        ...topic,
        reply: {
          ...visibleReply(text),
          finalParts: [
            {
              text,
              mediaUrls: [file],
              delivery: { ...pending, route: undefined, mediaRoutes: [route], captionRemainder },
            },
          ],
          streamedParts: text.split(" ").map((sourceText) => ({
            sourceText,
            mediaUrls: [],
            delivery:
              mode === "vetoed" && sourceText !== "alpha"
                ? { status: "rejected" as const }
                : mode === "partial" && sourceText === "gamma"
                  ? undefined
                  : sent,
          })),
        },
      });
      expect(gatewayCalls.filter((c) => c.method === "send").map((c) => c.params)).toMatchObject(
        mode === "rewritten"
          ? [{ message: "edited" }]
          : mode === "partial"
            ? [{ message: "gamma" }]
            : [],
      );
    },
  );

  it.each(["the rest", "updated ending"])(
    "resumes a streamed caption with %s",
    async (remainder) => {
      const text = "First 🦞 the rest";
      await runFlow({
        ...topic,
        reply: {
          ...visibleReply(text + "\nMEDIA:" + file),
          finalParts: [{ text: "", mediaUrls: [file] }],
          streamedParts: [
            {
              sourceText: text,
              mediaUrls: [file],
              delivery: {
                status: "pending",
                route: undefined,
                mediaRoutes: [route],
                captionRemainder: remainder,
              },
            },
          ],
        },
      });
      const sends = gatewayCalls.filter((c) => c.method === "send");
      expect(sends).toMatchObject([{ params: { message: remainder, threadId: "554" } }]);
      expect(sends[0]?.params).not.toHaveProperty("mediaUrls");
    },
  );

  it.each(["final", "block", "rewritten", "removed", "added final", "added block"])(
    "retries a retained file (%s)",
    async (mode) => {
      const rewritten = mode === "rewritten";
      const removed = mode === "removed";
      const final = mode.endsWith("final");
      const added = mode.startsWith("added");
      await runFlow({
        ...topic,
        reply: {
          ...(rewritten || removed
            ? visibleReply("Original")
            : { status: "ok" as const, terminalReply: { disposition: "empty" as const } }),
          streamedParts: final
            ? []
            : [
                {
                  sourceText: mode.endsWith("block") ? "" : "Original",
                  approvedText: added || rewritten ? "Revised" : removed ? "" : undefined,
                  mediaUrls: [file],
                },
              ],
          finalParts:
            final || rewritten ? [{ text: added ? "Revised" : "", mediaUrls: [file] }] : [],
        },
      });
      const sends = gatewayCalls.filter((c) => c.method === "send").map((c) => c.params);
      expect(sends).toMatchObject([
        ...(rewritten ? [{ message: "Revised", threadId: "554" }] : []),
        { message: added ? "Revised" : "", mediaUrls: [file], threadId: "554" },
      ]);
    },
  );

  it.each(["block veto", "final veto", "added caption", "rewritten caption", "unchanged caption"])(
    "keeps approved parts independent with %s",
    async (mode) => {
      const veto = { status: "rejected" as const };
      const caption = mode.endsWith("caption");
      await runFlow({
        ...topic,
        reply: {
          ...visibleReply("Done"),
          streamedParts: [
            {
              sourceText:
                mode === "rewritten caption"
                  ? "Original"
                  : mode === "unchanged caption"
                    ? "Log"
                    : "",
              mediaUrls: [file],
              approvedText: caption && mode !== "unchanged caption" ? "Log" : undefined,
              delivery: mode === "block veto" ? veto : undefined,
            },
          ],
          finalParts: [
            {
              text: "Done",
              mediaUrls: caption ? [] : [file],
              delivery: mode === "final veto" ? veto : undefined,
            },
          ],
        },
      });
      const sends = gatewayCalls.filter((c) => c.method === "send").map((c) => c.params);
      expect(sends).toMatchObject(
        caption
          ? [{ message: "Done" }, { message: "Log", mediaUrls: [file] }]
          : [{ message: mode === "final veto" ? "" : "Done", mediaUrls: [file] }],
      );
    },
  );

  it.each(["confirmed", "vetoed", "file"])("keeps later occurrences aligned (%s)", async (mode) => {
    const { sha256Hex } = await import("@openclaw/normalization-core/node-crypto");
    const veto = { status: "rejected" as const };
    const repeated = { text: "", mediaUrls: [file] };
    await runFlow({
      ...topic,
      reply: {
        ...(mode === "file"
          ? { status: "ok" as const, terminalReply: { disposition: "empty" as const } }
          : visibleReply("alpha beta")),
        finalParts:
          mode === "file"
            ? [repeated, { ...repeated, delivery: sent }]
            : [{ text: "alpha" }, { text: "beta" }],
        streamedParts:
          mode === "file"
            ? [
                { sourceText: "", mediaUrls: [file], delivery: veto },
                { sourceText: "", mediaUrls: [file], delivery: sent },
              ]
            : [
                {
                  sourceText:
                    mode === "confirmed" ? "beta" : { length: 4, digest: sha256Hex("beta") },
                  mediaUrls: [],
                  delivery: mode === "confirmed" ? sent : veto,
                },
              ],
      },
    });
    expect(gatewayCalls.filter((c) => c.method === "send").map((c) => c.params)).toMatchObject([
      mode === "file" ? { mediaUrls: [file] } : { message: "alpha" },
    ]);
  });

  it.each(["split", "revised"])(
    "subtracts a confirmed stream prefix from %s finals",
    async (mode) => {
      await runFlow({
        ...topic,
        reply: {
          ...visibleReply("alpha beta"),
          streamedParts: [{ sourceText: "alpha", mediaUrls: [], delivery: sent }],
          finalParts:
            mode === "split" ? [{ text: "alpha" }, { text: "beta" }] : [{ text: "alpha revised" }],
        },
      });
      expect(gatewayCalls.filter((c) => c.method === "send")).toMatchObject([
        { params: { message: mode === "split" ? "beta" : "revised" } },
      ]);
    },
  );

  it("keeps a replaced attachment out of terminal recovery", async () => {
    const remaining = "https://example.org/other.png";
    await runFlow({
      ...topic,
      reply: {
        ...visibleReply("done\nMEDIA:" + file + "\nMEDIA:" + remaining),
        streamedParts: [
          {
            sourceText: "done",
            mediaUrls: ["https://example.org/new.png"],
            sourceMediaUrls: [file],
            delivery: sent,
          },
        ],
      },
    });
    expect(gatewayCalls.filter((c) => c.method === "send")).toMatchObject([
      { params: { mediaUrls: [remaining] } },
    ]);
  });

  it.each([
    "longer word",
    "independent",
    "unattributed",
    "same message",
    "confirmed elsewhere",
    "sent independent",
    "sent same",
  ])("attributes a streamed prefix (%s)", async (mode) => {
    const sameMessage = mode === "same message" || mode === "sent same";
    const { sha256Hex } = await import("@openclaw/normalization-core/node-crypto");
    const confirmed = mode === "confirmed elsewhere" || mode.startsWith("sent ");
    const text =
      mode === "confirmed elsewhere" || mode === "longer word"
        ? "Building finished"
        : "Build finished";
    await runFlow({
      ...topic,
      reply: {
        ...visibleReply(text),
        streamedParts: [
          {
            assistantMessageIndex: 5,
            sourceText: confirmed ? "Build" : { length: 5, digest: sha256Hex("Build") },
            mediaUrls: [],
            delivery: confirmed ? sent : { status: "rejected" },
          },
        ],
        finalParts: [
          {
            text,
            assistantMessageIndex: sameMessage ? 5 : mode === "unattributed" ? undefined : 6,
          },
        ],
      },
    });
    expect(requireGatewayCall("send").params).toMatchObject({
      message: sameMessage ? "finished" : text,
    });
  });

  it.each([true, false])(
    "respects a text-only fallback at the retry destination (%s)",
    async (same) => {
      const text = "Results";
      await runFlow({
        ...topic,
        reply: {
          ...visibleReply(text),
          finalParts: [
            {
              text,
              mediaUrls: [file],
              delivery: { ...(same ? sent : elsewhere), mediaRoutes: [] },
            },
          ],
        },
      });
      expect(gatewayCalls.filter((c) => c.method === "send").map((c) => c.params)).toMatchObject(
        same ? [] : [{ message: text, mediaUrls: [file] }],
      );
    },
  );

  it("limits a stream veto to the matching occurrence", async () => {
    const rejected = { status: "rejected" as const };
    await runFlow({
      ...topic,
      reply: {
        status: "ok",
        terminalReply: { disposition: "empty" },
        streamedParts: [
          { sourceText: "", mediaUrls: [file], delivery: rejected },
          { sourceText: "", mediaUrls: [file] },
        ],
      },
    });
    await runFlow({
      ...topic,
      reply: {
        ...visibleReply("Finished"),
        streamedParts: [{ sourceText: "Checking", mediaUrls: [], delivery: rejected }],
        finalParts: [{ text: "Finished" }],
      },
    });
    expect(gatewayCalls.filter((c) => c.method === "send").map((c) => c.params)).toMatchObject([
      { mediaUrls: [file] },
      { message: "Finished" },
    ]);
  });

  it.each([true, false])(
    "keeps a removed caption out of a file retry (preview %s)",
    async (preview) => {
      await runFlow({
        ...topic,
        reply: {
          ...visibleReply("Removed caption"),
          streamedParts: preview
            ? [{ sourceText: "", mediaUrls: ["https://example.org/preview.png"], delivery: sent }]
            : [],
          finalParts: [{ text: "", mediaUrls: [file] }],
        },
      });
      expect(gatewayCalls.filter((c) => c.method === "send")).toMatchObject([
        { params: { message: "", mediaUrls: [file] } },
      ]);
    },
  );

  it("keeps an accepted or vetoed stream prefix out of an eligible final retry", async () => {
    const text = "alpha beta";
    for (const delivery of [sent, { status: "rejected" as const }]) {
      await runFlow({
        ...topic,
        reply: {
          ...visibleReply(text),
          streamedParts: [{ sourceText: "alpha", mediaUrls: [], delivery }],
          finalParts: [{ text }],
        },
      });
    }
    expect(gatewayCalls.filter((c) => c.method === "send").map((c) => c.params)).toMatchObject([
      { message: "beta" },
      { message: "beta" },
    ]);
  });

  it.each([
    { start: 0, covered: [0, 1, 2], caption: false, expected: "" },
    { start: 4, covered: [0, 1, 2], caption: false, expected: "alpha beta gamma" },
    { start: 0, covered: [1], caption: true, expected: "alpha gamma" },
    { start: 0, covered: [2], caption: false, expected: "alpha beta" },
  ])(
    "sends only uncovered text and media across streamed message boundaries ($expected)",
    async ({ start, covered, caption, expected }) => {
      const text = "alpha beta gamma";
      const streamedParts = text.split(" ").map((sourceText, i) => ({
        sourceText,
        mediaUrls: [],
        assistantMessageIndex: i * 2,
        assistantMessageStartIndex: i === 2 ? start : 0,
        delivery: covered.includes(i) ? sent : elsewhere,
      }));
      await runFlow({
        ...topic,
        reply: {
          ...visibleReply(text + "\nMEDIA:" + file),
          streamedParts,
          finalParts: caption ? [{ text, mediaUrls: [file], delivery: elsewhere }] : [],
        },
      });
      expect(gatewayCalls.filter((c) => c.method === "send")).toMatchObject([
        { params: { message: expected, mediaUrls: [file], threadId: "554" } },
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
    { terminalReply: { disposition: "empty" as const, code: "message-tool-not-called" as const } },
    {
      terminalReply: { disposition: "visible" as const, text: "HEARTBEAT_OK" },
      replyText: "HEARTBEAT_OK",
    },
  ])("does not deliver silent completion or the exact heartbeat acknowledgement", async (reply) => {
    await runFlow({
      requesterChannel: "discord",
      runId: "run-silent",
      reply: { status: "ok", ...reply, finalParts: [{ text: "", mediaUrls: [file] }] },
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
