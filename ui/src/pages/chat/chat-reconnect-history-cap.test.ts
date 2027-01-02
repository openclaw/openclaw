/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import { prepareChatHistoryResponsePage } from "../../../../src/gateway/chat-history-response-page.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { sessionMutationGatewayHello } from "../../test-helpers/gateway-methods.ts";
import {
  CHAT_HISTORY_COMPACT_TOOL_RESULT_MAX_CHARS,
  CHAT_HISTORY_REQUEST_MAX_BYTES,
  CHAT_HISTORY_TOOL_RESULT_MAX_CHARS,
  chatHistoryRequestParams,
} from "./chat-history-request-params.ts";

const RECONNECT_MAX_BYTES = 8 * 1024;
import { getChatHistoryLoadState } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeRequestMock } from "./chat-host.test-support.ts";
import { createTestChatPane } from "./chat-pane.test-support.ts";
import { untimedMessage } from "./chat-thread-fixtures.test-support.ts";

const row: GatewaySessionRow = {
  key: "agent:main:current",
  sessionId: "session-current",
  kind: "direct",
  updatedAt: 1,
  status: "done",
  activeRunIds: [],
  hasActiveRun: false,
};

afterEach(() => {
  vi.restoreAllMocks();
});

function createPaneHarness(
  onHistory: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>,
) {
  const historyCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const subscribeCalls: Array<Record<string, unknown>> = [];
  const request = makeRequestMock({
    "chat.startup": (params: Record<string, unknown>) => {
      historyCalls.push({ method: "chat.startup", params });
      return onHistory("chat.startup", params);
    },
    "chat.history": (params: Record<string, unknown>) => {
      historyCalls.push({ method: "chat.history", params });
      return onHistory("chat.history", params);
    },
    "agents.list": () => ({ defaultId: "main", agents: [{ id: "main" }] }),
    "sessions.list": () => ({ sessions: [row] }),
    "sessions.describe": () => ({ session: row }),
    "sessions.messages.subscribe": (params: Record<string, unknown>) => {
      subscribeCalls.push(params);
      return { subscribed: true, key: row.key, agentId: "main" };
    },
    "sessions.messages.unsubscribe": () => ({ subscribed: false, key: row.key }),
  });
  const client = createTestGatewayClient(request);
  const { pane, state } = createTestChatPane({ client });
  pane.presented = true;
  const snapshot = (phase: "connected" | "reconnecting" | "offline", nextClient = client) => ({
    ...pane.context.gateway.snapshot,
    client: nextClient,
    phase,
    hello: phase === "connected" ? sessionMutationGatewayHello() : null,
  });
  return { pane, state, client, snapshot, historyCalls, subscribeCalls };
}

it("caps cursorless reconnect history to 8 KiB while keeping initial load and post-commit refreshes at 256 KiB", async () => {
  const { pane, state, snapshot, historyCalls, subscribeCalls } = createPaneHarness(() => ({
    messages: [untimedMessage("assistant", "latest", { id: "m-1", seq: 1 })],
    sessionId: row.sessionId,
    sessionInfo: row,
  }));

  // Initial connect (not a reconnect): uses the standard 256 KiB budget.
  await loadChatHistory(state, { startup: true, deferBranches: true });
  expect(historyCalls).toHaveLength(1);
  expect(historyCalls[0]?.params).toMatchObject({
    maxBytes: CHAT_HISTORY_REQUEST_MAX_BYTES,
    toolResultMaxChars: CHAT_HISTORY_COMPACT_TOOL_RESULT_MAX_CHARS,
  });

  // Drop and reconnect without a deltaCursor: both initialHistory subscribe and chat.startup cap to 8 KiB.
  pane.applyGatewaySnapshot(snapshot("reconnecting"));
  await vi.waitFor(() => {
    expect(subscribeCalls.length).toBeGreaterThan(0);
  });
  expect(subscribeCalls.at(-1)?.initialHistory).toMatchObject({
    maxBytes: RECONNECT_MAX_BYTES,
    toolResultMaxChars: CHAT_HISTORY_COMPACT_TOOL_RESULT_MAX_CHARS,
  });

  pane.applyGatewaySnapshot(snapshot("connected"));
  await vi.waitFor(() => {
    expect(historyCalls).toHaveLength(2);
    expect(getChatHistoryLoadState(state).phase).toBe("committed");
  });
  expect(historyCalls[1]?.method).toBe("chat.startup");
  expect(historyCalls[1]?.params).toMatchObject({
    maxBytes: RECONNECT_MAX_BYTES,
    toolResultMaxChars: CHAT_HISTORY_COMPACT_TOOL_RESULT_MAX_CHARS,
  });

  // After reconnect commits, both chat.history and a later cursorless chat.startup restore 256 KiB.
  await loadChatHistory(state, { fresh: true, deferBranches: true });
  expect(historyCalls[2]?.method).toBe("chat.history");
  expect(historyCalls[2]?.params).toMatchObject({
    maxBytes: CHAT_HISTORY_REQUEST_MAX_BYTES,
    toolResultMaxChars: CHAT_HISTORY_TOOL_RESULT_MAX_CHARS,
  });
  await loadChatHistory(state, { startup: true, fresh: true, deferBranches: true });
  expect(historyCalls[3]?.method).toBe("chat.startup");
  expect(historyCalls[3]?.params).toMatchObject({
    maxBytes: CHAT_HISTORY_REQUEST_MAX_BYTES,
    toolResultMaxChars: CHAT_HISTORY_TOOL_RESULT_MAX_CHARS,
  });
});

