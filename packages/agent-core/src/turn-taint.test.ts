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

it("treats network-sourced assistant messages as turn taint and preserves stored transcript compatibility", () => {
  const makeAssistant = (
    text: string,
  ): Extract<AgentMessage, { role: "assistant" }> => ({
    role: "assistant",
    api: "openai-responses",
    provider: "openai",
    model: "gpt-5.4",
    content: [{ type: "text", text }],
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
  });

  const hostedAssistant = makeAssistant("Search summary");
  Reflect.set(hostedAssistant, Symbol.for("openclaw.resultContentSource"), "network");
  expect(isActiveTurnTainted([user("search"), hostedAssistant])).toBe(true);
  expect(isActiveTurnTainted([user("search"), hostedAssistant, user("fresh turn")])).toBe(false);
  expect(Reflect.get(withAssistantTurnTaint(hostedAssistant, true), "__openclaw")).toEqual({
    resultContentSource: "network",
    turnTainted: true,
  });

  // Existing stored transcript entries without new top-level fields remain compatible.
  const legacyCleanAssistant = makeAssistant("Stored clean reply");
  const legacyTaintedAssistant = {
    ...makeAssistant("Stored tainted reply"),
    __openclaw: { turnTainted: true as const },
  };
  const persistedNetworkAssistant = {
    ...makeAssistant("Persisted hosted reply"),
    __openclaw: { resultContentSource: "network" as const, turnTainted: true as const },
  };
  expect(isActiveTurnTainted([user("old"), legacyCleanAssistant])).toBe(false);
  expect(isActiveTurnTainted([user("old"), legacyTaintedAssistant])).toBe(true);
  expect(isActiveTurnTainted([user("old"), persistedNetworkAssistant])).toBe(true);
});
