import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ClawdbotConfig } from "../runtime-api.js";
import { resolveFeishuPartReply, withFeishuOutboundSendAnchor } from "./outbound-send-anchor.js";
import { resolveFeishuReplyAnchorMessageId } from "./topic-anchors.js";

const { mockListMessages } = vi.hoisted(() => ({ mockListMessages: vi.fn() }));

// mock-isolation: the configured client is stubbed to assert the topic-root lookup request.
vi.mock("./configured-client.js", () => ({
  createConfiguredFeishuClient: vi.fn(() => ({
    im: { message: { list: mockListMessages } },
  })),
}));

const cfg = {} as ClawdbotConfig;

describe("resolveFeishuReplyAnchorMessageId", () => {
  const target = { cfg, to: "chat:oc_group", accountId: "work", threadId: "omt_topic" };
  const item = { message_id: "om_topic_root", thread_id: "omt_topic", chat_id: "oc_group" };

  beforeEach(() => {
    mockListMessages.mockReset();
  });

  it("passes message and document identifiers through without a lookup", async () => {
    await expect(
      resolveFeishuReplyAnchorMessageId({ ...target, threadId: " om_reply_target " }),
    ).resolves.toBe("om_reply_target");
    await expect(
      resolveFeishuReplyAnchorMessageId({ ...target, to: "comment:docx:file:comment" }),
    ).resolves.toBe("omt_topic");
    expect(mockListMessages).not.toHaveBeenCalled();
  });

  it("verifies the oldest message on each send, including changes of destination", async () => {
    mockListMessages.mockResolvedValue({ code: 0, data: { items: [item] } });
    await expect(resolveFeishuReplyAnchorMessageId(target)).resolves.toBe("om_topic_root");
    await expect(
      resolveFeishuReplyAnchorMessageId({ ...target, to: "chat:oc_other" }),
    ).rejects.toThrow("requested chat and topic");
    expect(mockListMessages).toHaveBeenCalledTimes(2);
    expect(mockListMessages).toHaveBeenCalledWith({
      params: {
        container_id_type: "thread",
        container_id: "omt_topic",
        sort_type: "ByCreateTimeAsc",
        page_size: 1,
      },
    });
  });

  it.each(
    [
      [],
      [{ ...item, thread_id: "omt_other" }],
      [{ ...item, deleted: true }],
      [{ ...item, message_id: "omt_topic" }],
      [{ ...item, message_id: "om_" }],
      [{ message_id: "om_unverified" }],
    ].map((items) => ({ items })),
  )("rejects an unusable topic response %o", async ({ items }) => {
    mockListMessages.mockResolvedValueOnce({ code: 0, data: { items } });
    await expect(resolveFeishuReplyAnchorMessageId(target)).rejects.toThrow(
      "requested chat and topic",
    );
  });

  it("shares a verified lookup only within a current delivery", async () => {
    mockListMessages.mockResolvedValue({ code: 0, data: { items: [item] } });
    let current = true;
    const adapter = withFeishuOutboundSendAnchor({
      deliveryMode: "direct",
      sendText: async (ctx) => {
        expect(await resolveFeishuPartReply(ctx, "om_explicit")).toEqual({
          replyToMessageId: "om_explicit",
          replyInThread: false,
        });
        expect(mockListMessages).not.toHaveBeenCalled();
        for (const part of [ctx, { ...ctx }]) {
          expect(await resolveFeishuPartReply(part, undefined)).toEqual({
            replyToMessageId: item.message_id,
            replyInThread: true,
          });
        }
        for (const change of [
          { to: "chat:oc_other" },
          { threadId: "omt_other" },
          { accountId: "other" },
        ]) {
          await expect(resolveFeishuPartReply({ ...ctx, ...change }, undefined)).rejects.toThrow(
            "delivery target",
          );
        }
        current = false;
        await expect(resolveFeishuPartReply(ctx, undefined)).rejects.toThrow("retired");
        return { channel: "feishu", messageId: "fixture" };
      },
    });
    await adapter.sendText!({
      ...target,
      text: "fixture",
      assertDirectAdapterHandoff: () => {
        if (!current) {
          throw new Error("retired");
        }
      },
    });
    expect(mockListMessages).toHaveBeenCalledTimes(1);
  });

  it("propagates provider and transport errors", async () => {
    mockListMessages.mockResolvedValueOnce({ code: 42, msg: "provider refused" });
    await expect(resolveFeishuReplyAnchorMessageId(target)).rejects.toThrow("provider refused");
    mockListMessages.mockRejectedValueOnce(new Error("offline"));
    await expect(resolveFeishuReplyAnchorMessageId(target)).rejects.toThrow("offline");
  });
});
