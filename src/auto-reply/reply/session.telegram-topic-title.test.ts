import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  appendTranscriptMessage,
  loadSessionEntry,
  recordInboundSessionMeta,
} from "../../config/sessions/session-accessor.js";
import { resolveGatewaySessionDisplayName } from "../../gateway/session-utils-display.js";
import { getSessionEntryAsync } from "../../plugin-sdk/session-store-runtime.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import {
  initSessionState,
  writeSessionStore as writeSessionStoreFast,
} from "./test/session.test-support.js";

vi.mock("../../plugin-sdk/browser-maintenance.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugin-sdk/browser-maintenance.js")>()),
  closeTrackedBrowserTabsForSessions: vi.fn(async () => 0),
}));
vi.mock("../../plugins/hook-runner-global.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/hook-runner-global.js")>()),
  getGlobalHookRunner: () => null,
}));
vi.mock("../../infra/channel-summary.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/channel-summary.js")>()),
  buildChannelSummary: vi.fn(async () => []),
}));
vi.mock("../../agents/prepared-model-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/prepared-model-catalog.js")>()),
  loadProviderScopedThinkingCatalog: vi.fn(async () => []),
  readPreparedModelCatalog: vi.fn(async () => []),
}));
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(async () => {
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
});

it.each([
  { peerId: "456", threadId: 78 },
  { peerId: "457", threadId: 77 },
])("keeps repeated private metadata on $peerId/$threadId within one account", async (other) => {
  const scope = {
    storePath: path.join(tempDirs.make("openclaw-topic-switch-"), "sessions.json"),
    sessionKey: "agent:main:main",
  };
  const first = { peerId: "456", threadId: 77 };
  const record = ({ peerId, threadId }: typeof first, title?: string) =>
    recordInboundSessionMeta({
      ...scope,
      ctx: {
        Provider: "telegram",
        Surface: "telegram",
        ChatType: "direct",
        AccountId: "work",
        From: `telegram:direct:${peerId}`,
        To: `telegram:${peerId}`,
        MessageThreadId: threadId,
        ThreadLabel: title,
        ThreadLabelSource: title ? "explicit" : undefined,
      },
    });
  const read = (owner: typeof first) =>
    getSessionEntryAsync({
      ...scope,
      readConsistency: "latest",
      threadTitleFor: { channel: "telegram", accountId: "work", ...owner },
    });
  await record(first, "Budget");
  await record(other, "Releases");
  for (const [owner, name] of [
    [other, "Releases"],
    [first, "Budget"],
    [other, "Releases"],
  ] as const) {
    await record(owner);
    const current = loadSessionEntry(scope);
    expect(resolveGatewaySessionDisplayName(scope.sessionKey, current ?? undefined)).toBe(name);
    expect(current?.delivery).toMatchObject({
      kind: "external",
      route: {
        accountId: "work",
        target: { to: `telegram:${owner.peerId}` },
        thread: { id: owner.threadId },
      },
    });
    expect((await read(first))?.topicName).toBe("Budget");
    expect((await read(other))?.topicName).toBe("Releases");
  }
});

it.each([
  { owner: "alerts", body: "/new" },
  { owner: "alerts", body: "Continue" },
  { owner: undefined, body: "/new" },
  { owner: "work", body: "/new" },
])("keeps a legacy title with its original account ($owner, $body)", async ({ owner, body }) => {
  const stateDir = tempDirs.make("openclaw-private-topic-reset-");
  const storePath = path.join(stateDir, "sessions.json");
  const sessionKey = "agent:main:main:thread:42001:77";
  await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
    await writeSessionStoreFast(storePath, {
      [sessionKey]: {
        sessionId: "shared-topic",
        updatedAt: Date.now(),
        topicName: "Budget",
        displayName: "Budget",
        delivery: normalizeSessionDeliveryState({
          context: { channel: "telegram", accountId: owner, to: "telegram:42001", threadId: "77" },
        }),
      },
    });
    const state = await initSessionState({
      ctx: {
        Provider: "telegram",
        Surface: "telegram",
        ChatType: "direct",
        From: "telegram:direct:42001",
        To: "telegram:42001",
        OriginatingChannel: "telegram",
        OriginatingTo: "telegram:42001",
        AccountId: "work",
        MessageThreadId: "77",
        SessionKey: sessionKey,
        Body: body,
        RawBody: body,
      },
      cfg: { session: { store: storePath } },
    });
    expect(state.resetTriggered).toBe(body === "/new");
    expect(state.sessionEntry.lastAccountId).toBe("work");
    const expected = owner === "work" ? "Budget" : undefined;
    const saved = await getSessionEntryAsync({
      storePath,
      sessionKey,
      readConsistency: "latest",
      threadTitleFor: { channel: "telegram", accountId: "work", peerId: "42001", threadId: "77" },
    });
    expect(saved?.sessionId).toBe(state.sessionId);
    expect(saved).not.toHaveProperty("otherThreadTitles");
    const alerts = await getSessionEntryAsync({
      storePath,
      sessionKey,
      readConsistency: "latest",
      threadTitleFor: { channel: "telegram", accountId: "alerts", peerId: "42001", threadId: "77" },
    });
    expect(alerts?.topicName).toBe(owner === "alerts" ? "Budget" : undefined);
    for (const entry of [state.sessionEntry, saved]) {
      expect(entry?.topicName).toBe(expected);
      expect(entry?.displayName).toBe(expected);
    }
  });
});

