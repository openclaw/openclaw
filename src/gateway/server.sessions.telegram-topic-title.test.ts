import { expect, test, vi } from "vitest";
import { loadSessionEntry, recordInboundSessionMeta } from "../config/sessions/session-accessor.js";
import { onSessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import { setupPersistentSessionListTestHarness } from "./server.sessions.list-changed.fixture.test-support.js";
import { onceMessage, rpcReq, writeSessionStore } from "./test-helpers.js";
import { seedSessionTranscript, sessionStoreEntry } from "./test/server-sessions.test-helpers.js";

const { createSessionStoreDir, openClient } = setupPersistentSessionListTestHarness();

test("publishes committed private topic titles to a connected session-list subscriber", async () => {
  const { storePath } = await createSessionStoreDir();
  const sessionKey = "agent:main:telegram:direct:42001:thread:42001:77";
  const updatedAt = 123;
  await writeSessionStore({
    entries: {
      [sessionKey]: sessionStoreEntry("private-topic-after-reply", {
        updatedAt,
        chatType: "direct",
        displayName: "New Chat",
        topicName: "Before reply",
        modelProvider: "openai",
        model: "synthetic-test-model",
        totalTokens: 17,
      }),
    },
  });
  await seedSessionTranscript({
    storePath,
    sessionKey,
    sessionId: "private-topic-after-reply",
    messages: [{ role: "assistant", content: "Synthetic completed reply" }],
  });
  const ctx = {
    Provider: "telegram",
    Surface: "telegram",
    ChatType: "direct",
    From: "telegram:direct:42001",
    To: "telegram:42001",
    AccountId: "default",
    MessageThreadId: "77",
    ConversationRouteThreadOwnerId: "123456",
    ThreadLabelSource: "explicit" as const,
    ConversationLabel: "Synthetic Sender",
    ThreadLabel: "After reply",
    SessionKey: sessionKey,
  };
  const record = (overrides: Partial<typeof ctx> = {}, key = sessionKey) =>
    recordInboundSessionMeta({
      storePath,
      sessionKey: key,
      ctx: { ...ctx, ...overrides, SessionKey: key },
      createIfMissing: false,
    });
  await record({ ThreadLabel: "Unmatched rename" });
  expect(loadSessionEntry({ storePath, sessionKey })?.topicName).toBe("Before reply");
  await recordInboundSessionMeta({
    storePath,
    sessionKey,
    ctx: { ...ctx, ThreadLabel: "Before reply" },
  });
  const { ws } = await openClient();
  try {
    expect((await rpcReq(ws, "sessions.subscribe", {})).ok).toBe(true);
    const listed = await rpcReq<{ sessions: Array<{ key: string; displayName?: string }> }>(
      ws,
      "sessions.list",
      {},
    );
    expect(listed.ok).toBe(true);
    expect(listed.payload?.sessions.find((row) => row.key === sessionKey)?.displayName).toBe(
      "Before reply",
    );
    const notices = vi.fn();
    {
      using _ = { [Symbol.dispose]: onSessionLifecycleEvent(notices) };
      const missingKey = "agent:main:telegram:direct:42001:thread:42001:78";
      expect(await record({ MessageThreadId: "78" }, missingKey)).toBeNull();
      expect(loadSessionEntry({ storePath, sessionKey: missingKey })).toBeUndefined();
      expect(notices).not.toHaveBeenCalled();
    }
    const changed = onceMessage(
      ws,
      (event) =>
        event.type === "event" &&
        event.event === "sessions.changed" &&
        event.payload?.sessionKey === sessionKey &&
        event.payload?.reason === "metadata",
    );
    await record();
    expect((await changed).payload?.session).toMatchObject({
      key: sessionKey,
      sessionId: "private-topic-after-reply",
      displayName: "After reply",
      updatedAt,
    });
    expect(loadSessionEntry({ storePath, sessionKey })).toMatchObject({
      sessionId: "private-topic-after-reply",
      topicName: "After reply",
      updatedAt,
      totalTokens: 17,
    });
  } finally {
    ws.close();
  }
});
