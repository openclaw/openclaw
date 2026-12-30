import path from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resolveGatewaySessionDisplayName } from "../../gateway/session-utils-display.js";
import { prepareSessionEntryPatch } from "../../plugin-sdk/session-store-runtime.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { sessionDeliveryOrigin } from "../../utils/delivery-context.read.js";
import {
  loadSessionEntry,
  recordInboundSessionMeta,
  replaceSessionEntry,
} from "./session-accessor.js";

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
  const rename = (title: string) =>
    recordInboundSessionMeta({ ...scope, ctx: { ...ctx, ThreadLabel: title } });
  const first = await rename("Test 4");
  expect(sessionDeliveryOrigin(first ?? undefined)?.label).toBe("Synthetic Sender");
  expect(first?.topicName).toBe("Test 4");
  expect(onCommittedRow).toHaveBeenCalledWith(expect.objectContaining({ sessionKey }));
  await rename("Test 4");

  expectedTitle = "Test 5";
  await rename("Test 5");

  expect(loadSessionEntry(scope)).toMatchObject({
    sessionId: "private-topic-rename",
    displayName: "New Chat",
    topicName: "Test 5",
    updatedAt: 123,
  });
});

it("projects Discord thread titles to the Gateway row without retitling shared or Telegram rows", async () => {
  const storePath = path.join(tempDirs.make("openclaw-discord-thread-title-"), "sessions.json");
  const threadKey = "agent:main:discord:channel:999";
  const threadScope = { storePath, sessionKey: threadKey };
  await replaceSessionEntry(threadScope, { sessionId: "thread", updatedAt: 123 });
  await recordInboundSessionMeta({
    ...threadScope,
    ctx: {
      Provider: "discord",
      Surface: "discord",
      ChatType: "channel",
      From: "discord:channel:999",
      To: "channel:999",
      GroupSubject: "#general",
      GroupChannel: "#general",
      GroupSpace: "1578088371077644418",
      TopicName: "Slow nightly backup",
      SessionKey: threadKey,
    },
  });
  const recorded = loadSessionEntry(threadScope);
  expect(recorded).toMatchObject({ topicName: "Slow nightly backup", groupChannel: "#general" });
  expect(resolveGatewaySessionDisplayName(threadKey, recorded ?? undefined)).toBe(
    "Slow nightly backup",
  );

  // A later display-only rename patches topicName in place; recency is preserved.
  await prepareSessionEntryPatch({
    agentId: "main",
    storePath,
    sessionKey: threadKey,
    preserveActivity: true,
    prepare: (entry) =>
      entry.topicName === "Renamed by hand" ? null : { topicName: "Renamed by hand" },
  });
  const renamed = loadSessionEntry(threadScope);
  expect(renamed?.updatedAt).toBe(recorded?.updatedAt);
  expect(resolveGatewaySessionDisplayName(threadKey, renamed ?? undefined)).toBe("Renamed by hand");

  // Shared-main turns carry no TopicName, so the main row keeps the parent label.
  const mainKey = "agent:main:main";
  const mainScope = { storePath, sessionKey: mainKey };
  await replaceSessionEntry(mainScope, { sessionId: "main", updatedAt: 456 });
  await recordInboundSessionMeta({
    ...mainScope,
    ctx: {
      Provider: "discord",
      Surface: "discord",
      ChatType: "channel",
      From: "discord:channel:999",
      To: "channel:999",
      GroupSubject: "#general",
      GroupChannel: "#general",
      GroupSpace: "1578088371077644418",
      SessionKey: mainKey,
    },
  });
  const main = loadSessionEntry(mainScope);
  expect(main?.topicName).toBeUndefined();
  expect(resolveGatewaySessionDisplayName(mainKey, main ?? undefined)).not.toBe(
    "Slow nightly backup",
  );

  // Existing Telegram forum rows keep the group title ahead of the topic name.
  const telegramKey = "agent:main:telegram:group:-100123";
  const telegramScope = { storePath, sessionKey: telegramKey };
  await replaceSessionEntry(telegramScope, {
    sessionId: "telegram",
    updatedAt: 789,
    groupChannel: "#Project Team",
    topicName: "Planning",
  });
  expect(
    resolveGatewaySessionDisplayName(telegramKey, loadSessionEntry(telegramScope) ?? undefined),
  ).toBe("#Project Team");
});