it("reuses a capped initialHistory subscribe receipt on reconnect without duplicate chat.startup RPCs", async () => {
  const historyCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const subscribeCalls: Array<Record<string, unknown>> = [];
  const payload = {
    messages: [untimedMessage("assistant", "latest", { id: "m-1", seq: 1 })],
    sessionId: row.sessionId,
    sessionInfo: row,
  };
  const request = makeRequestMock({
    "agents.list": () => ({ defaultId: "main", agents: [{ id: "main" }] }),
    "sessions.list": () => ({ sessions: [row] }),
    "sessions.describe": () => ({ session: row }),
    "chat.startup": (params: Record<string, unknown>) => {
      historyCalls.push({ method: "chat.startup", params });
      return payload;
    },
    "sessions.messages.subscribe": (params: Record<string, unknown>) => {
      subscribeCalls.push(params);
      return {
        subscribed: true,
        key: row.key,
        agentId: "main",
        initialHistory: { ok: true, payload },
      };
    },
    "sessions.messages.unsubscribe": () => ({ subscribed: false, key: row.key }),
  });
  const client = createTestGatewayClient(request);
  const { pane, state } = createTestChatPane({ client });
  pane.presented = true;
  const snap = (phase: "connected" | "reconnecting") => ({
    ...pane.context.gateway.snapshot,
    client,
    phase,
    hello: phase === "connected" ? sessionMutationGatewayHello() : null,
  });

  pane.applyGatewaySnapshot(snap("reconnecting"));
  pane.applyGatewaySnapshot(snap("connected"));
  await vi.waitFor(() => {
    expect(getChatHistoryLoadState(state).phase).toBe("committed");
  });
  expect(subscribeCalls.at(-1)?.initialHistory).toMatchObject({
    maxBytes: RECONNECT_MAX_BYTES,
    toolResultMaxChars: CHAT_HISTORY_COMPACT_TOOL_RESULT_MAX_CHARS,
  });
  expect(historyCalls).toHaveLength(0);
});

it("does not leak a pending reconnect cap onto a different session switched while offline", async () => {
  const { pane, state, snapshot, historyCalls } = createPaneHarness(() => ({
    messages: [untimedMessage("assistant", "latest", { id: "m-1", seq: 1 })],
    sessionId: "session-other",
    sessionInfo: { ...row, key: "agent:main:other", sessionId: "session-other" },
  }));

  await loadChatHistory(state, { startup: true, deferBranches: true });
  expect(getChatHistoryLoadState(state).phase).toBe("committed");

  pane.applyGatewaySnapshot(snapshot("offline"));
  state.sessionKey = "agent:main:other";
  pane.sessionKey = "agent:main:other";
  pane.applyGatewaySnapshot(snapshot("connected"));
  await vi.waitFor(() => {
    expect(historyCalls).toHaveLength(2);
    expect(getChatHistoryLoadState(state).phase).toBe("committed");
  });
  expect(historyCalls[1]?.params).toMatchObject({
    sessionKey: "agent:main:other",
    maxBytes: CHAT_HISTORY_REQUEST_MAX_BYTES,
  });
});

