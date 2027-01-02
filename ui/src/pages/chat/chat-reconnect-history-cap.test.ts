/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import { CHAT_MESSAGE_MAX_CHARS } from "../../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import { prepareChatHistoryResponsePage } from "../../../../src/gateway/chat-history-response-page.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ChatDisplayFacts, ChatRowDisplayFacts } from "../../lib/chat/row-display-facts.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { sessionMutationGatewayHello } from "../../test-helpers/gateway-methods.ts";
import {
  CHAT_HISTORY_COMPACT_TOOL_RESULT_MAX_CHARS,
  CHAT_HISTORY_REQUEST_MAX_BYTES,
  CHAT_HISTORY_TOOL_RESULT_MAX_CHARS,
  chatHistoryRequestParams,
} from "./chat-history-request-params.ts";
import { getChatHistoryLoadState } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeRequestMock } from "./chat-host.test-support.ts";
import {
  type AssistantMessageExpansionState,
  resolveCappedMessageId,
} from "./chat-message-recovery.ts";
import { createTestChatPane } from "./chat-pane.test-support.ts";
import { untimedMessage } from "./chat-thread-fixtures.test-support.ts";
import { prepareGroupMessage } from "./components/chat-message-group-frame.ts";
import { resolveMessageMarkdownRender } from "./components/chat-message-text-preparation.ts";
import { projectTranscriptRecovery } from "./components/chat-transcript-recovery.ts";

const RECONNECT_MAX_BYTES = 8 * 1024;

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

  await loadChatHistory(state, { startup: true, deferBranches: true });
  expect(historyCalls).toHaveLength(1);
  expect(historyCalls[0]?.params).toMatchObject({
    maxBytes: CHAT_HISTORY_REQUEST_MAX_BYTES,
    toolResultMaxChars: CHAT_HISTORY_COMPACT_TOOL_RESULT_MAX_CHARS,
  });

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

