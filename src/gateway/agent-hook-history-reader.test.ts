import { expect, it } from "vitest";
import {
  appendTranscriptMessage,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { projectAgentHookHistoryContext } from "../plugins/agent-hook-history.js";
import type { PluginHookAgentContext } from "../plugins/hook-agent-context.types.js";
import {
  agentHookHistoryContextField,
  readAgentHookHistoryTail,
} from "./agent-hook-history-reader.js";
import {
  historyTarget,
  messageEvent,
  withHistoryState,
} from "./session-history-events.test-support.js";
import { readGatewayBeforeResetPluginHookMessages } from "./session-reset-transcript.js";

function withStoredChat(
  events: Array<Record<string, unknown>>,
  read: (target: ReturnType<typeof historyTarget>) => Promise<void>,
) {
  return withHistoryState(async (state) => {
    const target = historyTarget(state, "chat");
    await replaceSessionEntry(target, { sessionId: target.sessionId, updatedAt: Date.now() });
    await replaceTranscriptEvents(target, events);
    await read(target);
  });
}

const contents = (messages: readonly unknown[]) =>
  messages.map((message) => Reflect.get(Object(message), "content"));

it("keeps pages in order across an append and flags only the oversized message", async () => {
  const messages = Array.from({ length: 123 }, (_, index) => ({
    role: "user",
    content: index === 7 ? "x".repeat(4096) : `m${index}`,
  }));
  const events = messages.map((message, i) =>
    messageEvent(`m${i}`, message, i ? `m${i - 1}` : null),
  );
  await withStoredChat(events, async (target) => {
    const initial = await readAgentHookHistoryTail(target);
    expect(initial.messages).toEqual(messages);
    const reset = await readGatewayBeforeResetPluginHookMessages(target);
    expect(contents(reset)).toEqual(contents(messages));
    expect(reset.at(-1)).toMatchObject({
      __openclaw: { id: "m122", seq: 123, transcriptPosition: { rawSeq: expect.any(Number) } },
    });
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
      if (before === 0) {
        await appendTranscriptMessage(target, {
          eventId: "later",
          parentId: "m122",
          message: { role: "assistant", content: "arrived between pages" },
        });
      }
      read.unshift(...page.messages);
      if (page.skippedOversized) {
        skipped.push(before);
      }
      before = page.nextBefore;
    }
    expect(contents(read)).toEqual(
      messages.filter((_, index) => index !== 7).map((message) => message.content),
    );
    expect(skipped).toEqual([8]);
  });
});

it("reads the active branch tail and keeps a newest message larger than the hook limit", async () => {
  const huge = "y".repeat(6 * 1024 * 1024);
  await withStoredChat(
    [
      messageEvent("root", { role: "user", content: "active root" }),
      messageEvent("side", { role: "assistant", content: "side delivery" }, "root"),
      { type: "leaf", id: "leaf", parentId: "side", targetId: "root", appendParentId: "root" },
    ],
    async (target) => {
      await appendTranscriptMessage(target, {
        eventId: "tail",
        parentId: "root",
        message: { role: "assistant", content: huge },
      });
      const tail = await readAgentHookHistoryTail(target);
      expect(contents(tail.messages)).toEqual(["active root", huge]);
      expect(tail.totalMessages).toBe(2);

      await appendTranscriptMessage(target, {
        eventId: "oversized",
        parentId: "tail",
        message: { role: "assistant", content: "z".repeat(11 * 1024 * 1024) },
      });
      const next = await readAgentHookHistoryTail(target);
      expect(next.totalMessages).toBe(3);
      expect(contents(next.messages)).toEqual([huge]);
    },
  );
});
