import { expect, it } from "vitest";
import { user } from "./agent-loop.test-support.js";
import {
  isActiveTurnTainted,
  withAssistantTurnTaint,
  withToolResultContentSource,
} from "./turn-taint.js";
import type { AgentMessage } from "./types.js";

it("checks current turn taint without reading history before its user boundary", () => {
  const result = {
    role: "toolResult" as const,
    toolCallId: "call-ready",
    toolName: "read",
    content: [{ type: "text" as const, text: "ready" }],
    isError: false,
    timestamp: 1,
  };
  const messages: AgentMessage[] = Array.from({ length: 1000 }, () => user("earlier turn"));
  messages.push(user("current turn"), result);
  let historicalReads = 0;
  const observed = new Proxy(messages, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key) && Number(key) < 1000) {
        historicalReads++;
      }
      return Reflect.get(target, key, receiver);
    },
  });
  expect(isActiveTurnTainted(observed)).toBe(false);
  messages[1001] = withToolResultContentSource(result, "network");
  expect(isActiveTurnTainted(observed)).toBe(true);
  messages.push(user("next turn"));
  expect(isActiveTurnTainted(observed)).toBe(false);
  expect(historicalReads).toBe(0);
});

it("treats network-sourced assistant messages as turn taint until the next user boundary", () => {
  const assistant: Extract<AgentMessage, { role: "assistant" }> = {
    role: "assistant",
    api: "openai-responses",
    provider: "openai",
    model: "gpt-5.4",
    content: [{ type: "text", text: "Search summary" }],
    resultContentSource: "network",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 2,
  };
  expect(isActiveTurnTainted([user("search"), assistant])).toBe(true);
  expect(isActiveTurnTainted([user("search"), assistant, user("fresh turn")])).toBe(false);
  expect(Reflect.get(withAssistantTurnTaint(assistant, true), "__openclaw")).toEqual({
    resultContentSource: "network",
    turnTainted: true,
  });
});
