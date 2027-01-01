import { expect, it } from "vitest";
import { normalizeLegacySessionEntryDelivery } from "../../infra/state-migrations.legacy-session-store.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { conversationIdentityFromMsgContext } from "./conversation-identity-inbound.js";
import { conversationIdentityFromSessionEntry as conversationIdentityFromCanonicalSessionEntry } from "./conversation-identity.js";
import { isBindableConversationAddress } from "./conversation-record-policy.js";
import type { SessionEntry, SessionOrigin } from "./types.js";

type LegacyDeliveryFixture = SessionEntry & {
  deliveryContext?: DeliveryContext;
  origin?: SessionOrigin;
  channel?: string;
};

const defaults = { sessionId: "session-main", updatedAt: 100, chatType: "direct" as const };
const stored = (entry: Omit<LegacyDeliveryFixture, "sessionId" | "updatedAt">) =>
  conversationIdentityFromCanonicalSessionEntry(
    normalizeLegacySessionEntryDelivery({ ...defaults, ...entry }),
  );

const reefPeer = "reef:peer-b";
const discordOrigin = { provider: "discord", accountId: "default" };
const channelTarget = "channel:ops-room";
const threadId = "user-context";
const route = (channel: string, to: string, thread?: string): DeliveryContext => ({
  channel,
  to,
  accountId: "default",
  threadId: thread,
});
type Inbound = Parameters<typeof conversationIdentityFromMsgContext>[0];
const liveIdentity = (ctx: Inbound["ctx"], groupResolution?: Inbound["groupResolution"]) =>
  conversationIdentityFromMsgContext({
    ctx: { Provider: "reef", ChatType: "direct", ...ctx },
    groupResolution,
  });

it("rejects a peer id without an exact delivery target", () => {
  expect(stored({ chatType: "channel", channel: "discord", groupId: "ops-room" })).toBeNull();
});

it("keeps the canonical outbound peer separate from its alias", () => {
  const identity = stored({
    deliveryContext: route("discord", "user:delivery-alias-456"),
    origin: {
      ...discordOrigin,
      chatType: "direct",
      from: "discord:canonical-peer-123",
      to: "user:delivery-alias-456",
      nativeDirectUserId: "canonical-peer-123",
    },
  });

  expect(identity).toMatchObject({
    conversationRef: "conv_a97f28e8d3dd98471fb5d4127b1e8635",
    channel: "discord",
    deliveryTarget: "user:delivery-alias-456",
    nativeDirectUserId: "canonical-peer-123",
    peerId: "canonical-peer-123",
  });
});

it("keeps fallback origin targets paired with their origin channel", () => {
  const identity = stored({
    channel: "discord",
    origin: { provider: "reef", accountId: "work", from: reefPeer },
  });

  expect(identity).toMatchObject({
    accountId: "work",
    channel: "reef",
    deliveryTarget: reefPeer,
    peerId: "peer-b",
  });
});

it.each([
  {
    name: "live sender overrides native metadata",
    ctx: { From: reefPeer, OriginatingTo: "reef:self", NativeDirectUserId: "peer-a" },
    expected: {
      nativeDirectUserId: "peer-a",
      conversationRef: "conv_2a52ef1ffbd704d8b49729e7527e331c",
    },
  },
  {
    name: "heartbeat uses the origin, not execution sender",
    ctx: {
      From: "reef:owner",
      To: "reef:owner",
      InternalTurnSource: "heartbeat",
      OriginatingChannel: "reef",
      OriginatingTo: reefPeer,
      AccountId: "work",
      MessageThreadId: "thread-b",
    },
    expected: { kind: "direct", accountId: "work", threadId: "thread-b" },
  },
] as const)("$name", ({ ctx, expected }) => {
  expect(liveIdentity(ctx)).toMatchObject({
    deliveryTarget: reefPeer,
    peerId: "peer-b",
    ...expected,
  });
});

it.each([
  ["telegram:staff:-100123", "group"],
  ["tg:staff:channel:-100123:7", "group"],
  ["telegram:staff:channel:-100123:direct-topic:77", "group"],
  ["channel:77", "direct"],
  ["tg:other:staff:channel:-100123:7", "direct"],
  ["telegram:staff:-100123:topic:7", "group"],
  ["telegram:-100123:direct-topic:77", "group"],
  ["-100123:direct-topic:77", "group"],
  ["telegram:group:-100123:direct-topic:77", "group"],
  ["tg:bot2:group:-100123", "group"],
  ["group:telegram:-100123", "group"],
  ["telegram:group:tg:-100123:topic:7", "group"],
  ["telegram:group:@mygroup", "group"],
  ["telegram:group:@mygroup:topic:7", "group"],
  ["telegram:staff:group:@mygroup", "group"],
  ["telegram:staff:12345:topic:7", "direct"],
  ["telegram:staff:@mygroup", "direct"],
  ["telegram:@mygroup", "direct"],
] as const)("classifies the external Telegram address %s as %s", (target, kind) => {
  expect(stored({ deliveryContext: route("telegram", target) })).toMatchObject({ kind });
  expect(
    isBindableConversationAddress({ kind: "direct", channel: "telegram", delivery_target: target }),
  ).toBe(kind === "direct");
});

