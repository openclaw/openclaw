import { describe, expect, it } from "vitest";
import { normalizeCopilotUsage } from "./usage-bridge.js";

describe("usage-bridge", () => {
  describe("normalizeCopilotUsage", () => {
    it.each([
      {
        inputTokens: 100,
        outputTokens: 10,
        cacheReadTokens: 80,
        cacheWriteTokens: 5,
        input: 15,
        total: 110,
      },
      {
        inputTokens: 10,
        outputTokens: 0,
        cacheReadTokens: 10,
        cacheWriteTokens: 0,
        input: 0,
        total: 10,
      },
      {
        inputTokens: 10,
        outputTokens: 2,
        cacheReadTokens: 0,
        cacheWriteTokens: 10,
        input: 0,
        total: 12,
      },
      { inputTokens: 8, outputTokens: 3, input: 8, total: 11 },
      { inputTokens: 0, outputTokens: 0, input: 0, total: 0 },
      { outputTokens: 7, input: undefined, total: 7 },
    ])("counts inclusive SDK input once: %j", ({ input, total, ...data }) => {
      expect(normalizeCopilotUsage(data)).toEqual({
        input,
        total,
        output: data.outputTokens,
        cacheRead: "cacheReadTokens" in data ? data.cacheReadTokens : undefined,
        cacheWrite: "cacheWriteTokens" in data ? data.cacheWriteTokens : undefined,
      });
    });

    it("returns undefined for null / non-object input", () => {
      expect(normalizeCopilotUsage(null)).toBeUndefined();
      expect(normalizeCopilotUsage(undefined)).toBeUndefined();
      expect(normalizeCopilotUsage("usage")).toBeUndefined();
    });
  });
});
