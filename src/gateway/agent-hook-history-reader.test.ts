import { expect, it, onTestFinished } from "vitest";
import { buildAgentHookContext } from "../agents/harness/hook-context.js";
import { createAdmittedHostCapabilityTestFixture } from "../agents/harness/host-capability.test-support.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { projectAgentHookHistoryContext } from "../plugins/agent-hook-history.js";
import { readCommandResetMessages } from "./agent-hook-history-reader.js";
import {
  expectMessageIds,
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
    role: index === 1 ? "toolResult" : "user",
    content: index === 7 ? "x".repeat(4096) : `m${index}`,
    ...(index === 0 ? { __openclaw: { upstreamUserText: "storage only", retained: true } } : {}),
    ...(index === 1 ? { details: { private: "x".repeat(4096) } } : {}),
  }));
  const events = messages.map((message, i) =>
    messageEvent(`m${i}`, message, i ? `m${i - 1}` : null),
  );
  await withStoredChat(events, async (target) => {
    expect(await readCommandResetMessages(target)).toEqual(messages);
    const reset = await readGatewayBeforeResetPluginHookMessages(target);
    expect(contents(reset)).toEqual(contents(messages));
    expect(reset.at(-1)).toMatchObject({
      __openclaw: { id: "m122", seq: 123, transcriptPosition: { rawSeq: expect.any(Number) } },
    });
    const run = new AbortController();
    const host = await createAdmittedHostCapabilityTestFixture({
      ...target,
      sessionTarget: target,
      runId: "history",
      abortSignal: run.signal,
    });
    onTestFinished(() => {
      host.closeHost();
      host.closeAdmission();
    });
    const identity = { sessionKey: target.sessionKey, sessionId: target.sessionId };
    const hook = { conversationAccessAllowed: true, handler: () => undefined } as const;
    const addressOnly = { ...identity, historyTarget: target };
    const unbound = buildAgentHookContext(addressOnly);
    const project = (ctx: typeof unbound) => projectAgentHookHistoryContext("agent_end", hook, ctx);
    expect(project(unbound).context.history).toBeUndefined();
    const admitted = { ...identity, historyAuthority: host.hostCapabilities.assertActive };
    const dispatch = project(buildAgentHookContext(admitted));
    const { history } = dispatch.context;
    host.closeHost();
    expect(project(buildAgentHookContext(admitted)).context.history).toBeUndefined();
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
    expect(read.slice(0, 2)).toEqual([
      { role: "user", content: "m0", __openclaw: { retained: true } },
      { role: "toolResult", content: "m1" },
    ]);
    const stopped = new Error("Run stopped");
    run.abort(stopped);
    await expect(history.readPage({ maxMessages: 1, maxBytes: 1024 })).rejects.toBe(stopped);
    dispatch.dispose();
  });
});

it("counts compaction markers at their exported size on Gateway reset", async () => {
  const first = messageEvent("first", { role: "user", content: "hello" });
  await withStoredChat([first], async (target) => {
    let parentId = "first";
    for (const id of ["a", "b", "c"]) {
      await appendTranscriptEvent(target, {
        type: "compaction",
        id,
        parentId,
        firstKeptEntryId: "first",
        summary: "Earlier context",
        details: { note: "x".repeat(6 * 1024 * 1024) },
      });
      parentId = id;
    }
    const reset = await readGatewayBeforeResetPluginHookMessages(target);
    expectMessageIds(reset, ["first", "a", "b", "c"]);
  });
});

it("exports fitting messages across a same-session clear on command reset", async () => {
  await withStoredChat(
    [
      messageEvent("first", { role: "user", content: "before" }),
      { type: "reset", id: "clear", parentId: "first", reason: "reset" },
      messageEvent("next", { role: "user", content: "after" }, "clear"),
    ],
    async (target) => {
      expect(contents(await readCommandResetMessages(target))).toEqual(["before", "after"]);
    },
  );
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
      expect(contents(await readCommandResetMessages(target))).toEqual(["active root", huge]);

      const fitting = "f".repeat(10 * 1024 * 1024 - 128);
      await appendTranscriptMessage(target, {
        eventId: "fitting",
        parentId: "tail",
        message: { role: "assistant", content: fitting },
      });
      expect(await readCommandResetMessages(target)).toHaveLength(3);

      const newest = "z".repeat(17 * 1024 * 1024);
      await appendTranscriptMessage(target, {
        eventId: "oversized",
        parentId: "fitting",
        message: { role: "assistant", content: newest },
      });
      const tail = contents(await readCommandResetMessages(target));
      expect(tail).toHaveLength(1);
      expect(tail[0] === newest).toBe(true);
    },
  );
});
