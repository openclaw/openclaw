import path from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resolveGatewaySessionDisplayName } from "../../gateway/session-utils-display.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { sessionDeliveryOrigin } from "../../utils/delivery-context.read.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { importedForumThread } from "./conversation-delivery-store.test-support.js";
import {
  updateSessionLastRouteInScope,
  loadSessionEntry,
  recordInboundSessionMeta,
  replaceSessionEntry,
} from "./session-accessor.js";
import { deliveryThreadTitleRoute } from "./thread-title.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(async () => {
  await closeOpenClawAgentDatabasesAsync();
  await closeStateDatabaseForTest();
});

it("shows an X root until the first addressed task, without replacing existing names", async () => {
  const storePath = path.join(tempDirs.make("openclaw-x-opening-title-"), "sessions.json");
  const root = "@writer: Coastal field guide";
  const sessionKey = "agent:main:x:group:500";
  const scope = { storePath, sessionKey };
  const priorSubject = "@7: Please help";
  for (const [seed, savedTitle] of [
    [{}, undefined],
    [{ subject: priorSubject, displayName: "Prepared name" }, "Prepared name"],
    [{ label: root }, root],
    [{ subject: priorSubject, displayName: "x:@7-please-help" }, root],
  ] as const) {
    await replaceSessionEntry(scope, { sessionId: "thread", updatedAt: 123, ...seed });
    for (const [RawBody, expected] of [
      ["@helper @RoboClawBot", root],
      ["@RoboClawBot @helper", root],
      [
        "@helper @RoboClawBot, Compare @shop's mobile checkouts",
        "Compare @shop's mobile checkouts",
      ],
      ["Inspect the follow-up", "Compare @shop's mobile checkouts"],
    ]) {
      await recordInboundSessionMeta({
        ...scope,
        ctx: {
          Provider: "x",
          From: "x:group:500",
          ChatType: "group",
          ConversationLabel: root,
          GroupSubject: root,
          InboundEventKind: "user_request",
          RawBody,
          ChannelContext: { chat: { botUsername: "roboclawbot" } },
        },
      });
      const entry = loadSessionEntry(scope);
      expect(sessionDeliveryOrigin(entry ?? undefined)?.label).toBe(root);
      if ("label" in seed) {
        expect(entry?.displayName).toBeUndefined();
      }
      expect(entry?.subject).toBe(root);
      expect(resolveGatewaySessionDisplayName(sessionKey, entry ?? undefined)).toBe(
        savedTitle ?? expected,
      );
    }
  }
});

it("only renames a forum session on the confirmed endpoint and address", async () => {
  const { sessionKey, route } = importedForumThread("first");
  const scope = {
    storePath: path.join(tempDirs.make("forum-owner-"), "sessions.json"),
    sessionKey,
  };
  await updateSessionLastRouteInScope(scope, {
    ...route,
    ctx: { ...route.ctx, TopicName: "Initial" },
  });
  const before = loadSessionEntry(scope);
  expect(before?.topicName).toBe("Initial");
  const rename = (owner: string | null, name: string, threadId = 82) =>
    recordInboundSessionMeta(
      {
        ...scope,
        createIfMissing: false,
        ctx: {
          Provider: "telegram",
          AccountId: "work",
          ChatType: "group",
          MessageThreadId: threadId,
          From: `telegram:group:-1007:topic:${threadId}`,
          TopicName: name,
          ConversationRouteThreadOwnerId: owner,
        },
      },
      { keepDeliveryRoute: true },
    );
  await rename("second", "Wrong endpoint");
  await rename(null, "Wrong default");
  await rename("first", "Wrong topic", 83);
  expect(loadSessionEntry(scope)).toEqual(before);
  await rename("first", "Confirmed");
  expect(loadSessionEntry(scope)).toMatchObject({
    topicName: "Confirmed",
    delivery: before?.delivery,
  });
});

