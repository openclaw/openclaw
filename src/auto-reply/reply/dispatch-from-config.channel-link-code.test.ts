import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { settleReplyDispatcher } from "../dispatch-dispatcher.js";
import type { ReplyPayload } from "../types.js";
import {
  createDispatcher,
  mocks,
  transcriptMocks,
} from "./dispatch-from-config.shared.test-harness.js";
import {
  describe0BeforeEach0,
  dispatchReplyFromConfig,
  globalBeforeAll0,
  setNoAbort,
} from "./dispatch-from-config.test-support.js";
import { buildTestCtx } from "./test-ctx.js";

beforeAll(globalBeforeAll0);

describe("dispatchReplyFromConfig link codes", () => {
  beforeEach(describe0BeforeEach0);

  it("answers a direct-message link code without starting an agent turn", async () => {
    setNoAbort();
    const reply = { text: "Linked this account to your profile." };
    mocks.tryRedeemChannelLinkCode.mockResolvedValue({ handled: true, reply });
    const dispatcher = createDispatcher();
    const replyResolver = vi.fn(async () => ({ text: "should not run" }) as ReplyPayload);
    const ctx = buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      MessageSid: "link-code-message",
      Body: "link ABCD-EFGH",
      CommandBody: "link ABCD-EFGH",
      SessionKey: "agent:main:telegram:direct:peer",
    });

    // Message-tool-only visibility has no agent turn to answer, so the link reply still goes out.
    await dispatchReplyFromConfig({
      ctx,
      cfg: { messages: { visibleReplies: "message_tool" } } as OpenClawConfig,
      dispatcher,
      replyResolver,
    });

    expect(mocks.tryRedeemChannelLinkCode).toHaveBeenCalledOnce();
    await settleReplyDispatcher({ dispatcher });
    expect(replyResolver).not.toHaveBeenCalled();
    expect(dispatcher.sendFinalReply).toHaveBeenCalledWith(reply);
    expect(transcriptMocks.appendAssistantMessageToSessionTranscript).toHaveBeenCalledWith(
      expect.objectContaining({ contextFreeCommand: true }),
    );
  });
});
