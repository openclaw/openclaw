/** Tests transcript replay conversion into ACP session update chunks. */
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
        { role: "assistant", content: "Answer" },
      ],
    }),
  );
  expect(await readSessionReplayChunks(gateway, "session")).toEqual([
    { sessionUpdate: "user_message_chunk", text: "Question" },
    { sessionUpdate: "agent_message_chunk", text: "Answer" },
  ]);
});

it.each([false, true])(
  "replays every offset page unless an older message changes: %s",
  async (changed) => {
    const page = (content: string, nextOffset?: number, olderCursor?: string) => ({
      messages: [{ role: "user", content }],
      hasMore: nextOffset !== undefined,
      nextOffset,
      olderCursor,
    });
    let oldest = "Oldest";
    let markerTime = 0;
    const request = vi.fn().mockImplementation((_method, { offset = 0, cursor }) => {
      if (cursor) {
        return { messages: [] };
      }
      if (offset === 0) {
        const newest = page("Newest", 1);
        const marker = {
          role: "system",
          __openclaw: { kind: "compaction" },
          timestamp: ++markerTime,
        };
        return { ...newest, messages: [...newest.messages, marker] };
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
