import { STREAM_ERROR_FALLBACK_TEXT } from "@openclaw/ai/internal/shared";
import { describe, expect, it } from "vitest";
import { buildStreamErrorAssistantMessage, buildUsageWithNoCost } from "./stream-message-shared.js";

const model = {
  api: "bedrock-converse-stream",
  provider: "amazon-bedrock",
  id: "anthropic.claude-3-haiku-20240307-v1:0",
};

describe("buildStreamErrorAssistantMessage", () => {
  it("places only the sentinel in content and never echoes the raw error text", () => {
    const message = buildStreamErrorAssistantMessage({
      model,
      errorMessage: "stream aborted by upstream host=internal.example.com",
    });
    expect(message.content).toEqual([{ type: "text", text: STREAM_ERROR_FALLBACK_TEXT }]);
    expect(message.errorMessage).toBe("stream aborted by upstream host=internal.example.com");
    expect(message.stopReason).toBe("error");
  });

  it("uses the same sentinel when errorMessage is blank", () => {
    const message = buildStreamErrorAssistantMessage({ model, errorMessage: "   " });
    expect(message.content).toEqual([{ type: "text", text: STREAM_ERROR_FALLBACK_TEXT }]);
    expect(message.errorMessage).toBe("   ");
  });
});

describe("buildUsageWithNoCost", () => {
  it("synthesizes a cache-inclusive total when no upstream aggregate is present", () => {
    const usage = buildUsageWithNoCost({
      input: 2,
      output: 1,
      cacheRead: 133_495,
      cacheWrite: 1_432,
    });
    expect(usage.totalTokens).toBe(134_930);
    expect(usage.input).toBe(2);
    expect(usage.output).toBe(1);
    expect(usage.cacheRead).toBe(133_495);
    expect(usage.cacheWrite).toBe(1_432);
  });

  it("keeps the explicit aggregate total when one is provided", () => {
    const usage = buildUsageWithNoCost({
      input: 2,
      output: 1,
      cacheRead: 133_495,
      cacheWrite: 1_432,
      totalTokens: 158_719,
    });
    expect(usage.totalTokens).toBe(158_719);
  });

  it("keeps a zero-cost empty usage record unchanged", () => {
    const usage = buildUsageWithNoCost({});
    expect(usage.totalTokens).toBe(0);
    expect(usage.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
  });
});
