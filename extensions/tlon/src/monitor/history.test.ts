import { describe, expect, it, vi } from "vitest";
import { createChannelHistoryCache, fetchThreadHistory } from "./history.js";

describe("createChannelHistoryCache", () => {
  it("returns the 50 newest cached messages", async () => {
    const history = createChannelHistoryCache();
    for (let index = 0; index <= 100; index += 1) {
      history.cacheMessage("chat/~host/channel", {
        author: "~zod",
        content: `message-${index}`,
        timestamp: index,
      });
    }
    const scry = vi.fn();

    const messages = await history.getChannelHistory({ scry }, "chat/~host/channel");

    expect(messages).toHaveLength(50);
    expect(messages.at(0)?.content).toBe("message-100");
    expect(messages.at(-1)?.content).toBe("message-51");
    expect(scry).not.toHaveBeenCalled();
  });
});

it.each(["page", "full", "other"])(
  "uses only the requested Tlon root for %s history",
  async (kind) => {
    const reply = (parent: string) => ({
      seal: { "parent-id": parent },
      memo: {
        author: { ship: "~bus", nickname: "~zod" },
        sent: 42,
        content: [{ inline: ["on topic"] }],
      },
    });
    const replies = { "1.001": reply("1.234"), "1.002": reply("1235") };
    const scry = vi.fn();
    if (kind === "page") {
      scry.mockResolvedValue({ replies });
    } else {
      scry.mockRejectedValueOnce(new Error("page unavailable")).mockResolvedValueOnce({
        seal: { id: kind === "other" ? "1235" : "1234", replies },
      });
    }
    const entries = await fetchThreadHistory({ scry }, "chat/~host/general", "1.234");
    expect(entries).toEqual(
      kind === "other" ? [] : [{ author: "~bus", content: "on topic", timestamp: 42 }],
    );
    expect(scry).toHaveBeenCalledTimes(kind === "page" ? 1 : 2);
  },
);

describe("Tlon full post history", () => {
  const reply = (text: string) => ({
    memo: { author: "~bus", sent: 88, content: [{ inline: [text] }] },
  });
  const row = reply("previous");
  const conflicting = { "r-reply": { set: { ...row, seal: { parent: "1.235" } } } };
  const replies = { "1.101": row, "1.102": conflicting };
  const seal = { id: "1.234", meta: { replyCount: 2 } };
  it.each([
    { kind: "array", seal, replies: [row, conflicting], expected: "previous" },
    { kind: "map", seal, replies, expected: "previous" },
    { kind: "empty map", seal: { ...seal, replies: {} }, replies, expected: "previous" },
    { kind: "empty array", seal: { ...seal, replies: [] }, replies, expected: "previous" },
    {
      kind: "sealed",
      seal: { ...seal, replies: { "1.103": reply("sealed") } },
      replies,
      expected: "sealed",
    },
    { kind: "conflicting seal", seal: { ...seal, replies: [conflicting] }, replies },
    { kind: "wrong root", seal: { ...seal, id: "1235" }, replies },
    { kind: "missing root", seal: { meta: seal.meta }, replies },
    { kind: "no replies", seal: { ...seal, meta: { replyCount: 0 } }, replies },
  ])(
    "uses only verified full post replies for $kind",
    async ({ seal: postSeal, replies: topLevel, expected }) => {
      const scry = vi
        .fn()
        .mockRejectedValueOnce(new Error("page unavailable"))
        .mockResolvedValueOnce({ seal: postSeal, replies: topLevel });
      const entries = await fetchThreadHistory({ scry }, "chat/~host/general", "1234");
      expect(scry).toHaveBeenNthCalledWith(
        2,
        "/channels/v4/chat/~host/general/posts/post/id/1.234.json",
      );
      expect(entries).toEqual(
        expected ? [{ author: "~bus", content: expected, timestamp: 88 }] : [],
      );
    },
  );
});
