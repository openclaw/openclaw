import { expect, it } from "vitest";
import type { AgentMessage } from "../runtime/index.js";
import { SessionManager } from "../sessions/session-manager.js";
import { createZeroUsageFixture } from "../test-helpers/usage-fixtures.js";
import {
  findPromptDetourReplyId,
  markPromptDetourCheckpoint,
  PROMPT_DETOUR_CUSTOM_TYPE,
} from "./session-prompt-detour.js";

it("marks the chat's last input until the chat answers again or its history is replaced", async () => {
  const manager = SessionManager.inMemory();
  let timestamp = 0;
  const say = (content: string) =>
    manager.appendMessageAsync({ role: "user", content, timestamp: ++timestamp });
  const reply = (text: string, stopReason: "stop" | "error" = "stop") =>
    manager.appendMessageAsync({
      role: "assistant",
      content: [{ type: "text", text }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      usage: createZeroUsageFixture(),
      stopReason,
      timestamp: ++timestamp,
    });
  const alert = async (text: string, stopReason?: "error") => {
    const replyId = findPromptDetourReplyId(manager.getBranch());
    await say(text);
    await reply("noted", stopReason);
    await manager.appendCustomEntryAsync(PROMPT_DETOUR_CUSTOM_TYPE, { replyId });
  };
  const marked = () => {
    const entries = manager.getBranch();
    const messages = entries.flatMap((entry): AgentMessage[] =>
      entry.type === "message" ? [entry.message] : [],
    );
    return markPromptDetourCheckpoint(messages, entries).flatMap((message) =>
      "cacheCheckpoint" in message && message.cacheCheckpoint ? [message.content] : [],
    );
  };

  await say("chat 1");
  await reply("one");
  await say("chat 2");
  const chatReply = await reply("two");
  await alert("alert 1");
  await alert("alert 2", "error");
  await alert("alert 3");
  await say("chat 3");
  expect(marked()).toEqual(["chat 2"]);
  await reply("failed", "error");
  expect(marked()).toEqual(["chat 2"]);
  await reply("three");
  await say("chat 4");
  expect(marked()).toEqual([]);
  await reply("four");
  await alert("alert 4");
  await say("chat 5");
  expect(marked()).toEqual(["chat 4"]);
  await manager.appendCompactionAsync("summary", chatReply, 1);
  expect(marked()).toEqual([]);
});
