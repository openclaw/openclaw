import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { orderBlockReplies } from "./attempt-block-reply-order.js";

it("keeps replies and the flush behind a reply that waits for its file", async () => {
  const copied = createDeferred();
  const order: string[] = [];
  const wait = vi.fn(() => copied.promise);
  const { onBlockReply, onBlockReplyFlush } = orderBlockReplies(
    {
      onBlockReply: (payload) => void order.push(payload.text ?? ""),
      onBlockReplyFlush: () => void order.push("flush"),
    },
    wait,
  );
  void onBlockReply!({ text: "before" });
  expect(order).toEqual(["before"]);
  const pending = [
    onBlockReply!({ text: "file", mediaUrls: ["/workspace/report.md"] }),
    onBlockReply!({ text: "after" }),
    onBlockReplyFlush!({ reason: "message_end" }),
  ];
  await Promise.resolve();
  expect(order).toEqual(["before"]);
  copied.resolve();
  await Promise.all(pending);
  expect(order).toEqual(["before", "file", "after", "flush"]);
  expect(wait).toHaveBeenCalledOnce();
  void onBlockReply!({ text: "later" });
  expect(order.at(-1)).toBe("later");
});
