import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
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
  const rejected = { status: "rejected" as const };
  const file = "https://example.org/result.png";
  const upload = { text: "", mediaUrls: [file] };
  const streamedFile = { sourceText: "", mediaUrls: [file] };
  type Answer = NonNullable<FlowOptions["reply"]>;
  async function retry(
    text: string,
    streamedParts: Answer["streamedParts"],
    finalParts: Answer["finalParts"] = [],
  ) {
    const start = gatewayCalls.length;
    const terminal = text
      ? visibleReply(text)
      : { status: "ok" as const, terminalReply: { disposition: "empty" as const } };
    await runFlow({ ...topic, reply: { ...terminal, streamedParts, finalParts } });
    return gatewayCalls
      .slice(start)
      .filter((call) => call.method === "send")
      .map((call) => call.params);
  }
  function block(
    sourceText: string,
    delivery?: typeof sent | typeof pending | typeof rejected,
    assistantMessageIndex?: number,
  ) {
    const compact = sourceText.replace(/\s+/gu, "");
    const value =
      delivery?.status === "rejected"
        ? {
            length: Array.from(compact).length,
            digest: sha256Hex(sourceText.trim().replace(/\s+/gu, " ")),
          }
        : sourceText;
    return { sourceText: value, mediaUrls: [], delivery, assistantMessageIndex };
  }
  it.each(["confirmed", "unsent", "unrelated"])(
    "reconciles a %s stream with approved text",
    async (mode) => {
      const text = mode === "unrelated" ? "Finished" : "Original revised";
      const calls =
        mode === "unrelated"
          ? await retry(text, [block("Checking", rejected), block(text)])
          : await retry(
              text,
              [
                {
                  ...streamedFile,
                  sourceText: "Original",
                  approvedText: text,
                  delivery: mode === "confirmed" ? sent : undefined,
                },
              ],
              [{ ...upload, text }],
            );
      expect(calls).toMatchObject(mode === "confirmed" ? [] : [{ message: text }]);
    },
  );
  it.each(["one delivered", "both owed", "first vetoed"])(
    "keeps repeated stream occurrences independent (%s)",
    async (mode) => {
      const digest = sha256Hex("Same");
      const calls =
        mode === "first vetoed"
          ? await retry(
              "Same",
              [{ ...block("", rejected), sourceText: { length: 4, digest } }, block("Same")],
              [{ text: "", delivery: rejected, rejectedTextDigest: digest }, { text: "Same" }],
            )
          : await retry("", [
              { ...streamedFile, delivery: mode === "one delivered" ? sent : undefined },
              streamedFile,
            ]);
      expect(calls).toMatchObject(
        mode === "first vetoed"
          ? [{ message: "Same" }]
          : Array.from({ length: mode === "both owed" ? 2 : 1 }, () => ({ mediaUrls: [file] })),
      );
    },
  );
  it("respects a plugin veto, confirmed delivery and queue custody for each part in a topic", async () => {
    const calls = await retry(
      "Report",
      [],
      [
        { text: "Hidden", delivery: rejected },
        { text: "Uploaded", delivery: sent },
        { ...upload, text: "Report", delivery: { ...pending, mediaRoutes: [undefined] } },
        {
          ...upload,
          text: "Missing caption",
          delivery: { ...pending, route: undefined, mediaRoutes: [route] },
        },
        { text: "Another topic", delivery: elsewhere },
      ],
    );
    expect(calls).toMatchObject([
      { message: "", mediaUrls: [file], threadId: "554" },
      { message: "Missing caption", threadId: "554" },
      { message: "Another topic", threadId: "554", channel: "telegram", to: "-100123" },
    ]);
    expect(calls[1]).not.toHaveProperty("mediaUrls");
  });
  it.each(["confirmed", "vetoed", "rewritten", "partial", "middle confirmed", "middle vetoed"])(
    "intersects a pending final caption with a %s stream",
    async (mode) => {
      const text = "alpha beta gamma";
      const middle = mode.startsWith("middle");
      const captionRemainder = middle ? "beta" : mode === "rewritten" ? "edited" : "beta gamma";
      const stream = text
        .split(" ")
        .map((word) =>
          block(
            word,
            (mode === "vetoed" || mode === "middle vetoed") && word !== "alpha"
              ? rejected
              : mode === "partial" && word === "gamma"
                ? undefined
                : sent,
            5,
          ),
        );
      const calls = await retry(text, stream, [
        {
          ...upload,
          text,
          assistantMessageIndex: 5,
          delivery: middle
            ? { ...pending, mediaRoutes: [], captionRemainder }
            : { ...pending, route: undefined, mediaRoutes: [route], captionRemainder },
        },
      ]);
      expect(calls).toMatchObject(
        mode === "rewritten"
          ? [{ message: "edited" }]
          : mode === "partial"
            ? [{ message: "gamma" }]
            : [],
      );
    },
  );
  it.each(["online", "on line", "on   line"])(
    "checks internal veto boundaries in %s",
    async (word) => {
      const text = "Status: " + word + " now";
      const calls = await retry(
        text,
        [block("on line", rejected, 5)],
        [{ text, assistantMessageIndex: 5 }],
      );
      expect(calls).toMatchObject([{ message: word === "online" ? text : "Status: now" }]);
    },
  );
  it.each(["vetoed", "rewritten", "already revised", "confirmed revision", "different message"])(
    "keeps a %s block separate after inserted text",
    async (mode) => {
      const confirmed = mode === "confirmed revision";
      const revised = confirmed || mode === "already revised";
      const text = revised ? "alpha middle updated" : "alpha middle beta";
      const second =
        mode === "rewritten" || revised
          ? { ...block("beta", confirmed ? sent : undefined, 5), approvedText: "updated" }
          : block("beta", rejected, mode === "different message" ? 6 : 5);
      const calls = await retry(
        text,
        [block("alpha", sent, 5), second],
        [{ text, assistantMessageIndex: 5 }],
      );
      expect(calls).toMatchObject([
        {
          message:
            confirmed || mode === "vetoed"
              ? "middle"
              : mode === "different message"
                ? "middle beta"
                : "middle updated",
        },
      ]);
    },
  );
  it("keeps the approved spacing in a pending caption before a later suffix", async () => {
    const text = "alpha be ta is ready";
    const delivery = {
      ...pending,
      route: undefined,
      mediaRoutes: [route],
      captionRemainder: "beta",
    };
    const calls = await retry(
      text,
      [
        {
          ...streamedFile,
          sourceText: "alpha be ta",
          approvedText: "alpha beta",
          assistantMessageIndex: 5,
          delivery,
        },
      ],
      [{ ...upload, text, assistantMessageIndex: 5 }],
    );
    expect(calls).toMatchObject([{ message: "beta is ready" }]);
    expect(calls[0]).not.toHaveProperty("mediaUrls");
  });
  it.each([undefined, "revised"])(
    "keeps a distinct word after approval (%s)",
    async (approvedText) => {
      const text = "Status: online now";
      expect(
        await retry(
          text,
          [{ ...block("on line", sent, 5), approvedText }],
          [{ text, assistantMessageIndex: 5 }],
        ),
      ).toMatchObject([{ message: text }]);
    },
  );
  it.each([
    ["Download Hidden. Done", undefined, "Download. Done"],
    ["Download Hidden. Done", "Revised", "Download Revised. Done"],
    ["Download (Hidden). Done", undefined, expect.not.stringContaining("Hidden")],
    ["Download (Hidden). Done", "Revised", "Download (Revised). Done"],
  ] as const)(
    "matches a word before punctuation in %s (%s)",
    async (text, approvedText, message) => {
      const part = approvedText
        ? { ...block("Hidden", undefined, 5), approvedText }
        : block("Hidden", rejected, 5);
      expect(await retry(text, [part], [{ text, assistantMessageIndex: 5 }])).toMatchObject([
        { message },
      ]);
    },
  );
  it("respects confirmed words after an insertion in a terminal-only final", async () => {
    const calls = await retry("alpha middle beta", [
      block("alpha", sent, 5),
      block("beta", sent, 5),
    ]);
    expect(calls).toMatchObject([{ message: "middle" }]);
  });
  it("matches the earliest owned occurrence before a later part start", async () => {
    const calls = await retry(
      "Intro alpha hidden alpha",
      [block("alpha", sent, 5), block("hidden", rejected, 5)],
      [
        { text: "Intro alpha hidden", assistantMessageIndex: 5 },
        { text: "alpha", assistantMessageIndex: 5 },
      ],
    );
    expect(calls).toMatchObject([{ message: "Intro" }, { message: "alpha" }]);
  });
  it("keeps an independent rewrite separate from a longer word", async () => {
    const text = "Building finished";
    const calls = await retry(
      text,
      [{ ...block("Build", undefined, 5), approvedText: "Compile" }],
      [{ text, assistantMessageIndex: 5 }],
    );
    expect(calls).toMatchObject([{ message: "Compile" }, { message: text }]);
  });
  it.each(["block", "final"])("keeps a pending keyboard out of a plain %s retry", async (mode) => {
    const text = "alpha beta";
    const delivery = { status: "routed" as const };
    const calls =
      mode === "block"
        ? await retry(text, [{ ...streamedFile, sourceText: text, delivery }], [upload])
        : await retry(text, [], [{ ...upload, text, delivery }]);
    expect(calls).toEqual([]);
  });
  it.each([
    ["Build", "Building finished", "Building finished"],
    ["Build", "Status: Building finished", "Status: Building finished"],
    ["Build", "Status: Build finished", "Status: finished"],
    ["line", "Status: back online", "Status: back online"],
    ["line", "Status: back on line", "Status: back on"],
  ])("matches a vetoed word %s in %s", async (word, text, expected) => {
    expect(await retry(text, [block(word, rejected, 5)])).toMatchObject([{ message: expected }]);
  });
  it("keeps a longer word after a delivered prefix", async () => {
    const stream = [block("alpha", sent, 5), block("Build", rejected, 5)];
    expect(await retry("alpha Building finished", stream)).toMatchObject([
      { message: "Building finished" },
    ]);
  });
  it("uses the source occurrence before a confirmed rewrite", async () => {
    const text = "Allowed Hidden";
    const stream = { ...block("Hidden", sent, 5), approvedText: "Allowed" };
    expect(await retry(text, [stream], [{ text, assistantMessageIndex: 5 }])).toMatchObject([
      { message: "Allowed" },
    ]);
  });
  const outsideMiddle: [number, number][] = [
    [0, 5],
    [9, 14],
  ];
  it.each<[string, string, [number, number][]?, string?, string?]>([
    ["alpha beta", "beta"],
    ["alpha beta gamma", "beta", [[5, 9]]],
    ["alpha beta gamma", "alpha gamma", outsideMiddle, "beta gamma", "gamma"],
  ])(
    "intersects stream and final pages in %s (%s)",
    async (text, captionRemainder, captionRanges, final, expected) => {
      const sentFile = { ...pending, route: undefined, mediaRoutes: [route] };
      const delivery = { ...sentFile, captionRemainder, captionRanges };
      const stream = { ...streamedFile, sourceText: text, delivery };
      const receipt = final ? { ...sentFile, captionRemainder: final } : delivery;
      const calls = await retry(text, [stream], [{ ...upload, text, delivery: receipt }]);
      expect(calls).toMatchObject([{ message: expected ?? captionRemainder }]);
      expect(calls[0]).not.toHaveProperty("mediaUrls");
    },
  );
  it.each(["confirmed", "vetoed"])("keeps a %s block out of a disjoint caption", async (mode) => {
    const text = "First middle last";
    const calls = await retry(
      text,
      [block("First", mode === "confirmed" ? sent : rejected, 5)],
      [
        {
          ...upload,
          text,
          assistantMessageIndex: 5,
          delivery: {
            ...pending,
            route: undefined,
            mediaRoutes: [route],
            captionRemainder: "First last",
            captionRanges: [
              [0, 5],
              [11, 15],
            ],
          },
        },
      ],
    );
    expect(calls).toMatchObject([{ message: "last" }]);
  });
  it.each(["the rest", "updated ending"])(
    "resumes a streamed caption with %s",
    async (captionRemainder) => {
      const sourceText = "First 🦞 the rest";
      const delivery = { ...pending, route: undefined, mediaRoutes: [route], captionRemainder };
      const calls = await retry(
        sourceText + "\nMEDIA:" + file,
        [{ ...streamedFile, sourceText, delivery }],
        [upload],
      );
      expect(calls).toMatchObject([{ message: captionRemainder, threadId: "554" }]);
      expect(calls[0]).not.toHaveProperty("mediaUrls");
    },
  );
  it.each(["final", "block", "rewritten", "removed", "added final", "added block"])(
    "retries a retained file (%s)",
    async (mode) => {
      const rewritten = mode === "rewritten",
        removed = mode === "removed",
        final = mode.endsWith("final"),
        added = mode.startsWith("added");
      const sourceText = mode.endsWith("block") ? "" : "Original";
      const approvedText = added || rewritten ? "Revised" : removed ? "" : undefined;
      const calls = await retry(
        rewritten || removed ? "Original" : "",
        final ? [] : [{ ...streamedFile, sourceText, approvedText }],
        final || rewritten ? [{ ...upload, text: added ? "Revised" : "" }] : [],
      );
      expect(calls).toMatchObject([
        ...(rewritten ? [{ message: "Revised", threadId: "554" }] : []),
        { message: added ? "Revised" : "", mediaUrls: [file], threadId: "554" },
      ]);
    },
  );
  it.each(["block veto", "final veto", "added caption", "rewritten caption", "unchanged caption"])(
    "keeps approved parts independent with %s",
    async (mode) => {
      const caption = mode.endsWith("caption");
      const sourceText =
        mode === "rewritten caption" ? "Original" : mode === "unchanged caption" ? "Log" : "";
      const approvedText = caption && mode !== "unchanged caption" ? "Log" : undefined;
      const calls = await retry(
        "Done",
        [
          {
            ...streamedFile,
            sourceText,
            approvedText,
            delivery: mode === "block veto" ? rejected : undefined,
          },
        ],
        [
          {
            text: "Done",
            mediaUrls: caption ? [] : [file],
            delivery: mode === "final veto" ? rejected : undefined,
          },
        ],
      );
      expect(calls).toMatchObject(
        caption
          ? [{ message: "Done" }, { message: "Log", mediaUrls: [file] }]
          : [{ message: mode === "final veto" ? "" : "Done", mediaUrls: [file] }],
      );
    },
  );
  it.each(["confirmed", "vetoed", "file"])("keeps later occurrences aligned (%s)", async (mode) => {
    const calls =
      mode === "file"
        ? await retry(
            "",
            [
              { ...streamedFile, delivery: rejected },
              { ...streamedFile, delivery: sent },
            ],
            [upload, { ...upload, delivery: sent }],
          )
        : await retry(
            "alpha beta",
            [
              mode === "confirmed"
                ? block("beta", sent)
                : { ...block("", rejected), sourceText: { length: 4, digest: sha256Hex("beta") } },
            ],
            [{ text: "alpha" }, { text: "beta" }],
          );
    expect(calls).toMatchObject([mode === "file" ? { mediaUrls: [file] } : { message: "alpha" }]);
  });
  it.each(["split", "revised"])(
    "subtracts a confirmed stream prefix from %s finals",
    async (mode) => {
      const calls = await retry(
        "alpha beta",
        [block("alpha", sent)],
        mode === "split" ? [{ text: "alpha" }, { text: "beta" }] : [{ text: "alpha revised" }],
      );
      expect(calls).toMatchObject([{ message: mode === "split" ? "beta" : "revised" }]);
    },
  );
  it("keeps a replaced attachment out of terminal recovery", async () => {
    const remaining = "https://example.org/other.png";
    const calls = await retry("done\nMEDIA:" + file + "\nMEDIA:" + remaining, [
      {
        sourceText: "done",
        mediaUrls: ["https://example.org/new.png"],
        sourceMediaUrls: [file],
        delivery: sent,
      },
    ]);
    expect(calls).toMatchObject([{ mediaUrls: [remaining] }]);
  });
  it.each([
    ["longer word", false, "Building finished", 6],
    ["confirmed longer word", true, "Building finished", 5],
    ["same message longer word", false, "Building finished", 5],
    ["independent", false, "Build finished", 6],
    ["unattributed", false, "Build finished", undefined],
    ["same message", false, "Build finished", 5],
    ["confirmed elsewhere", true, "Building finished", 6],
    ["sent independent", true, "Build finished", 6],
    ["sent same", true, "Build finished", 5],
  ] as const)(
    "attributes a streamed prefix (%s)",
    async (_mode, confirmed, text, assistantMessageIndex) => {
      const calls = await retry(
        text,
        [block("Build", confirmed ? sent : rejected, 5)],
        [{ text, assistantMessageIndex }],
      );
      expect(calls).toMatchObject([
        { message: assistantMessageIndex === 5 && text === "Build finished" ? "finished" : text },
      ]);
    },
  );
  it.each([true, false])(
    "respects a text-only fallback at the retry destination (%s)",
    async (same) => {
      const text = "Results";
      const calls = await retry(
        text,
        [],
        [{ ...upload, text, delivery: { ...(same ? sent : elsewhere), mediaRoutes: [] } }],
      );
      expect(calls).toMatchObject(same ? [] : [{ message: text, mediaUrls: [file] }]);
    },
  );
  it("limits a stream veto to the matching occurrence", async () => {
    expect(await retry("", [{ ...streamedFile, delivery: rejected }, streamedFile])).toMatchObject([
      { mediaUrls: [file] },
    ]);
    expect(
      await retry("Finished", [block("Checking", rejected)], [{ text: "Finished" }]),
    ).toMatchObject([{ message: "Finished" }]);
  });
  it.each([true, false])(
    "keeps a removed caption out of a file retry (preview %s)",
    async (preview) => {
      const calls = await retry(
        "Removed caption",
        preview
          ? [{ sourceText: "", mediaUrls: ["https://example.org/preview.png"], delivery: sent }]
          : [],
        [upload],
      );
      expect(calls).toMatchObject([{ message: "", mediaUrls: [file] }]);
    },
  );
  it.each([
    { start: 0, covered: [0, 1, 2], caption: false, expected: "" },
    { start: 4, covered: [0, 1, 2], caption: false, expected: "alpha beta gamma" },
    { start: 0, covered: [1], caption: true, expected: "alpha gamma" },
    { start: 0, covered: [2], caption: false, expected: "alpha beta" },
  ])(
    "sends only uncovered text and media across streamed message boundaries ($expected)",
    async ({ start, covered, caption, expected }) => {
      const text = "alpha beta gamma";
      const stream = text.split(" ").map((word, i) => ({
        sourceText: word,
        mediaUrls: [],
        delivery: covered.includes(i) ? sent : elsewhere,
        assistantMessageIndex: i * 2,
        assistantMessageStartIndex: i === 2 ? start : 0,
      }));
      const calls = await retry(
        text + "\nMEDIA:" + file,
        stream,
        caption ? [{ ...upload, text, delivery: elsewhere }] : [],
      );
      expect(calls).toMatchObject([{ message: expected, mediaUrls: [file], threadId: "554" }]);
    },
  );

  it("pairs identical vetoes with the owning final", async () => {
    const text = "Build ready";
    const calls = await retry(
      text,
      [block(text, rejected, 5), block(text, rejected, 6)],
      [
        { text, assistantMessageIndex: 5, delivery: { ...pending, route: undefined } },
        {
          text: "",
          assistantMessageIndex: 6,
          delivery: rejected,
          rejectedTextDigest: sha256Hex(text),
        },
      ],
    );
    expect(calls).toEqual([]);
  });

  it("retries an earlier file block before its same-message final", async () => {
    const text = "Verification passed";
    const calls = await retry(
      text,
      [{ ...streamedFile, sourceText: "See build log", assistantMessageIndex: 5 }],
      [{ text, assistantMessageIndex: 5 }],
    );
    expect(calls).toMatchObject([
      { message: "See build log", mediaUrls: [file] },
      { message: text },
    ]);
  });
  it.each(["explicit", "terminal", "media-only"])(
    "preserves the order of an unsent block and a later %s final",
    async (mode) => {
      const text = "Verification passed",
        earlier = "Artifact A is ready";
      const calls = await retry(
        text,
        [block(earlier, undefined, 5), ...(mode !== "explicit" ? [block(text, undefined, 6)] : [])],
        mode === "terminal"
          ? []
          : [{ ...(mode === "explicit" ? { text } : upload), assistantMessageIndex: 6 }],
      );
      expect(calls).toMatchObject([
        { message: earlier },
        { message: text },
        ...(mode === "media-only" ? [{ message: "", mediaUrls: [file] }] : []),
      ]);
    },
  );
  it.each(["missing", "confirmed", "vetoed", "held"])(
    "recovers independent text (%s)",
    async (mode) => {
      const text = "Verification passed";
      const source = "Artifact A is ready";
      const delivery =
        mode === "missing"
          ? undefined
          : mode === "held"
            ? pending
            : mode === "confirmed"
              ? sent
              : rejected;
      const calls = await retry(
        text,
        [block(source, delivery, 5)],
        [{ text, assistantMessageIndex: 6, delivery: sent }],
      );
      expect(calls).toMatchObject(mode === "missing" ? [{ message: source, threadId: "554" }] : []);
    },
  );
  it.each(["earlier", "crossing", "file"])(
    "respects the owner of each final (%s)",
    async (mode) => {
      const first = block("A", sent, 5);
      const second = block("B", sent, 6);
      const stream =
        mode === "file"
          ? [{ ...first, mediaUrls: [file] }]
          : mode === "crossing"
            ? [block("AB", sent, 5)]
            : [first, second];
      const calls = await retry("AB", stream, [
        { text: "A", assistantMessageIndex: 5 },
        { text: "B", assistantMessageIndex: 6, ...(mode === "file" ? { mediaUrls: [file] } : {}) },
      ]);
      if (mode === "earlier") {
        expect(calls).toEqual([]);
      } else {
        expect(calls).toContainEqual(
          expect.objectContaining({
            message: "B",
            ...(mode === "file" ? { mediaUrls: [file] } : {}),
          }),
        );
      }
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
