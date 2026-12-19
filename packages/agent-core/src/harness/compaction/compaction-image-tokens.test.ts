import { expect, it } from "vitest";
import type { ImageContent } from "../../llm.js";
import type { AgentMessage } from "../../types.js";
import type { SessionTreeEntry } from "../types.js";
import { estimateTokens, findCutPoint } from "./compaction.js";
import { createMessageEntry as messageEntry } from "./compaction.test-support.js";
import { assistant, text, toolResult, user } from "./shard-fixtures.test-support.js";

const IMAGE_PAYLOAD = "a".repeat(1_500_000);

function imageBlock(): ImageContent {
  return { type: "image", data: IMAGE_PAYLOAD, mimeType: "image/png" };
}

const userImage = (timestamp: number) => user([imageBlock()], timestamp);

function userText(value: string, timestamp: number): AgentMessage {
  return user([text(value)], timestamp);
}

function toolResultImage(timestamp: number) {
  return toolResult([imageBlock()], { toolName: "screenshot", timestamp });
}

function assistantText(value: string, timestamp: number) {
  return assistant(value, {
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-fable-5",
    timestamp,
  });
}

function buildTranscript(recentUserTurns: AgentMessage[]): SessionTreeEntry[] {
  const messages: AgentMessage[] = [userText("start of the conversation", 1)];
  let timestamp = 2;
  for (const turn of recentUserTurns) {
    messages.push(assistantText("ok", timestamp++));
    messages.push(turn);
  }
  return messages.map((message, index) => messageEntry(message, index));
}

it("charges user, tool-result, and custom image blocks equally", () => {
  const custom: AgentMessage = {
    role: "custom",
    content: [imageBlock()],
    timestamp: 1,
    customType: "image",
    display: true,
  };
  expect([userImage(1), toolResultImage(1), custom].map(estimateTokens)).toEqual([
    2014, 2014, 2014,
  ]);
});

it("matches image-heavy cut points to equivalent text-cost controls", () => {
  const imageEntries = buildTranscript([10, 20, 30].map(userImage));
  const textEntries = buildTranscript(
    [10, 20, 30].map((timestamp) => userText("x".repeat(8_056), timestamp)),
  );
  const cut = (entries: SessionTreeEntry[]) =>
    findCutPoint(entries, 0, entries.length, 1500).firstKeptEntryIndex;
  expect(cut(textEntries)).toBeGreaterThan(0);
  expect(cut(imageEntries)).toBe(cut(textEntries));
});
