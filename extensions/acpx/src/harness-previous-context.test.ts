import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_ACP_PREVIOUS_CONTEXT_MAX_CHARS,
  formatAcpPreviousContext,
  resolveAcpPreviousContextMaxChars,
} from "./harness-previous-context.js";

describe("formatAcpPreviousContext", () => {
  it("returns undefined for empty or whitespace-only history", () => {
    expect(formatAcpPreviousContext([])).toBeUndefined();
    expect(
      formatAcpPreviousContext([
        {
          role: "assistant",
          content: [{ type: "thinking", thinking: "internal" }],
        } as AgentMessage,
      ]),
    ).toBeUndefined();
  });

  it("strips thinking blocks, usage metadata, and binary image payloads while preserving text and tool markers", () => {
    const messages = [
      {
        role: "user",
        content: [
          { type: "text", text: "Earlier conversation" },
          { type: "image", data: "A".repeat(10_000), mimeType: "image/png" },
        ],
        timestamp: 1234567890,
      },
      {
        role: "assistant",
        provider: "openai",
        model: "gpt-test",
        api: "responses",
        content: [
          { type: "thinking", thinking: "secret reasoning ".repeat(500) },
          { type: "toolCall", name: "read", arguments: { path: "/tmp/file" } },
          { type: "text", text: "Done reading." },
        ],
        usage: { input: 99999, output: 1234, totalTokens: 101233 },
        timestamp: 1234567891,
      },
    ] as unknown as AgentMessage[];

    const formatted = formatAcpPreviousContext(messages);
    expect(formatted).toBeDefined();
    expect(formatted).not.toContain("\n");
    expect(formatted).not.toContain("secret reasoning");
    expect(formatted).not.toContain("totalTokens");
    expect(formatted).not.toContain("AAAA");

    const parsed = JSON.parse(formatted!);
    expect(parsed).toEqual([
      { role: "user", content: "Earlier conversation\n[image]" },
      { role: "assistant", content: "[toolCall:read]\nDone reading." },
    ]);
  });

  it("keeps the newest turns within the char budget and prepends an omission notice when older turns are dropped", () => {
    const messages: AgentMessage[] = Array.from({ length: 40 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `Turn ${i}: ${"x".repeat(300)}`,
      timestamp: i,
    })) as AgentMessage[];

    const formatted = formatAcpPreviousContext(messages, { maxChars: 2_000 });
    expect(formatted).toBeDefined();
    expect(formatted!.length).toBeLessThanOrEqual(2_000);

    const parsed = JSON.parse(formatted!) as Array<{
      note?: string;
      role?: string;
      content?: string;
    }>;
    expect(parsed[0]?.note).toContain("omitted");
    expect(parsed.at(-1)?.content).toContain("Turn 39:");
    expect(formatted).not.toContain("Turn 0:");
  });

  it("truncates an oversized single message instead of overflowing the budget", () => {
    const messages = [
      { role: "user", content: "huge ".repeat(50_000), timestamp: 1 },
    ] as AgentMessage[];

    const formatted = formatAcpPreviousContext(messages, { maxChars: 1_000 });
    expect(formatted).toBeDefined();
    expect(formatted!.length).toBeLessThanOrEqual(1_000);
    expect(formatted).toContain("…");
  });

  it("strictly enforces the encoded JSON budget even when content is heavily escaped", () => {
    const messages = [
      { role: "user", content: '"\\\n\t\u0000'.repeat(1_000), timestamp: 1 },
    ] as AgentMessage[];

    const formatted = formatAcpPreviousContext(messages, { maxChars: 300 });
    expect(formatted).toBeDefined();
    expect(formatted!.length).toBeLessThanOrEqual(300);
    expect(() => JSON.parse(formatted!)).not.toThrow();
  });

  it("scales the default budget down for smaller context windows and caps it for large windows", () => {
    expect(resolveAcpPreviousContextMaxChars({ contextTokenBudget: 16_000 })).toBe(12_800);
    expect(resolveAcpPreviousContextMaxChars({ contextTokenBudget: 4_000 })).toBe(8_000);
    expect(resolveAcpPreviousContextMaxChars({ contextTokenBudget: 1_048_576 })).toBe(
      DEFAULT_ACP_PREVIOUS_CONTEXT_MAX_CHARS,
    );
  });
});
