import path from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { recordInboundSession } from "../../channels/session.js";
import { resolveGatewaySessionDisplayName } from "../../gateway/session-utils-display.js";
import { onSessionLifecycleEvent } from "../../sessions/session-lifecycle-events.js";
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

it("rejects a delayed Telegram title when reset follows the final read", async () => {
  const storePath = path.join(tempDirs.make("openclaw-topic-reset-"), "sessions.json");
  const sessionKey = "agent:main:telegram:direct:42001:thread:77";
  const scope = { sessionKey, storePath };
  const initial = { sessionId: "same-id", updatedAt: 123 };
  await replaceSessionEntry(scope, initial);
  const read = loadSessionEntry(scope);
  if (!read) {
    throw new Error("Missing original topic session");
  }
  const expectedOccurrence = {
    sessionId: read.sessionId,
    lifecycleRevision: read.lifecycleRevision,
  };
  await replaceSessionEntry(scope, { ...initial, lifecycleRevision: "reset", topicName: "Hiking" });
  const reset = loadSessionEntry(scope);
  expect(reset).toMatchObject({ ...initial, lifecycleRevision: "reset", topicName: "Hiking" });
  const onRow = vi.fn();
  const onMetadata = vi.fn();
  onTestFinished(sessionChanges.subscribe(onRow));
  onTestFinished(onSessionLifecycleEvent(onMetadata));
  const onRecordError = vi.fn();
  await recordInboundSession({
    ...scope,
    ctx: {
      Provider: "telegram",
      Surface: "telegram",
      ChatType: "direct",
      From: "telegram:direct:42001",
      To: "telegram:42001",
      MessageThreadId: "77",
      SessionKey: sessionKey,
      ThreadLabel: "Invoice review",
    },
    createIfMissing: false,
    expectedOccurrence,
    onRecordError,
  });
  expect(onRecordError).not.toHaveBeenCalled();
  expect(loadSessionEntry(scope)).toEqual(reset);
  expect(onRow).not.toHaveBeenCalled();
  expect(onMetadata).not.toHaveBeenCalled();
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
