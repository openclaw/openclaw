import { describe, expect, it } from "vitest";
import { buildConversationRef } from "../../../../src/routing/conversation-ref.ts";
import {
  resolveChannelSenderAvatarUrl,
  type ChannelSenderAvatarSource,
} from "./channel-sender-avatar.ts";
import { resolveMessageSender, type SenderIdentity } from "./sender-label.ts";

const sender: SenderIdentity = {
  nativeDirectThreadId: null,
  name: "Riley Adams",
  identity: {
    type: "observation",
    pluginId: "telegram",
    accountId: "sample-bot",
    id: "1000000001",
    senderKind: "human",
  },
};
const session: ChannelSenderAvatarSource = {
  key: "agent:main:main",
  channelAvatarUrl: "/__openclaw__/channel-avatar/agent%3Amain%3Amain?v=portrait-1",
  origin: {
    provider: "telegram",
    accountId: "sample-bot",
    chatType: "direct",
    from: "telegram:1000000001",
  },
};

describe("observed sender channel portraits", () => {
  it("binds a native DM photo to its channel, account, sender and image revision without rewriting identity", () => {
    const before = structuredClone(sender);
    const url = new URL(resolveChannelSenderAvatarUrl(sender, session)!, "http://localhost");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      v: "portrait-1",
      provider: "telegram",
      account: "sample-bot",
      sender: "1000000001",
    });
    expect(sender).toEqual(before);
  });

  it.each([
    { provider: "slack" },
    { threadId: 42 },
    { accountId: "another-bot" },
    { from: "telegram:1000000002" },
    { chatType: "group" },
    { from: undefined },
  ] satisfies Partial<NonNullable<ChannelSenderAvatarSource["origin"]>>[])(
    "does not borrow another source's photo: %j",
    (origin) => {
      expect(
        resolveChannelSenderAvatarUrl(sender, {
          ...session,
          origin: { ...session.origin, ...origin },
        }),
      ).toBeNull();
    },
  );

  it.each([
    "https://example.test/photo.png",
    "//example.test/photo.png",
    "/api/users/gateway-owner/avatar",
    "/__openclaw__/channel-avatar/another-session?v=portrait-1",
    "/__openclaw__/channel-avatar/agent%3Amain%3Amain",
  ])("rejects a noncanonical or unbound route: %s", (channelAvatarUrl) => {
    expect(resolveChannelSenderAvatarUrl(sender, { ...session, channelAvatarUrl })).toBeNull();
  });

  it("checks the original turn even when a shared session last received a DM from the same sender", () => {
    const source = {
      channel: "telegram",
      accountId: "sample-bot",
      peerId: "1000000001",
      kind: "direct" as const,
    };
    const direct = { channel: source.channel, conversationRef: buildConversationRef(source) };
    const photo = (transport: unknown, senderId = source.peerId) =>
      resolveChannelSenderAvatarUrl(
        resolveMessageSender({
          senderId,
          senderName: sender.name,
          senderIdentity: sender.identity,
          transport,
        })!,
        session,
      );
    expect(photo(direct)).toContain("sender=1000000001");
    expect(photo(direct, "1000000002")).toBeNull();
    for (const transport of [
      undefined,
      {},
      { ...direct, threadId: "42" },
      { ...direct, accountId: "other" },
      { ...direct, channel: "other" },
      { ...direct, conversationRef: buildConversationRef({ ...source, kind: "group" }) },
      { ...direct, conversationRef: buildConversationRef({ ...source, peerId: "1000000002" }) },
      { ...direct, conversationRef: buildConversationRef({ ...source, accountId: "other" }) },
      { ...direct, conversationRef: buildConversationRef({ ...source, threadId: "42" }) },
    ]) {
      expect(photo(transport)).toBeNull();
    }
  });

  it("matches a private topic only when the turn, direct reference and origin agree", () => {
    const source = {
      channel: "telegram",
      accountId: "sample-bot",
      peerId: "1000000001",
      kind: "direct" as const,
      threadId: "42",
    };
    const topic = {
      channel: source.channel,
      threadId: source.threadId,
      conversationRef: buildConversationRef(source),
    };
    const photo = (
      transport: unknown,
      threadId?: string | number,
      chatType: "direct" | "group" = "direct",
    ) =>
      resolveChannelSenderAvatarUrl(
        resolveMessageSender({
          senderId: source.peerId,
          senderIdentity: sender.identity,
          transport,
        })!,
        { ...session, origin: { ...session.origin, threadId, chatType } },
      );
    expect(photo(topic, 42)).toContain("sender=1000000001");
    expect(photo(topic, "42")).toEqual(photo(topic, 42));
    expect(photo(topic)).toBeNull();
    expect(photo(topic, 43)).toBeNull();
    expect(photo(topic, 42, "group")).toBeNull();
    const rootRef = buildConversationRef({ ...source, threadId: undefined });
    expect(photo({ ...topic, threadId: "", conversationRef: rootRef }, "")).toBeNull();
    for (const transport of [
      { ...topic, threadId: undefined },
      { ...topic, threadId: 42 },
      { ...topic, threadId: "43" },
      { ...topic, conversationRef: undefined },
      { ...topic, conversationRef: rootRef },
      { ...topic, conversationRef: buildConversationRef({ ...source, threadId: "43" }) },
      {
        ...topic,
        conversationRef: buildConversationRef({
          ...source,
          kind: "group",
          peerId: "-123:topic:42",
        }),
      },
    ]) {
      expect(photo(transport, 42)).toBeNull();
    }
  });

  it("never substitutes a channel photo for a profile or unattributed sender", () => {
    expect(
      resolveChannelSenderAvatarUrl(
        { name: sender.name, identity: { type: "profile", id: "gateway-owner" } },
        session,
      ),
    ).toBeNull();
    expect(
      resolveChannelSenderAvatarUrl({ name: sender.name, id: "1000000001" }, session),
    ).toBeNull();
    expect(resolveChannelSenderAvatarUrl(sender, undefined)).toBeNull();
  });
});
