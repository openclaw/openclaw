import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { projectAgentHookHistoryContext } from "../plugins/agent-hook-history.js";
import type { PluginHookAgentContext } from "../plugins/hook-agent-context.types.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { agentHookHistoryContextField, readAgentHookHistoryTail } from "./agent-hook-history-reader.js";

const tempDirs = useSessionStoreTempDirs(afterAll, "openclaw-hook-history-");

async function storedChat(events: Array<Record<string, unknown>>) {
  const storePath = path.join(tempDirs.make(), "sessions.json");
  await fs.mkdir(path.dirname(storePath), { recursive: true });
  const target = { agentId: "main", sessionId: "chat", sessionKey: "agent:main:main", storePath };
  await replaceSessionEntry(
    { storePath, sessionKey: target.sessionKey },
    { sessionId: target.sessionId, updatedAt: Date.now() },
  );
  await replaceTranscriptEvents(target, events);
  return target;
}

function chain(messages: Array<{ role: string; content: string }>) {
  return messages.map((message, index) => ({
    type: "message",
    id: `m${index}`,
    parentId: index === 0 ? null : `m${index - 1}`,
    timestamp: new Date(index).toISOString(),
    message,
  }));
}

const contents = (messages: readonly unknown[]) =>
  messages.map((message) => Reflect.get(Object(message), "content"));

it("walks the whole stored chat oldest-first per page, flagging only the oversized message", async () => {
  const messages = Array.from({ length: 23 }, (_, index) => ({
    role: "user",
    content: index === 7 ? "x".repeat(4096) : `m${index}`,
  }));
  const target = await storedChat(chain(messages));
  const context: PluginHookAgentContext = {
    sessionKey: target.sessionKey,
    ...agentHookHistoryContextField(target),
  };
  const { history } = projectAgentHookHistoryContext(
    "agent_end",
    { conversationAccessAllowed: true },
    context,
  ).context;
  if (!history?.available) {
    throw new Error("history reader missing");
  }
  const read: unknown[] = [];
  const skipped: number[] = [];
  let before: number | undefined = 0;
  while (before !== undefined) {
    const page: Awaited<ReturnType<typeof history.readPage>> = await history.readPage({
      before,
      maxMessages: 5,
      maxBytes: 1024,
    });
    read.unshift(...page.messages);
    if (page.skippedOversized) {
      skipped.push(before);
    }
    before = page.nextBefore;
  }
  expect(contents(read)).toEqual(
    messages.filter((_, index) => index !== 7).map((message) => message.content),
  );
  expect(skipped).toEqual([messages.length - 8]);
});

it("reads the active branch tail and keeps a newest message larger than the hook limit", async () => {
  const huge = "y".repeat(6 * 1024 * 1024);
  const target = await storedChat([
    ...chain([{ role: "user", content: "active root" }]),
    {
      type: "message",
      id: "side",
      parentId: "m0",
      timestamp: new Date(1).toISOString(),
      message: { role: "assistant", content: "side delivery" },
    },
    { type: "leaf", id: "leaf", parentId: "side", targetId: "m0" },
    {
      type: "message",
      id: "tail",
      parentId: "m0",
      timestamp: new Date(2).toISOString(),
      message: { role: "assistant", content: huge },
    },
  ]);
  const tail = await readAgentHookHistoryTail(target);
  expect(contents(tail.messages)).toEqual(["active root", huge]);
  expect(tail.totalMessages).toBe(2);
});