it("does not apply the reconnect cap to a newly mounted pane for another session during reconnecting", async () => {
  const { pane, state, snapshot, historyCalls } = createPaneHarness(() => ({
    messages: [untimedMessage("assistant", "latest", { id: "m-1", seq: 1 })],
    sessionId: "session-other",
    sessionInfo: { ...row, key: "agent:main:other", sessionId: "session-other" },
  }));

  state.connected = false;
  state.client = null;
  pane.connectedClient = null;
  state.sessionKey = "agent:main:other";
  pane.sessionKey = "agent:main:other";
  pane.applyGatewaySnapshot(snapshot("reconnecting"));
  pane.applyGatewaySnapshot(snapshot("connected"));
  await vi.waitFor(() => {
    expect(historyCalls).toHaveLength(1);
    expect(getChatHistoryLoadState(state).phase).toBe("committed");
  });
  expect(historyCalls[0]?.params).toMatchObject({
    sessionKey: "agent:main:other",
    maxBytes: CHAT_HISTORY_REQUEST_MAX_BYTES,
  });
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
  pane.setPaneSessionKey("agent:main:other");
  pane.applyGatewaySnapshot(snapshot("reconnecting"));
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

it("auto-restores an oversized saved user prompt returned under the 8 KiB reconnect cap", async () => {
  const promptText = `saved prompt ${"u".repeat(10_044)}`;
  const fullUserMessage = untimedMessage("user", promptText, { id: "user-large", seq: 1 });
  const cappedPage = prepareChatHistoryResponsePage(
    {
      messages: [fullUserMessage],
      pagination: { offset: 0, totalMessages: 1, rawPageMessages: 1 },
      anchor: {
        sessionId: "session-current",
        source: "session" as const,
        hasOlder: false,
        hasNewer: false,
      },
    },
    {
      entry: undefined,
      messageId: undefined,
      maxHistoryBytes: RECONNECT_MAX_BYTES,
      responseHistoryBytes: RECONNECT_MAX_BYTES,
    },
  );
  const placeholder = cappedPage.messages[0];
  expect(resolveCappedMessageId(placeholder, "user")).toBe("user-large");

  const expansions = new Map<string, AssistantMessageExpansionState>();
  const storedFacts = new Map<string, ChatRowDisplayFacts>();
  const displayFacts: ChatDisplayFacts = {
    forRow: (id) =>
      id
        ? {
            read: () => ({ scope: "test", facts: storedFacts.get(id) }),
            write: (update) => {
              storedFacts.set(id, { ...storedFacts.get(id), ...update });
            },
          }
        : undefined,
  };
  const loadFullAssistantMessage = vi.fn(async () => ({
    ok: true as const,
    message: fullUserMessage,
  }));
  const recovery = projectTranscriptRecovery(expansions, {
    sessionKey: row.key,
    messages: [placeholder],
    toolMessages: [],
    pendingInputs: [],
    loadFullAssistantMessage,
    displayFacts,
  });

  const userItem = { message: placeholder, key: "user-large", hasVisibleContent: true };
  prepareGroupMessage(
    {
      kind: "group",
      key: "group-user",
      role: "user",
      messages: [userItem],
      timestamp: 1,
      isStreaming: false,
      visibleContent: "text",
    },
    userItem,
    {
      sessionKey: row.key,
      showReasoning: false,
      loadFullAssistantMessage,
      displayFacts,
      getAssistantMessageExpansion: recovery.get,
      onToggleAssistantMessageExpanded: recovery.expand,
    },
  );

  await vi.waitFor(() => {
    expect(recovery.get("user-large")?.status).toBe("loaded");
  });
  expect(loadFullAssistantMessage).toHaveBeenCalledWith({
    sessionKey: row.key,
    messageId: "user-large",
    maxChars: CHAT_MESSAGE_MAX_CHARS,
  });
  const loaded = recovery.get("user-large");
  expect(loaded?.status === "loaded" ? loaded.markdown : "").toBe(promptText);
  const rendered = resolveMessageMarkdownRender(
    "[chat.history omitted: message too large]",
    {
      role: "user",
      assistantMessageDisclosure:
        loaded?.status === "loaded"
          ? { expanded: true, markdown: loaded.markdown, message: loaded.message }
          : undefined,
    },
    {},
  );
  expect(rendered.recovered).toBe(true);
  expect(rendered.source).toBe(promptText);
  expect(displayFacts.forRow("user-large")?.read()?.facts?.recoveredMessage?.message).toBeTruthy();
});

it("preserves accumulated live reply text larger than 8 KiB on cursorless reconnect", async () => {
  const bufferedReply = `live reply ${"r".repeat(13_200)}`;
  const activeRow: GatewaySessionRow = {
    ...row,
    status: "running",
    hasActiveRun: true,
    activeRunIds: ["run-live"],
  };
  const { pane, state, snapshot, historyCalls } = createPaneHarness((method, params) => {
    if (method === "chat.startup" && params.maxBytes === RECONNECT_MAX_BYTES) {
      return {
        messages: [untimedMessage("user", "question", { id: "m-1", seq: 1 })],
        sessionId: activeRow.sessionId,
        sessionInfo: activeRow,
        inFlightRun: { runId: "run-live", text: "", events: [] },
      };
    }
    if (method === "chat.history" && params.limit === 1) {
      return {
        messages: [untimedMessage("user", "question", { id: "m-1", seq: 1 })],
        sessionId: activeRow.sessionId,
        sessionInfo: activeRow,
        inFlightRun: { runId: "run-live", text: bufferedReply, events: [] },
      };
    }
    return {
      messages: [untimedMessage("user", "question", { id: "m-1", seq: 1 })],
      sessionId: row.sessionId,
      sessionInfo: row,
    };
  });

  pane.applyGatewaySnapshot(snapshot("reconnecting"));
  pane.applyGatewaySnapshot(snapshot("connected"));
  await vi.waitFor(() => {
    expect(getChatHistoryLoadState(state).phase).toBe("committed");
  });

  expect(historyCalls).toHaveLength(2);
  expect(historyCalls[0]?.method).toBe("chat.startup");
  expect(historyCalls[0]?.params).toMatchObject({ maxBytes: RECONNECT_MAX_BYTES });
  expect(historyCalls[1]?.method).toBe("chat.history");
  expect(historyCalls[1]?.params).toMatchObject({
    limit: 1,
    maxBytes: CHAT_HISTORY_REQUEST_MAX_BYTES,
  });
  expect(state.chatRunId).toBe("run-live");
  expect(state.chatStream).toBe(bufferedReply);
});

it("commits stale-cursor reset recovery without a pre-commit bulk gap read", async () => {
  const initialMessages = Array.from({ length: 10 }, (_, index) =>
    untimedMessage("assistant", `initial-${index + 1}`, {
      id: `m-${index + 1}`,
      seq: index + 1,
    }),
  );
  const newestMessages = [
    untimedMessage("assistant", "new-44", { id: "m-44", seq: 44 }),
    untimedMessage("assistant", "new-45", { id: "m-45", seq: 45 }),
  ];
  let resetOnce = true;
  const { pane, state, snapshot, historyCalls } = createPaneHarness((method, params) => {
    if (params.cursor === "cursor-stale" && resetOnce) {
      resetOnce = false;
      return { kind: "reset", reason: "expired" };
    }
    if (method === "chat.startup" && params.maxBytes === RECONNECT_MAX_BYTES) {
      return {
        messages: newestMessages,
        hasMore: true,
        olderCursor: "older-cursor-1",
        nextOffset: 2,
        totalMessages: 45,
        deltaCursor: "cursor-fresh",
        sessionId: row.sessionId,
        sessionInfo: row,
      };
    }
    return {
      messages: initialMessages,
      hasMore: false,
      totalMessages: 10,
      deltaCursor: "cursor-stale",
      sessionId: row.sessionId,
      sessionInfo: row,
    };
  });

  await loadChatHistory(state, { startup: true, deferBranches: true });
  expect(state.chatHistoryCursor?.cursor).toBe("cursor-stale");

  pane.applyGatewaySnapshot(snapshot("offline"));
  pane.applyGatewaySnapshot(snapshot("connected"));
  await vi.waitFor(() => {
    expect(historyCalls).toHaveLength(3);
    expect(getChatHistoryLoadState(state).phase).toBe("committed");
  });

  expect(historyCalls.some((call) => call.params.cursor === "older-cursor-1")).toBe(false);
  expect(state.chatHistoryPagination).toMatchObject({
    hasMore: true,
    olderCursor: "older-cursor-1",
  });
});
