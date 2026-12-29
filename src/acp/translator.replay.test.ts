import { expect, it, vi } from "vitest";
import { readSessionReplayChunks } from "./translator.replay.js";
import { createAcpGateway } from "./translator.test-helpers.js";

it("replays user and assistant text without unsupported roles, empty text, or non-text content", async () => {
  const gateway = createAcpGateway(
    vi.fn().mockResolvedValue({
      messages: [
        { role: "user", content: "Question" },
        { role: "system", content: "ignore" },
        { role: "assistant", content: "" },
        { role: "assistant", content: [{ type: "image", image: "skip" }, null, []] },
        { role: "assistant", content: "Draft." },
        { role: "assistant", content: "Reading.", excludeFromContext: true, endTurn: false },
        { role: "assistant", content: "Answer" },
      ],
    }),
  );
  expect(await readSessionReplayChunks(gateway, "session")).toEqual([
    { sessionUpdate: "user_message_chunk", text: "Question" },
    { sessionUpdate: "agent_message_chunk", text: "Draft." },
    { sessionUpdate: "agent_message_chunk", text: "\n\nReading." },
    { sessionUpdate: "agent_message_chunk", text: "\n\nAnswer" },
  ]);
});

it("keeps paragraph boundaries for recovered CLI commentary on session load", async () => {
  const gateway = createAcpGateway(
    vi.fn().mockResolvedValue({
      messages: [
        { role: "assistant", content: "First." },
        {
          role: "assistant",
          content: "Reading.",
          __openclaw: { runId: "run" },
          openclawStreamFallback: { source: "segment", itemId: "cli-assistant:run:narration:8" },
        },
        { role: "assistant", content: "Last." },
      ],
    }),
  );
  expect((await readSessionReplayChunks(gateway, "session")).map((chunk) => chunk.text)).toEqual([
    "First.",
    "\n\nReading.",
    "\n\nLast.",
  ]);
});

it("replays an oversized legacy preview and the surrounding ID-less messages", async () => {
  const gateway = createAcpGateway(
    vi.fn().mockResolvedValue({
      messages: [
        { role: "user", content: "Question" },
        {
          role: "user",
          content: [{ type: "text", text: "[chat.history omitted: message too large]" }],
          __openclaw: { truncated: true },
        },
        { role: "assistant", content: "Answer" },
      ],
    }),
  );
  expect(await readSessionReplayChunks(gateway, "session")).toEqual([
    { sessionUpdate: "user_message_chunk", text: "Question" },
    { sessionUpdate: "user_message_chunk", text: "[chat.history omitted: message too large]" },
    { sessionUpdate: "agent_message_chunk", text: "Answer" },
  ]);
});

it.each([
  [undefined, false],
  [undefined, true],
  ["earlier", false],
  ["earlier", true],
] as const)(
  "replays every offset page (initial cursor %s, older message changed %s)",
  async (initialCursor, changed) => {
    const page = (content: string, nextOffset?: number, olderCursor?: string) => ({
      messages: [{ role: "user", content }],
      hasMore: nextOffset !== undefined,
      nextOffset,
      olderCursor,
    });
    let oldest = "Oldest";
    let readTime = 0;
    const request = vi.fn().mockImplementation((method, { offset = 0, cursor }) => {
      if (method === "chat.message.get") {
        return { ok: true, message: { role: "user", content: "Newest" } };
      }
      if (cursor) {
        return { ...page("Middle"), hasMore: true };
      }
      if (offset === 0) {
        const timestamp = ++readTime;
        const marker = { role: "system", __openclaw: { kind: "compaction" }, timestamp };
        const reference = {
          role: "user",
          __openclaw: { id: "newest", truncated: true },
          timestamp,
        };
        return {
          messages: [reference, marker],
          hasMore: true,
          nextOffset: 1,
          olderCursor: initialCursor,
        };
      }
      if (offset === 1) {
        return page("Middle", 2, "older");
      }
      const result = page(oldest);
      if (changed) {
        oldest = "Replacement";
      }
      return result;
    });
    const replay = readSessionReplayChunks(createAcpGateway(request), "session");
    if (changed) {
      await expect(replay).rejects.toThrow(/confirm the replay window/);
    } else {
      expect((await replay).map((chunk) => chunk.text)).toEqual(["Oldest", "Middle", "Newest"]);
    }
  },
);
