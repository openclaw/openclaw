import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { orderBlockReplies } from "./attempt-block-reply-order.js";

const sandboxWith = (settle: () => Promise<void>) => ({
  containerWorkdir: "/workspace",
  workspaceDir: "/state/sandboxes/copy",
  workspaceSync: { defer: () => {}, settle, finish: async () => {} },
});

it("keeps replies and the flush behind a reply that waits for its file", async () => {
  const copied = createDeferred();
  const order: string[] = [];
  const wait = vi.fn(() => copied.promise);
  const { onBlockReply, onBlockReplyFlush } = orderBlockReplies(
    {
      onBlockReply: (payload) => void order.push(payload.text ?? ""),
      onBlockReplyFlush: () => void order.push("flush"),
    },
    sandboxWith(wait),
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
  await Promise.all(pending.map(async (delivery) => await delivery));
  expect(order).toEqual(["before", "file", "after", "flush"]);
  expect(wait).toHaveBeenCalledOnce();
  void onBlockReply!({ text: "later" });
  expect(order.at(-1)).toBe("later");
});

it("drops only the workspace files when they cannot be copied", async () => {
  const onBlockReply = vi.fn();
  const kept = ["https://example.com/a.png", "/state/media/voice.ogg"];
  await orderBlockReplies(
    { onBlockReply },
    sandboxWith(async () => {
      throw new Error("copy refused");
    }),
  ).onBlockReply!({
    text: "Report",
    mediaUrls: [kept[0]!, "/workspace/report.md", kept[1]!, "notes.txt"],
  });
  expect(onBlockReply).toHaveBeenCalledOnce();
  const payload = onBlockReply.mock.calls[0]![0];
  expect(payload.mediaUrls).toEqual(kept);
  expect(payload.text).toMatch(/^Report\n[^]*report\.md[^]*Delivery failed/u);
});

it("does not hold replies without workspace files", () => {
  const settle = vi.fn(async () => {});
  const onBlockReply = vi.fn();
  void orderBlockReplies({ onBlockReply }, sandboxWith(settle)).onBlockReply!({
    mediaUrls: ["https://example.com/a.png"],
  });
  expect(onBlockReply).toHaveBeenCalledOnce();
  expect(settle).not.toHaveBeenCalled();
});