it("matches the private topic peer after a reply uses a topic-qualified address", async () => {
  const scope = {
    storePath: path.join(tempDirs.make("openclaw-topic-peer-"), "sessions.json"),
    sessionKey: "agent:main:main:thread:456:77",
  };
  await replaceSessionEntry(scope, { sessionId: "topic-peer", updatedAt: 123 });
  const ctx = {
    Provider: "telegram",
    Surface: "telegram",
    ChatType: "direct",
    From: "telegram:direct:456",
    To: "telegram:456",
    AccountId: "default",
    MessageThreadId: "77",
  };
  await recordInboundSessionMeta({
    ...scope,
    ctx: { ...ctx, ThreadLabel: "Saved", ThreadLabelSource: "explicit" },
  });
  const target = "telegram:456:topic:77";
  await recordInboundSessionMeta({
    ...scope,
    ctx: {
      ...ctx,
      OriginatingTo: target,
      To: target,
      From: target,
      NativeDirectUserId: "456",
      MessageThreadId: 77,
    },
  });
  const replied = loadSessionEntry(scope);
  expect(replied?.topicName).toBe("Saved");
  expect(sessionDeliveryOrigin(replied ?? undefined)?.to).toBe(target);
  await recordInboundSessionMeta(
    {
      ...scope,
      createIfMissing: false,
      ctx: { ...ctx, ThreadLabel: "Renamed", ThreadLabelSource: "explicit" },
    },
    { keepDeliveryRoute: true },
  );
  expect(loadSessionEntry(scope)).toMatchObject({
    topicName: "Renamed",
    topicNameSource: "explicit",
    updatedAt: 123,
    delivery: replied?.delivery,
  });
});

it("displays a scoped SDK title on its delivery without inbound chat metadata", () => {
  const key = "agent:main:main";
  const deliveryFor = (accountId: string) =>
    normalizeSessionDeliveryState({
      context: { channel: "telegram", to: "telegram:42001", accountId, threadId: 77 },
    });
  const delivery = deliveryFor("alerts");
  const entry = {
    sessionId: "sdk-edit",
    updatedAt: 123,
    chatType: "direct" as const,
    delivery,
    topicName: "Outlook",
    topicNameRoute: deliveryThreadTitleRoute(delivery),
  };
  expect(entry.topicNameRoute).toBeDefined();
  expect(resolveGatewaySessionDisplayName(key, entry)).toBe("Outlook");
  expect(resolveGatewaySessionDisplayName(key, { ...entry, label: "Manual" })).toBe("Manual");
  for (const inactive of [
    { ...entry, delivery: deliveryFor("work") },
    { ...entry, topicNameRoute: null },
  ]) {
    expect(resolveGatewaySessionDisplayName(key, inactive)).not.toBe("Outlook");
    const mirrored = { ...inactive, displayName: entry.topicName };
    expect.soft(resolveGatewaySessionDisplayName(key, mirrored)).not.toBe("Outlook");
    expect(resolveGatewaySessionDisplayName(key, { ...mirrored, label: "Manual" })).toBe("Manual");
    expect(resolveGatewaySessionDisplayName(key, { ...inactive, displayName: "Local" })).toBe(
      "Local",
    );
  }
});