it.each([undefined, "New Chat"])(
  "keeps private Telegram topic titles visible across first reply initialization (cached: %s)",
  async (cachedDisplayName) => {
    const stateDir = tempDirs.make("openclaw-private-topic-first-reply-");
    const storePath = path.join(stateDir, "sessions.json");
    const sessionKey = "agent:main:main:thread:42001:77";
    await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
      await writeSessionStoreFast(storePath, {
        [sessionKey]: {
          sessionId: "private-topic-first-reply",
          updatedAt: Date.now(),
          ...(cachedDisplayName ? { displayName: cachedDisplayName } : {}),
        },
      });
      const ctx = {
        Provider: "telegram",
        Surface: "telegram",
        ChatType: "direct",
        From: "telegram:direct:42001",
        To: "telegram:42001",
        AccountId: "default",
        MessageThreadId: "77",
        SessionKey: sessionKey,
      };
      const recordTitle = (ThreadLabel?: string) =>
        recordInboundSessionMeta({
          storePath,
          sessionKey,
          ctx: { ...ctx, ThreadLabel },
          createIfMissing: false,
        });
      await recordTitle("Test 5");

      const initialized = await initSessionState({
        ctx: { ...ctx, ThreadLabel: "Test 5", Body: "Hello", RawBody: "Hello" },
        cfg: { session: { store: storePath } },
      });
      expect(initialized.sessionEntry.displayName).toBe(cachedDisplayName ?? "Test 5");
      expect(resolveGatewaySessionDisplayName(sessionKey, initialized.sessionEntry)).toBe("Test 5");
      await appendTranscriptMessage(
        {
          agentId: "main",
          storePath,
          sessionKey,
          sessionId: initialized.sessionId,
        },
        { message: { role: "assistant", content: "Hello back" } },
      );
      const beforeRename = loadSessionEntry({ storePath, sessionKey });

      await recordTitle();
      const afterReplyMetadata = loadSessionEntry({ storePath, sessionKey });
      expect(afterReplyMetadata?.sessionId).toBe("private-topic-first-reply");
      expect(afterReplyMetadata?.updatedAt).toBe(beforeRename?.updatedAt);
      expect(resolveGatewaySessionDisplayName(sessionKey, afterReplyMetadata ?? undefined)).toBe(
        "Test 5",
      );

      await recordInboundSessionMeta({
        storePath,
        sessionKey,
        ctx: { ...ctx, ThreadLabel: "Renamed", ThreadLabelSource: "explicit" },
      });
      const renamed = loadSessionEntry({ storePath, sessionKey });
      expect(resolveGatewaySessionDisplayName(sessionKey, renamed ?? undefined)).toBe("Renamed");
      await recordInboundSessionMeta({
        storePath,
        sessionKey,
        ctx: { ...ctx, AccountId: "other", ConversationLabel: "Other sender" },
      });
      const switched = loadSessionEntry({ storePath, sessionKey });
      expect(switched?.sessionId).toBe(initialized.sessionId);
      expect(switched?.topicName).toBeUndefined();
      expect(switched?.displayName).toBe(cachedDisplayName);
      expect(resolveGatewaySessionDisplayName(sessionKey, switched ?? undefined)).toBe(
        cachedDisplayName ?? "Other sender",
      );
    });
  },
);
