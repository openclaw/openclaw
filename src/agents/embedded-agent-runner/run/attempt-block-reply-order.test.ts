import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { withEnvAsync } from "../../../test-utils/env.js";
import { withTempDir } from "../../../test-utils/temp-dir.js";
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
    onBlockReply!({ text: "file", mediaUrls: ["/projects/worktree/report.md"] }),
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

it("sends the sandbox files when the project folder cannot be updated", async () => {
  await withTempDir("openclaw-block-reply-", async (root) => {
    const workspaceDir = path.join(root, "copy");
    await fs.mkdir(workspaceDir);
    await fs.writeFile(path.join(workspaceDir, "report.md"), "newest report");
    await withEnvAsync({ OPENCLAW_STATE_DIR: path.join(root, "state") }, async () => {
      const onBlockReply = vi.fn();
      const voice = path.join(root, "state", "media", "outbound", "voice.ogg");
      await fs.mkdir(path.dirname(voice), { recursive: true });
      await fs.writeFile(voice, "voice");
      const image = "https://example.com/a.png";
      await orderBlockReplies(
        { onBlockReply },
        {
          ...sandboxWith(async () => {
            throw new Error("copy refused");
          }),
          workspaceDir,
        },
      ).onBlockReply!({
        text: "Report",
        mediaUrls: [image, "/workspace/report.md", "missing.md", voice],
      });
      expect(onBlockReply).toHaveBeenCalledOnce();
      const payload = onBlockReply.mock.calls[0]![0];
      expect(payload.mediaUrls).toHaveLength(3);
      expect(payload.mediaUrls[0]).toBe(image);
      expect(await fs.readFile(payload.mediaUrls[1], "utf8")).toBe("newest report");
      expect(payload.mediaUrls[2]).toBe(await fs.realpath(voice));
      expect(payload.text).toMatch(/^Report\n[^]*missing\.md/u);
      expect(payload.text).not.toContain("report.md");
    });
  });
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