it("publishes private Telegram topic renames when conversation label is the sender", async () => {
  const storePath = path.join(tempDirs.make("openclaw-topic-title-"), "sessions.json");
  const sessionKey = "agent:main:telegram:direct:42001:thread:77";
  const scope = { sessionKey, storePath };
  await replaceSessionEntry(scope, {
    sessionId: "private-topic-rename",
    updatedAt: 123,
    displayName: "New Chat",
  });
  let expectedTitle = "Test 4";
  const onCommittedRow = vi.fn<Parameters<typeof sessionChanges.subscribe>[0]>((change) => {
    if ("sessionKey" in change && change.sessionKey === sessionKey) {
      expect(loadSessionEntry(scope)).toMatchObject({
        updatedAt: 123,
        topicName: expectedTitle,
      });
    }
  });
  const unsubscribe = sessionChanges.subscribe(onCommittedRow);
  onTestFinished(unsubscribe);
  const ctx = {
    Provider: "telegram",
    Surface: "telegram",
    ChatType: "direct",
    From: "telegram:direct:42001",
    To: "telegram:42001",
    AccountId: "default",
    MessageThreadId: "77",
    ConversationLabel: "Synthetic Sender",
    SessionKey: sessionKey,
  };
  const rename = (title: string, source?: "automatic" | "created" | "explicit" | "quoted") =>
    recordInboundSessionMeta({
      ...scope,
      ctx: { ...ctx, ThreadLabel: title, ThreadLabelSource: source },
    });
  const first = await rename("Test 4", "automatic");
  expect(sessionDeliveryOrigin(first ?? undefined)?.label).toBe("Synthetic Sender");
  expect(first?.topicName).toBe("Test 4");
  expect(onCommittedRow).toHaveBeenCalledWith(expect.objectContaining({ sessionKey }));
  await rename("Test 4");
  await rename("Original", "quoted");
  expect(loadSessionEntry(scope)?.topicNameSource).toBe("automatic");

  expectedTitle = "Test 5";
  await rename("Test 5", "explicit");
  await rename("Initial title", "created");
  await rename("New Thread", "automatic");

  expect(loadSessionEntry(scope)).toMatchObject({
    sessionId: "private-topic-rename",
    displayName: "New Chat",
    topicName: "Test 5",
    topicNameSource: "explicit",
    updatedAt: 123,
  });
  const delivery = loadSessionEntry(scope)?.delivery;
  for (const other of [{ AccountId: "work" }, { To: "telegram:42002" }, { MessageThreadId: 78 }]) {
    await recordInboundSessionMeta(
      {
        ...scope,
        createIfMissing: false,
        ctx: { ...ctx, ...other, ThreadLabel: "Other title", ThreadLabelSource: "explicit" },
      },
      { keepDeliveryRoute: true },
    );
    expect(loadSessionEntry(scope)).toMatchObject({ topicName: expectedTitle, delivery });
  }
  expectedTitle = "Test 6";
  await recordInboundSessionMeta(
    {
      ...scope,
      createIfMissing: false,
      ctx: {
        ...ctx,
        ThreadLabel: expectedTitle,
        ThreadLabelSource: "explicit",
      },
    },
    { keepDeliveryRoute: true },
  );
  expect(loadSessionEntry(scope)).toMatchObject({
    sessionId: "private-topic-rename",
    updatedAt: 123,
    topicName: "Test 6",
    topicNameSource: "explicit",
    delivery,
  });
});

it("keeps an address-only legacy title with its recorded primary across repeated inbound moves", async () => {
  const storePath = path.join(tempDirs.make("openclaw-title-primary-"), "sessions.json");
  const scope = { storePath, sessionKey: "agent:main:main:thread:42001:77" };
  const route = { channel: "telegram", accountId: "default", to: "telegram:42001", threadId: 77 };
  const speak = async (threadOwnerId: string) => {
    const ctx = {
      Provider: route.channel,
      AccountId: route.accountId,
      From: "telegram:direct:42001",
      To: route.to,
      ChatType: "direct" as const,
      MessageThreadId: route.threadId,
      ConversationRouteThreadOwnerId: threadOwnerId,
    };
    await recordInboundSessionMeta({ ...scope, ctx });
    await updateSessionLastRouteInScope(scope, { ...route, threadOwnerId, ctx });
    return loadSessionEntry(scope);
  };
  const original = await speak("123456");
  if (!original?.delivery) {
    throw new Error("Missing original private topic");
  }
  const bare = deliveryThreadTitleRoute(original.delivery);
  expect(bare).toBeDefined();
  await replaceSessionEntry(scope, {
    ...original,
    topicName: "Legacy",
    topicNameSource: "explicit",
    topicNameRoute: bare,
  });
  expect(loadSessionEntry(scope)?.topicNameRoute).toBe(bare);
  expect((await speak("654321"))?.topicName).toBeUndefined();
  expect((await speak("654321"))?.topicName).toBeUndefined();
  expect(await speak("123456")).toMatchObject({ topicName: "Legacy", topicNameSource: "explicit" });
  expect((await speak("654321"))?.topicName).toBeUndefined();
  expect((await speak("123456"))?.topicName).toBe("Legacy");
});
