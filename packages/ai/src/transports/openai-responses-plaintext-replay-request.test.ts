// Stateless Responses-compatible endpoints (DeepSeek) need their plaintext reasoning back in the next
// request. Custom openai-responses providers send store: false, so replay item IDs are off.
import type { Context } from "@openclaw/llm-core";
import { describe, expect, it } from "vitest";
import * as fixtures from "./openai-responses-prompt-observer.test-support.js";
import { convertResponsesMessages } from "./openai-responses-replay-internal.js";
import { normalizeOpenAIResponsesReasoningReplayItem } from "./openai-responses-replay.js";

const model = fixtures.createModel({
  provider: "deepseek",
  id: "deepseek-flash",
  baseUrl: "https://api.deepseek.com",
} as never);

const reasoning = {
  id: "rs_1",
  type: "reasoning" as const,
  summary: [],
  content: [{ type: "reasoning_text" as const, text: "read the pointer first" }],
  status: "completed" as const,
};

function context(): Context {
  const signature = JSON.stringify(
    normalizeOpenAIResponsesReasoningReplayItem(reasoning, "openai-responses"),
  );
  return {
    systemPrompt: "s",
    messages: [
      { role: "user", content: "go", timestamp: 1 },
      fixtures.createAssistant(
        model,
        [
          { type: "thinking", thinking: "read the pointer first", thinkingSignature: signature },
          { type: "toolCall", id: "call_1|fc_1", name: "read", arguments: { path: "first.txt" } },
        ] as never,
        { stopReason: "toolUse" },
      ),
      {
        role: "toolResult",
        toolCallId: "call_1|fc_1",
        toolName: "read",
        content: [{ type: "text", text: "target.txt" }],
        isError: false,
        timestamp: 3,
      },
    ],
  } as Context;
}

describe("plaintext reasoning in stateless Responses requests", () => {
  for (const replayResponsesItemIds of [false, true]) {
    it(`replayResponsesItemIds=${replayResponsesItemIds}: reasoning_text precedes the function_call`, () => {
      const input = convertResponsesMessages(model, context(), new Set(["deepseek"]), {
        replayResponsesItemIds,
        sessionId: "s1",
      }) as Array<Record<string, unknown>>;
      const r = input.findIndex((item) => item.type === "reasoning");
      const f = input.findIndex((item) => item.type === "function_call");
      expect(r).toBeGreaterThanOrEqual(0);
      expect(r).toBeLessThan(f);
      expect(JSON.stringify(input[r])).toContain("read the pointer first");
    });
  }
});
