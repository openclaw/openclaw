import { describe, expect, it } from "vitest";
import { stripThoughtSignatures } from "./thinking-signatures.js";

describe("stripThoughtSignatures", () => {
  it("preserves thinkingSignature while still stripping invalid thought signatures", () => {
    // Providers use camel-case thinkingSignature for signed reasoning, while
    // OpenClaw-style thoughtSignature fields are internal and must be stripped.
    const thinkingBlock = {
      type: "thinking",
      thinking: "internal",
      thinkingSignature: "keep_me",
      thoughtSignature: "msg_123",
    };
    const redactedBlock = {
      type: "redacted_thinking",
      redacted_thinking: "...",
      thinkingSignature: "keep_me_too",
      thoughtSignature: "msg_456",
    };
    const textBlock = {
      type: "text",
      text: "visible",
      thoughtSignature: "msg_789",
    };

    const result = stripThoughtSignatures([thinkingBlock, redactedBlock, textBlock], {
      includeCamelCase: true,
    });

    expect(result[0]).toEqual({
      type: "thinking",
      thinking: "internal",
      thinkingSignature: "keep_me",
    });
    expect(result[1]).toEqual({
      type: "redacted_thinking",
      redacted_thinking: "...",
      thinkingSignature: "keep_me_too",
    });
    expect(result[2]).toEqual({
      type: "text",
      text: "visible",
    });
  });

  it("keeps encrypted reasoning details only when the route replays them", () => {
    const encrypted = JSON.stringify({
      type: "reasoning.encrypted",
      data: "c3ludGhldGlj+Y2lwaGVy/dGV4dA.eyJmaXh0dXJlIjp0cnVlfQ",
      id: "callsigned",
    });
    const blocks = [
      { type: "toolCall", id: "callsigned", thoughtSignature: encrypted },
      { type: "toolCall", id: "callother", thoughtSignature: JSON.stringify({ type: "other" }) },
      { type: "toolCall", id: "callbase64", thoughtSignature: "c2lnbmVk" },
      {
        type: "toolCall",
        id: "callcut",
        thoughtSignature: JSON.stringify({ type: "reasoning.encrypted", data: "c3ludGhldGlj." }),
      },
    ];

    const passthrough = stripThoughtSignatures(blocks, {
      allowBase64Only: true,
      includeCamelCase: true,
      keepEncryptedReasoningDetails: true,
    });
    const nativeGemini = stripThoughtSignatures(blocks, {
      allowBase64Only: true,
      includeCamelCase: true,
    });

    expect(passthrough).toEqual([
      blocks[0],
      { type: "toolCall", id: "callother" },
      blocks[2],
      { type: "toolCall", id: "callcut" },
    ]);
    expect(nativeGemini).toEqual([
      { type: "toolCall", id: "callsigned" },
      { type: "toolCall", id: "callother" },
      blocks[2],
      { type: "toolCall", id: "callcut" },
    ]);
  });
});