it("captures a cron turn's external Telegram forum destination as a group", () => {
  const target = "telegram:-100123:topic:7";
  const live = liveIdentity({
    InternalTurnSource: "cron",
    OriginatingChannel: "telegram",
    OriginatingTo: target,
    From: "telegram:23456",
    MessageThreadId: 7,
  });
  expect(live).toMatchObject({ kind: "group", deliveryTarget: target, threadId: "7" });
  expect(live?.conversationRef).toBe(
    stored({ deliveryContext: route("telegram", target, "7") })?.conversationRef,
  );
});

it("normalizes General before applying the forum endpoint namespace", () => {
  const resolve = (target: string, owner?: string) =>
    liveIdentity({
      Provider: "telegram",
      ChatType: "group",
      From: "telegram:group:-100123:topic:1",
      To: target,
      MessageThreadId: 1,
      ConversationRouteThreadOwnerId: owner,
    });
  const target = "telegram:-100123:topic:1";
  const general = resolve(target, "first");
  expect(general).toMatchObject({ peerId: "-100123", deliveryTarget: "telegram:-100123" });
  expect(general?.conversationRef).toBe(resolve("telegram:-100123", "first")?.conversationRef);
  expect(general?.conversationRef).not.toBe(resolve(target, "second")?.conversationRef);
  expect(general?.conversationRef).not.toBe(resolve(target)?.conversationRef);
});

it("keeps chosen thread labels separate from an address-only session display", () => {
  const group = {
    chatType: "group" as const,
    groupId: "ops-room",
    displayName: "discord:g-ops-room",
    deliveryContext: route("discord", channelTarget, threadId),
  };
  expect(stored(group)?.label).toBeUndefined();
  expect(stored(group)?.fallbackLabel).toBe(group.displayName);
  expect(stored({ ...group, label: "Release plan" })?.label).toBe("Release plan");
  expect(stored({ ...group, displayName: "On call" })?.label).toBe("On call");
  expect(stored({ ...group, topicName: "Ops room" })?.label).toBe(group.displayName);
  expect(stored({ ...group, deliveryContext: route("discord", channelTarget) })?.label).toBe(
    group.displayName,
  );
});

it("distinguishes a parent forum display from a chosen thread name", () => {
  const forum = {
    chatType: "group" as const,
    groupId: "-1007:topic:82",
    subject: "Build Team",
    displayName: "telegram:g-build-team",
    deliveryContext: route("telegram", "telegram:-1007:topic:82", "82"),
  };
  const generated = stored(forum);
  expect(generated?.label).toBeUndefined();
  expect(generated?.fallbackLabel).toBe(forum.displayName);
  expect(stored({ ...forum, label: "Release plan" })?.label).toBe("Release plan");
  expect(stored({ ...forum, displayName: "On call" })?.label).toBe("On call");
  expect(stored({ ...forum, topicName: "Build Team" })?.label).toBe(forum.displayName);
  expect(stored({ ...forum, deliveryContext: route("telegram", "telegram:-1007") })?.label).toBe(
    forum.displayName,
  );
});

it("keeps a Matrix room title when its slug also matches the thread parent", () => {
  const displayName = "matrix:g-ops-example.org";
  const identity = stored({
    chatType: "channel",
    groupId: "!ops:example.org",
    displayName,
    subject: "Ops Example.org",
    deliveryContext: route("matrix", "room:!ops:example.org", "$ThreadRoot:example.org"),
  });
  expect(identity?.label).toBe(displayName);
  expect(identity).not.toHaveProperty("fallbackLabel");
});

it("matches live and persisted thread addresses", () => {
  const persisted = stored({
    chatType: "channel",
    groupId: "ops-room",
    deliveryContext: route("discord", channelTarget, threadId),
    origin: { ...discordOrigin, nativeChannelId: "ops-room" },
  });
  const live = liveIdentity(
    {
      Provider: "discord",
      AccountId: "default",
      ChatType: "channel",
      From: "discord:channel:ops-room",
      OriginatingTo: channelTarget,
      NativeChannelId: "ops-room",
      MessageThreadId: threadId,
      ThreadParentId: "unpersisted-parent-id",
    },
    {
      key: "discord:channel:ops-room",
      channel: "discord",
      id: "ops-room",
      chatType: "channel",
    },
  );

  expect(live).toMatchObject({
    conversationRef: persisted?.conversationRef,
    deliveryTarget: channelTarget,
  });
  expect(persisted).toMatchObject({ deliveryTarget: channelTarget });
  expect(live?.parentConversationRef).toBeUndefined();
});