it("keeps 256 KiB for delta cursor reads on reconnect but caps cursor-reset fallback to 8 KiB", async () => {
  let resetOnce = true;
  const { pane, state, snapshot, historyCalls } = createPaneHarness((_method, params) => {
    if (params.cursor && resetOnce) {
      resetOnce = false;
      return { kind: "reset", reason: "expired" };
    }
    return {
      messages: [untimedMessage("assistant", "latest", { id: "m-1", seq: 1 })],
      deltaCursor: "cursor-1",
      sessionId: row.sessionId,
      sessionInfo: row,
    };
  });

  await loadChatHistory(state, { startup: true, deferBranches: true });
  expect(state.chatHistoryCursor?.cursor).toBe("cursor-1");

  pane.applyGatewaySnapshot(snapshot("offline"));
  pane.applyGatewaySnapshot(snapshot("connected"));
  await vi.waitFor(() => {
    expect(historyCalls).toHaveLength(3);
    expect(getChatHistoryLoadState(state).phase).toBe("committed");
  });

  // Delta attempt with cursor keeps 256 KiB; reset fallback without cursor uses 8 KiB.
  expect(historyCalls[1]?.params).toMatchObject({
    cursor: "cursor-1",
    maxBytes: CHAT_HISTORY_REQUEST_MAX_BYTES,
  });
  expect(historyCalls[2]?.params).not.toHaveProperty("cursor");
  expect(historyCalls[2]?.params).toMatchObject({
    maxBytes: RECONNECT_MAX_BYTES,
    toolResultMaxChars: CHAT_HISTORY_COMPACT_TOOL_RESULT_MAX_CHARS,
  });
});

it("keeps the 8 KiB cap across a retry after a failed reconnect opening", async () => {
  let failReconnect = true;
  const { pane, state, snapshot, historyCalls } = createPaneHarness(() => {
    if (failReconnect) {
      failReconnect = false;
      return Promise.reject(new Error("gateway unavailable"));
    }
    return {
      messages: [untimedMessage("assistant", "latest", { id: "m-1", seq: 1 })],
      sessionId: row.sessionId,
      sessionInfo: row,
    };
  });

  pane.applyGatewaySnapshot(snapshot("reconnecting"));
  pane.applyGatewaySnapshot(snapshot("connected"));
  await vi.waitFor(() => {
    expect(historyCalls.length).toBeGreaterThanOrEqual(1);
    expect(getChatHistoryLoadState(state).phase).toBe("failed");
  });
  expect(historyCalls[0]?.params).toMatchObject({ maxBytes: RECONNECT_MAX_BYTES });

  await loadChatHistory(state, { startup: true, deferBranches: true });
  expect(getChatHistoryLoadState(state).phase).toBe("committed");
  expect(historyCalls).toHaveLength(2);
  expect(historyCalls[1]?.params).toMatchObject({
    maxBytes: RECONNECT_MAX_BYTES,
  });
});

it("limits a 100 KB gateway history burst to <= 8 KiB with olderCursor pagination", () => {
  const messages = Array.from({ length: 40 }, (_, index) =>
    untimedMessage("assistant", `msg-${index + 1} ${"x".repeat(2_400)}`, {
      id: `m-${index + 1}`,
      seq: index + 1,
    }),
  );
  const pageInput = {
    messages,
    pagination: { offset: 0, totalMessages: messages.length, rawPageMessages: messages.length },
    anchor: {
      sessionId: "session-current",
      source: "session" as const,
      hasOlder: false,
      hasNewer: false,
    },
  };
  const stockParams = chatHistoryRequestParams("chat.startup", row.key, undefined);
  const reconnectParams = chatHistoryRequestParams(
    "chat.startup",
    row.key,
    undefined,
    undefined,
    [],
    undefined,
    false,
    undefined,
    true,
  );
  const stockPage = prepareChatHistoryResponsePage(pageInput, {
    entry: undefined,
    messageId: undefined,
    maxHistoryBytes: stockParams.maxBytes,
    responseHistoryBytes: stockParams.maxBytes,
  });
  const reconnectPage = prepareChatHistoryResponsePage(pageInput, {
    entry: undefined,
    messageId: undefined,
    maxHistoryBytes: reconnectParams.maxBytes,
    responseHistoryBytes: reconnectParams.maxBytes,
  });

  expect(stockPage.messagesBytes).toBeGreaterThan(90 * 1024);
  expect(stockPage.hasMore).toBe(false);
  expect(reconnectPage.messagesBytes).toBeLessThanOrEqual(RECONNECT_MAX_BYTES);
  expect(reconnectPage.messages.length).toBeGreaterThan(0);
  expect(reconnectPage.messages.length).toBeLessThan(messages.length);
  expect(reconnectPage.hasMore).toBe(true);
  expect(reconnectPage.olderCursor).toBeTruthy();
});
