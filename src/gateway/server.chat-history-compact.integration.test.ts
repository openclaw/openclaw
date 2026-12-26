import assert from "node:assert/strict";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, test } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import { loadChatHistory } from "../../ui/src/pages/chat/chat-history.ts";
import { makeChatHost } from "../../ui/src/pages/chat/chat-host.test-support.ts";
import {
  applyChatCacheSnapshot,
  cacheChatSessionSnapshot,
} from "../../ui/src/pages/chat/session-message-cache.ts";
import { appendTranscriptMessage } from "../config/sessions/session-accessor.js";
import { startGatewayServerHarness, type GatewayServerHarness } from "./server.e2e-ws-harness.js";
import { loadGatewaySessionEntryReadOnlyAsync } from "./session-utils-store.js";
import { installGatewayTestHooks, rpcReq } from "./test-helpers.js";

let harness: GatewayServerHarness;
installGatewayTestHooks({
  scope: "suite",
  setup: async () => {
    harness = await startGatewayServerHarness();
  },
  cleanup: async () => harness?.close(),
});

test("reconnects over the Gateway with legacy and compact cursor envelopes", async () => {
  const legacy = await harness.openClient();
  const compact = await harness.openClient({
    caps: [GATEWAY_CLIENT_CAPS.CHAT_HISTORY_COMPACT_DELTA],
  });
  const key = "agent:main:compact-loopback";
  const created = await rpcReq(legacy.ws, "sessions.create", { key, agentId: "main" });
  expect(created.ok).toBe(true);
  const stored = await loadGatewaySessionEntryReadOnlyAsync(key, { agentId: "main" });
  assert(stored.entry?.sessionId);
  const scope = {
    agentId: "main",
    sessionKey: key,
    sessionId: stored.entry.sessionId,
    storePath: stored.storePath,
  };
  await appendTranscriptMessage(scope, {
    eventId: "initial",
    message: { role: "user", content: "Initial" },
  });
  const page = await rpcReq(legacy.ws, "chat.history", { sessionKey: key });
  expect(page.ok).toBe(true);
  const initial = asOptionalRecord(page.payload);
  assert(initial && typeof initial.deltaCursor === "string" && Array.isArray(initial.messages));
  await appendTranscriptMessage(scope, {
    eventId: "next-user",
    message: { role: "user", content: "Next" },
  });
  await appendTranscriptMessage(scope, {
    eventId: "next-assistant",
    message: { role: "assistant", content: "Reply", __openclaw: { runId: "loopback-run" } },
  });
  const subscribe = async (ws: typeof legacy.ws) => {
    const result = await rpcReq(ws, "sessions.messages.subscribe", {
      key,
      subscriptionId: "foreground",
      initialHistory: { cursor: initial.deltaCursor, limit: 80, maxBytes: 256 * 1024 },
    });
    expect(result.ok).toBe(true);
    const subscription = asOptionalRecord(result.payload);
    const history = asOptionalRecord(subscription?.initialHistory);
    expect(history?.ok).toBe(true);
    const delta = asOptionalRecord(history?.payload);
    assert(delta && Array.isArray(delta.messages));
    expect(delta.kind).toBe("delta");
    return delta;
  };
  const legacyDelta = await subscribe(legacy.ws);
  const compactDelta = await subscribe(compact.ws);
  assert(Array.isArray(legacyDelta.messages) && Array.isArray(compactDelta.messages));
  expect(legacyDelta.messages).toHaveLength(2);
  expect(compactDelta.messages).toHaveLength(2);
  expect(asOptionalRecord(legacyDelta.messages[0])?.session).toBeDefined();
  expect(asOptionalRecord(compactDelta.messages[0])?.session).toBeUndefined();
  expect(compactDelta.deltaCursor).toBe(legacyDelta.deltaCursor);
  const apply = async (response: unknown) => {
    const state = makeChatHost({
      sessionKey: key,
      requestHandlers: { "chat.history": () => response },
    });
    const snapshot = {
      deltaCursor: initial.deltaCursor as string,
      messages: initial.messages as unknown[],
      pagination: { hasMore: false, completeSnapshot: true } as const,
      sessionId: scope.sessionId,
    };
    applyChatCacheSnapshot(state, snapshot);
    cacheChatSessionSnapshot(state.chatMessagesBySession!, state, { sessionKey: key }, snapshot);
    await loadChatHistory(state);
    return state;
  };
  const legacyUi = await apply(legacyDelta);
  const compactUi = await apply(compactDelta);
  expect(compactUi.chatMessages).toEqual(legacyUi.chatMessages);
  expect(compactUi.chatMessages).toHaveLength(3);
  expect(compactUi.currentSessionId).toBe(scope.sessionId);
});

test("pages the subscribed tail by UTF-8 bytes and retains full oversized rows", async () => {
  const { ws } = await harness.openClient({
    caps: [GATEWAY_CLIENT_CAPS.CHAT_HISTORY_COMPACT_DELTA],
  });
  const key = "agent:main:subscription-budget";
  expect((await rpcReq(ws, "sessions.create", { key, agentId: "main" })).ok).toBe(true);
  const stored = await loadGatewaySessionEntryReadOnlyAsync(key, { agentId: "main" });
  assert(stored.entry?.sessionId);
  const scope = {
    sessionKey: key,
    agentId: "main",
    sessionId: stored.entry.sessionId,
    storePath: stored.storePath,
  };
  const append = (eventId: string, content: string) =>
    appendTranscriptMessage(scope, { eventId, message: { role: "user", content } });
  for (let index = 0; index < 6; index++) {
    await append("before-" + index, String(index) + "é".repeat(800));
  }
  const read = async (initialHistory: Record<string, unknown>) => {
    const result = await rpcReq(ws, "sessions.messages.subscribe", { key, initialHistory });
    const history = asOptionalRecord(result.payload?.initialHistory);
    const payload = asOptionalRecord(history?.payload);
    assert(result.ok && history?.ok && payload);
    if (initialHistory.maxBytes) {
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(12_000);
      expect(Buffer.byteLength(JSON.stringify(payload.messages ?? []))).toBeLessThanOrEqual(6_144);
    }
    return payload;
  };
  const legacy = await read({ limit: 8 });
  expect(legacy.messages).toHaveLength(6);
  const params = { limit: 8, maxBytes: 6_144, knownState: {} };
  const tail = await read(params);
  assert(
    Array.isArray(tail.messages) &&
      typeof tail.olderCursor === "string" &&
      typeof tail.deltaCursor === "string",
  );
  const older = await rpcReq(ws, "chat.history", { sessionKey: key, cursor: tail.olderCursor });
  assert(older.ok && Array.isArray(older.payload?.messages));
  expect([...older.payload.messages, ...tail.messages]).toEqual(legacy.messages);
  expect(await read({ ...params, cursor: "stale-cursor" })).toMatchObject({ kind: "reset" });
  const content = "界".repeat(2500);
  await append("oversized", content);
  expect(await read({ ...params, cursor: tail.deltaCursor })).toMatchObject({ kind: "reset" });
  const large = await read(params);
  assert(Array.isArray(large.messages));
  expect(large.messages.at(-1)).toMatchObject({
    __openclaw: { id: "oversized", reason: "oversized", truncated: true },
  });
  const full = await rpcReq(ws, "chat.message.get", {
    sessionKey: key,
    sessionId: scope.sessionId,
    messageId: "oversized",
  });
  expect(full.payload).toMatchObject({ ok: true, message: { content } });
});
