import { describe, expect, it } from "vitest";
import { resolveFeishuTopicAutoThreadAnchor } from "./topic-anchors.js";

describe("Feishu topic action routing", () => {
  const sessionKey = "feishu:group:oc_group:topic:omt_topic";
  const toolContext = { currentChannelProvider: "feishu", currentChannelId: "oc_group" };
  const ctx = { sessionKey, toolContext, params: {} };

  it.each([
    sessionKey,
    `agent:main:${sessionKey}:sender:ou_member`,
    "agent:main:feishu:channel:oc_group:topic:omt_topic",
  ])("keeps the topic for a proactive send from %s", (key) => {
    expect(
      resolveFeishuTopicAutoThreadAnchor({ ...ctx, sessionKey: key }, "work", "chat:oc_group"),
    ).toBe("omt_topic");
  });

  it("keeps the current native message in preference to both thread and topic", () => {
    expect(
      resolveFeishuTopicAutoThreadAnchor(
        {
          ...ctx,
          toolContext: {
            ...toolContext,
            currentMessageId: "om_reply",
            currentThreadTs: "om_thread",
          },
        },
        "work",
        "chat:oc_group",
      ),
    ).toBe("om_reply");
  });

  it.each([
    { params: { topLevel: true } },
    { params: { threadId: null } },
    { requesterAccountId: "other" },
    { sessionKey: "feishu:group:oc_other:topic:omt_topic" },
    { sessionKey: "feishu:group:oc_group" },
    { sessionKey: "other:group:oc_group:topic:omt_topic" },
    { sessionKey: "agent:main:feishu:group:oc_group:topic:omt_topic:run:other" },
    { toolContext: { ...toolContext, currentChannelProvider: "other" } },
    { toolContext: { ...toolContext, currentMessagingTarget: "chat:oc_other" } },
    { toolContext: {} },
  ])("does not restore a rejected source topic for %o", (override) => {
    expect(
      resolveFeishuTopicAutoThreadAnchor({ ...ctx, ...override }, "work", "chat:oc_group"),
    ).toBeUndefined();
  });
});
