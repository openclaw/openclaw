import { describe, expect, it } from "vitest";
import {
  hasCompletedSourceReplyDeliveryEvidence,
  hasVisibleOutboundDeliveryEvidence,
  resolveExplicitFinalSourceReplyDeliveryEvidence,
  sentNothing,
} from "./delivery-evidence.js";
import { hasVisibleAgentPayload } from "./message-visibility.js";

describe("explicit final source-reply delivery evidence", () => {
  it("distinguishes progress from a delivered final reply", () => {
    expect(
      resolveExplicitFinalSourceReplyDeliveryEvidence({
        messagingToolSentTargets: [{ sourceReplyFinal: false }],
      }),
    ).toBe(false);
    expect(
      resolveExplicitFinalSourceReplyDeliveryEvidence({
        messagingToolSentTargets: [{ sourceReplyFinal: false }, { sourceReplyFinal: true }],
      }),
    ).toBe(true);
    expect(
      resolveExplicitFinalSourceReplyDeliveryEvidence({
        messagingToolSourceReplyPayloads: [{ sourceReplyFinal: true }],
      }),
    ).toBe(true);
  });

  it("returns undefined for legacy telemetry without final markers", () => {
    expect(
      resolveExplicitFinalSourceReplyDeliveryEvidence({
        messagingToolSourceReplyPayloads: [{ text: "legacy reply" }],
      }),
    ).toBeUndefined();
  });

  it.each([
    { name: "legacy", final: undefined, state: undefined, delivered: true },
    { name: "explicit progress", final: false, state: undefined, delivered: false },
    { name: "explicit final", final: true, state: undefined, delivered: true },
    { name: "earlier input", final: true, state: "missing", delivered: false },
  ] as const)("honors $name evidence over coarse send flags", ({ final, state, delivered }) => {
    expect(
      hasCompletedSourceReplyDeliveryEvidence({
        sourceReplyDelivered: true,
        didDeliverSourceReplyViaMessageTool: true,
        sourceReplyDeliveryState: state,
        messagingToolSentTargets: final === undefined ? [] : [{ sourceReplyFinal: final }],
      }),
    ).toBe(delivered);
  });
});

describe("visible messaging-tool delivery evidence", () => {
  it("keeps the coarse flag when detailed delivery metadata is unavailable", () => {
    expect(hasVisibleOutboundDeliveryEvidence({ didSendViaMessagingTool: true })).toBe(true);
  });

  it("lets detailed metadata disprove a coarse send flag", () => {
    expect(
      hasVisibleOutboundDeliveryEvidence({
        didSendViaMessagingTool: true,
        messagingToolSentTexts: ["  "],
        messagingToolSentMediaUrls: ["\t"],
        messagingToolSentTargets: [{ text: "\n" }],
      }),
    ).toBe(false);
  });

  it("keeps rich delivery evidence when accompanying text is blank", () => {
    expect(
      hasVisibleOutboundDeliveryEvidence({
        didSendViaMessagingTool: true,
        messagingToolSentTexts: [],
        messagingToolSentMediaUrls: [],
        messagingToolSentTargets: [{ text: "  ", hasRichContent: true }],
      }),
    ).toBe(true);
  });
});

describe("hasVisibleAgentPayload attachment recursion", () => {
  it("finds nested media while rejecting blank and malformed attachments", () => {
    const invalidAttachments = [
      null,
      42,
      { mediaUrl: " ", mediaUrls: [null, 42, "\t"], path: "", url: "\n", filePath: " " },
      Object.assign([], { url: "https://example.com/ignored-array.png" }),
      Object.assign([], { mediaUrl: "/tmp/ignored-array.png" }),
    ];
    expect(hasVisibleAgentPayload({ payloads: [{ attachments: invalidAttachments }] })).toBe(false);
    for (const attachment of [
      { mediaUrl: "https://example.com/child.png" },
      { attachments: [{ filePath: "/tmp/grandchild.jpg" }] },
    ]) {
      expect(
        hasVisibleAgentPayload({
          payloads: [{ attachments: [...invalidAttachments, attachment] }],
        }),
      ).toBe(true);
    }
  });

  it("does not overflow on a mutual attachments cycle", () => {
    const a: Record<string, unknown> = {};
    const b: Record<string, unknown> = {};
    a.attachments = [b];
    b.attachments = [a];

    const result = { payloads: [{ attachments: [a] }] };
    expect(hasVisibleAgentPayload(result)).toBe(false);
    b.mediaUrl = "https://example.com/b.png";
    expect(hasVisibleAgentPayload(result)).toBe(true);
  });
});

describe("sentNothing", () => {
  const ran = (agentHarnessId: string, ...tools: string[]) => ({
    meta: { agentMeta: { agentHarnessId }, toolSummary: { calls: tools.length, tools } },
  });
  it.each([
    ["no tools", ran("openclaw"), true],
    ["other tools", ran("copilot", "read"), true],
    ["a listed inner read", ran("openclaw", "read", "dispatch_action", "exec"), true],
    ["a listed inner message call", ran("openclaw", "message", "dispatch_action"), false],
    ["a reaction", ran("openclaw", "message"), false],
    ...["exec", "wait", "dispatch_action", "mcp__openclaw__dispatch_action"].map(
      (tool) => [`${tool} hiding its inner calls`, ran("copilot", tool), false] as const,
    ),
    [
      "a sent message",
      { ...ran("openclaw"), messagingToolSentTexts: ["hi"], didSendViaMessagingTool: true },
      false,
    ],
    ["a source reply", { ...ran("openclaw"), didDeliverSourceReplyViaMessageTool: true }, false],
    ["an agent that doesn't report its tools", { meta: {} }, false],
  ] as const)("%s", (_name, result, expected) => {
    expect(sentNothing(result)).toBe(expected);
  });
});
