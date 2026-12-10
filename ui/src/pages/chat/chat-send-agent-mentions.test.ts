// @vitest-environment node
import { expect, it } from "vitest";
import { findChatSendPayload, makeChatHost } from "./chat-host.test-support.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

useChatSendBrowserFixture();

const agentsList = {
  defaultId: "main",
  mainKey: "main",
  scope: "per-sender" as const,
  agents: [
    { id: "main" },
    { id: "designer" },
    { id: "scyphazoan" },
    { id: "ops", status: "degraded" as const },
    { id: "system-helper", kind: "system" as const },
  ],
};

async function send(chatMessage: string, extra: Record<string, unknown> = {}) {
  const host = makeChatHost({
    chatMessage,
    agentsList,
    sessionKey: "agent:main:chat",
    requestHandlers: { "chat.send": { status: "started" } },
    ...extra,
  });
  await handleSendChat(host);
  return findChatSendPayload(host);
}

it("sends spans for several inline agent mentions beside the plain text", async () => {
  const payload = await send("  @designer more purple icon for @scyphazoan  ");
  expect(payload).toMatchObject({
    message: "@designer more purple icon for @scyphazoan",
    agentMentions: [
      { agentId: "designer", start: 0, end: 9 },
      { agentId: "scyphazoan", start: 31, end: 42 },
    ],
  });
});

it("offsets agent spans past a quoted reply prefix and never reads inside it", async () => {
  const payload = await send("@designer redo it", {
    chatReplyTarget: { messageId: "reply", text: "@scyphazoan quote", senderLabel: "Reader" },
  });
  const message = String(payload.message);
  expect(payload.agentMentions).toEqual([
    {
      agentId: "designer",
      start: message.indexOf("@designer"),
      end: message.indexOf("@designer") + 9,
    },
  ]);
});

it.each([
  ["a plain message", "no mentions here"],
  ["the session's own agent", "ask @main about it"],
  ["a degraded agent", "ask @ops about it"],
  ["a system agent", "ask @system-helper about it"],
  ["an unknown id", "ask @nobody about it"],
  ["an email address", "mail me@designer.com"],
  ["a code span", "ask `@designer`"],
  ["a slash command", "/say @designer"],
])("omits agentMentions for %s", async (_name, message) => {
  const payload = await send(message);
  expect(payload).not.toHaveProperty("agentMentions");
});

it("omits agentMentions in incognito sessions", async () => {
  const payload = await send("@designer hello", {
    sessionKey: "agent:main:dashboard:incognito-abc",
  });
  expect(payload).not.toHaveProperty("agentMentions");
});

it("does not let a person selection double as an agent mention", async () => {
  const payload = await send("@designer and @scyphazoan", {
    chatMentions: [{ profileId: "profile-designer", start: 0, end: 9 }],
  });
  expect(payload.agentMentions).toEqual([{ agentId: "scyphazoan", start: 14, end: 25 }]);
  expect(payload.mentions).toEqual([{ profileId: "profile-designer", start: 0, end: 9 }]);
});
