import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClawdbotConfig } from "../runtime-api.js";
import {
  cleanupAmbientCommentTypingReaction,
  createCommentTypingReactionLifecycle,
} from "./comment-reaction.js";

const resolveFeishuRuntimeAccountMock = vi.hoisted(() => vi.fn());
const createFeishuClientMock = vi.hoisted(() => vi.fn());

vi.mock("./accounts.js", () => ({
  resolveFeishuRuntimeAccount: resolveFeishuRuntimeAccountMock,
}));

vi.mock("./client.js", () => ({
  createFeishuClient: createFeishuClientMock,
}));

describe("createCommentTypingReactionLifecycle", () => {
  const request = vi.fn();

  afterAll(() => {
    vi.doUnmock("./accounts.js");
    vi.doUnmock("./client.js");
    vi.resetModules();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    resolveFeishuRuntimeAccountMock.mockReturnValue({
      accountId: "default",
      configured: true,
      config: { typingIndicator: true },
    });
    createFeishuClientMock.mockReturnValue({ request });
    request.mockResolvedValue({ code: 0, data: {} });
  });

  function createTypingReactionLifecycle(cfg: ClawdbotConfig, replyId?: string) {
    return createCommentTypingReactionLifecycle({
      cfg,
      fileToken: "doc_token_1",
      fileType: "docx",
      replyId,
      runtime: { log: vi.fn() } as never,
    });
  }

  const cleanupAmbientReply = (cfg: ClawdbotConfig) =>
    cleanupAmbientCommentTypingReaction({
      cfg,
      client: { request } as never,
      deliveryContext: {
        channel: "feishu",
        to: "comment:docx:doc_token_1:comment_1",
        threadId: "reply_1",
      },
    });

  it("skips requests when reply_id is missing", async () => {
    const lifecycle = createTypingReactionLifecycle({});

    await lifecycle.start();
    await lifecycle.cleanup();

    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    ["ambient", undefined, 30_000],
    ["ambient", 1_500, 1_500],
    ["lifecycle", 45_000, 45_000],
    ["lifecycle", 250, 250],
  ] as const)(
    "uses one add and one %s cleanup with HTTP setting %s",
    async (cleanup, setting, expected) => {
      const cfg: ClawdbotConfig = {
        timeouts: setting === undefined ? undefined : { "plugin.feishu.http": setting },
      };
      const lifecycle = createTypingReactionLifecycle(cfg, "reply_1");
      await lifecycle.start();
      if (cleanup === "ambient") {
        expect.soft(await cleanupAmbientReply(cfg)).toBe(true);
        expect.soft(request).toHaveBeenCalledTimes(2);
      }
      await lifecycle.cleanup();
      expect(request).toHaveBeenCalledTimes(2);
      for (const [index, action] of ["add", "delete"].entries()) {
        expect(request).toHaveBeenNthCalledWith(index + 1, {
          method: "POST",
          url: "/open-apis/drive/v2/files/doc_token_1/comments/reaction?file_type=docx",
          data: { action, reply_id: "reply_1", reaction_type: "Typing" },
          timeout: expected,
        });
      }
    },
  );
});
