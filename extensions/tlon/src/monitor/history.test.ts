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

it.each(["array", "map", "wrong root", "no replies", "sealed"])(
  "checks the root before using top-level %s replies on a full post",
  async (kind) => {
    const row = { memo: { author: "~bus", sent: 88, content: [{ inline: ["previous"] }] } };
    const conflicting = { "r-reply": { set: { ...row, seal: { parent: "1.235" } } } };
    const replies = kind === "array" ? [row, conflicting] : { "1.101": row, "1.102": conflicting };
    const scry = vi
      .fn()
      .mockRejectedValueOnce(new Error("page unavailable"))
      .mockResolvedValueOnce({
        seal: {
          id: kind === "wrong root" ? "1235" : "1.234",
          meta: { replyCount: kind === "no replies" ? 0 : 2 },
          ...(kind === "sealed" ? { replies: {} } : {}),
        },
        replies,
      });
    const entries = await fetchThreadHistory({ scry }, "chat/~host/general", "1234");
    expect(scry).toHaveBeenNthCalledWith(
      2,
      "/channels/v4/chat/~host/general/posts/post/id/1.234.json",
    );
    expect(entries).toEqual(
      kind === "array" || kind === "map"
        ? [{ author: "~bus", content: "previous", timestamp: 88 }]
        : [],
    );
  },
);
