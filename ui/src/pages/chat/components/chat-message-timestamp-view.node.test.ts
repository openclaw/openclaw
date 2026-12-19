import { expect, it } from "vitest";
import type { MessageGroup } from "../../../lib/chat/chat-types.ts";
import { extractGroupMeta } from "./chat-message-timestamp-view.tsx";

function group(...messages: Record<string, unknown>[]): MessageGroup {
  return {
    kind: "group",
    key: "group",
    role: "assistant",
    timestamp: 1,
    isStreaming: false,
    visibleContent: "text",
    messages: messages.map((message, index) => ({
      message: { role: "assistant", ...message },
      key: `message-${index}`,
      hasVisibleContent: true,
    })),
  };
}

const reply = (promptTokens: number) => ({
  provider: "anthropic",
  model: "claude-opus-5",
  usage: {
    input: 10,
    output: 5,
    contextUsage: { state: "available", promptTokens, totalTokens: promptTokens + 5 },
  },
});

it("names the model that answered, not a transcript notice saved after it", () => {
  const notice = { provider: "openclaw", model: "delivery-mirror", usage: { input: 0 } };
  expect(extractGroupMeta(group(reply(500), notice), 1000)).toMatchObject({
    model: "claude-opus-5",
    input: 10,
    output: 5,
    contextPercent: 50,
  });
});

it("shows the latest reply's context after the prompt shrank within the group", () => {
  expect(extractGroupMeta(group(reply(900), reply(400)), 1000)?.contextPercent).toBe(40);
});

it("reports unavailable usage for an interrupted partial saved after a reply", () => {
  const partial = {
    provider: "openclaw",
    model: "gateway-injected",
    usage: { usageReport: { state: "unavailable" }, contextUsage: { state: "unavailable" } },
  };
  expect(extractGroupMeta(group(reply(500), partial), 1000)).toMatchObject({
    usageUnavailable: true,
  });
});
