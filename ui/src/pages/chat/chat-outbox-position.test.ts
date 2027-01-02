// @vitest-environment jsdom
import { expect, it } from "vitest";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { normalizeStoredQueueItem } from "../../lib/chat/outbox-store-codec.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import "./chat-outbox-readiness.ts";
import { admitHostQueueItems, idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import { resumeStoredChatOutboxes, retryQueuedChatMessage } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

useChatSendBrowserFixture();

const visible = "agent:main";
const background = "agent:main:background";

function historyAt(sessionKey: string, leaf: string) {
  const base = idleChatHistory(sessionKey);
  return {
    ...base,
    messages: [{ role: "assistant", content: "Previous", __openclaw: { id: leaf, seq: 1 } }],
    sessionId: "session",
    sessionInfo: {
      ...base.sessionInfo,
      sessionId: "session",
      lifecycleRevision: "one",
      activeLeafEntryId: leaf,
    },
  };
}

function savedFields(item: ChatQueueItem | null | undefined) {
  return {
    session: item?.sessionId,
    position: item?.expectedLeafEntryId,
    offline: item?.offlineTarget,
    mode: item?.queueMode,
    admitting: item?.admissionPending,
  };
}

type Saved = ReturnType<typeof savedFields>;
const fields = (saved: Partial<Saved>): Saved => ({
  session: "session",
  position: undefined,
  offline: undefined,
  mode: undefined,
  admitting: undefined,
  ...saved,
});

it.each<{
  by: string;
  sessionKey?: string;
  row?: Partial<ChatQueueItem>;
  retry?: boolean;
  admitting?: boolean;
  sameId: boolean;
  saved: Partial<Saved>;
}>([
  {
    by: "a Retry after Not sent",
    row: { sendState: "failed" },
    retry: true,
    sameId: false,
    saved: { position: "leaf" },
  },
  {
    by: "a Retry after an unclear attempt",
    row: { sendState: "held", sendAttempts: 1, sessionId: "session", expectedLeafEntryId: "old" },
    retry: true,
    sameId: true,
    saved: { position: "leaf" },
  },
  {
    by: "a send for a chat that isn't open",
    sessionKey: background,
    sameId: true,
    saved: { position: "leaf" },
  },
  {
    by: "a send for a chat that isn't open with a position already saved",
    sessionKey: background,
    row: { sessionId: "session", expectedLeafEntryId: "old" },
    sameId: true,
    saved: { position: "old" },
  },
  {
    by: "a Gateway still admitting the message",
    sessionKey: background,
    admitting: true,
    sameId: true,
    saved: { position: "leaf", admitting: true },
  },
])("saves session and position without the offline marker for $by", async (test) => {
  const sessionKey = test.sessionKey ?? visible;
  const host = makeChatHost({
    sessionKey: visible,
    currentSessionId: sessionKey === visible ? "session" : "unrelated",
    chatQueue: [
      { id: "row", text: "hello", createdAt: 1, sessionKey, sendRunId: "original", ...test.row },
    ],
    requestHandlers: {
      "chat.startup": historyAt(visible, "leaf"),
      "chat.history": historyAt(sessionKey, "leaf"),
      "chat.send": () => {
        host.connected = Boolean(test.admitting);
        throw test.admitting
          ? gatewayRequestError(
              "UNAVAILABLE",
              "Chat input is being admitted; retry the same request.",
              { retryable: true, retryAfterMs: 60_000 },
            )
          : new Error("gateway closed (1006): ");
      },
    },
  });
  admitHostQueueItems(host);
  if (sessionKey === visible) {
    await loadChatHistory(host, { startup: true, deferBranches: true });
  }
  await (test.retry
    ? retryQueuedChatMessage(host, "row", { source: "user" })
    : resumeStoredChatOutboxes(host));
  const saved = listStoredChatOutboxes(host)[0]?.queue[0];
  expect(saved?.sendAttempts).toBeGreaterThan(0);
  expect(savedFields(saved)).toEqual(fields(test.saved));
  expect(saved?.sendRunId === "original").toBe(test.sameId);
});

it("marks only a message written offline, with session, position and mode", async () => {
  const host = makeChatHost({
    sessionKey: visible,
    currentSessionId: "session",
    requestHandlers: { "chat.startup": historyAt(visible, "leaf") },
  });
  await loadChatHistory(host, { startup: true, deferBranches: true });
  host.connected = false;
  host.chatMessage = "hello";
  await handleSendChat(host);
  expect(savedFields(listStoredChatOutboxes(host)[0]?.queue[0])).toEqual(
    fields({ position: "leaf", offline: "captured", mode: "followup" }),
  );
});

it.each<{ kind: string; row: Record<string, unknown>; loaded: Partial<Saved> }>([
  {
    kind: "a message written offline",
    row: { sessionId: "session", offlineTarget: "captured", expectedLeafEntryId: "leaf" },
    loaded: { position: "leaf", offline: "captured", mode: "followup" },
  },
  {
    kind: "a message the Gateway is still admitting",
    row: {
      sessionId: "session",
      sendRunId: "run",
      sendAttempts: 1,
      admissionPending: true,
      expectedLeafEntryId: "leaf",
    },
    loaded: { position: "leaf", admitting: true },
  },
  {
    kind: "a goal",
    row: {
      sessionId: "session",
      intent: { kind: "session-goal-start", version: 1, issuedAtMs: 1 },
      expectedLeafEntryId: "leaf",
    },
    loaded: { position: "leaf" },
  },
  {
    kind: "a message without a session",
    row: { expectedLeafEntryId: "leaf" },
    loaded: { session: undefined },
  },
])("reads back what was saved for $kind", ({ row, loaded }) => {
  const item = normalizeStoredQueueItem({ id: "row", text: "hello", createdAt: 1, ...row });
  expect(savedFields(item)).toEqual(fields(loaded));
});
