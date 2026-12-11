import { expect, it } from "vitest";
import { prepareSlackMessage } from "./prepare.js";
import { createInboundSlackTestContext, createSlackTestAccount } from "./prepare.test-helpers.js";

it("pins the queued reply policy to the Slack Agent View root", async () => {
  const account = createSlackTestAccount({ replyToModeByChatType: { direct: "all" } });
  const ctx = createInboundSlackTestContext({ cfg: { channels: { slack: account.config } } });
  await ctx.recordSlackAgentView();
  const prepared = await prepareSlackMessage({
    ctx,
    account,
    message: {
      type: "message",
      channel: "D123",
      channel_type: "im",
      user: "U1",
      ts: "10.100",
      thread_ts: "10.000",
      parent_user_id: "U1",
      text: "follow up",
    },
    opts: { source: "message" },
  });
  expect(prepared?.ctxPayload).toMatchObject({ MessageThreadId: "10.000", ReplyToMode: "off" });
});
