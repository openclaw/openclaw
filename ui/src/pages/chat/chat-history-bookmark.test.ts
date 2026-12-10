/* @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { t } from "../../i18n/index.ts";
import { resetChatHistoryProjection } from "./chat-history-state.ts";
import { restoreChatHistoryBookmark, loadChatHistory } from "./chat-history.ts";
import { nativeHistoryMessage } from "./chat-pane-history.test-support.ts";
import { olderPages, residentPane } from "./chat-pane-resident.test-support.ts";
import { buildMessageItems } from "./chat-thread-items.ts";
import { getChatSessionProjection, reduceChatSessionProjection } from "./history-merge.ts";
import { reconcileChatRunLifecycle } from "./run-lifecycle.ts";
import { readChatSessionSnapshot } from "./session-message-cache.ts";

afterEach(() => document.body.replaceChildren());

function bookmark(seq = 80) {
  const message = nativeHistoryMessage(seq, `body-${seq}`);
  Object.assign(message["__openclaw"], { id: `source-${seq}` });
  return {
    sessionId: "resident-session",
    source: `id:source-${seq}`,
    messageId: `source-${seq}`,
    messageKey: buildMessageItems([message])[0]!.key,
    rowKey: null,
    offset: -25,
  };
}

it("reopens an evicted bookmark without stitching the missing interval into the tail", async () => {
  const { state, requests } = residentPane();
  await loadChatHistory(state);
  const saved = bookmark();
  expect(state.chatMessages).toHaveLength(80);
  expect(await restoreChatHistoryBookmark(state, saved, () => true)).toBe(true);
  const items = buildMessageItems(state.chatMessages);
  const target = items.findIndex((item) => item.key === saved.messageKey);
  // A short bubble needs following context to restore its saved inner offset.
  expect(items[target + 1]?.key).toBe(bookmark(81).messageKey);
  expect(items.map((item) => item.key)).toEqual(
    Array.from({ length: 80 }, (_, index) => bookmark(index + 41).messageKey),
  );
  expect(requests.at(-1)).toMatchObject({
    messageId: "source-80",
    limit: 80,
    cursor: undefined,
    offset: undefined,
  });
  expect(state.chatHistoryPagination).toMatchObject({
    olderCursor: "before-41",
    newerCursor: "after-120",
    hasNewer: true,
  });
});

it.each([false, true])(
  "preserves only an explicitly pinned terminal through bookmark admission (%s)",
  async (owned) => {
    const { state } = residentPane();
    await loadChatHistory(state);
    const runId = "completed-terminal";
    state.chatRunId = owned ? runId : null;
    const terminal = {
      ...nativeHistoryMessage(640, "Completed terminal answer"),
      __openclaw: { id: "source-640", seq: 640, runId },
    };
    reduceChatSessionProjection(state, { type: "messagePersisted", message: terminal });
    reconcileChatRunLifecycle(state, {
      outcome: "done",
      runId,
      clearLocalRun: true,
      armLocalTerminalReconcile: owned,
      publishRunStatus: false,
    });
    reduceChatSessionProjection(state, {
      type: "runTerminal",
      runId,
      status: "completed",
      message: terminal,
    });
    const retained = getChatSessionProjection(state).runs[runId]?.message;
    expect(retained).toBe(terminal);
    expect(state.lastLocalTerminalReconcile?.runId ?? null).toBe(owned ? runId : null);

    expect(await restoreChatHistoryBookmark(state, bookmark(), () => true)).toBe(true);
    const projection = getChatSessionProjection(state);
    expect(projection.runs[runId]?.message).toBe(owned ? terminal : undefined);
    expect(projection.entries.some((entry) => entry.message === terminal)).toBe(owned);
    expect(state.chatHistoryPagination.segments?.flatMap((segment) => segment.sources)).toEqual(
      Array.from({ length: 80 }, (_, index) => `id:source-${index + 41}`),
    );
    expect(state.chatMessages.length).toBeLessThanOrEqual(400);
  },
);

it("releases a retired terminal pin on a real hidden-pane session publication", async () => {
  const { pane, state } = residentPane();
  await loadChatHistory(state);
  const runId = "completed-terminal";
  state.chatRunId = runId;
  reconcileChatRunLifecycle(state, {
    outcome: "done",
    runId,
    clearLocalRun: true,
    armLocalTerminalReconcile: true,
    publishRunStatus: false,
  });
  reduceChatSessionProjection(state, {
    type: "runTerminal",
    runId,
    status: "completed",
    message: {
      ...nativeHistoryMessage(640, "Completed terminal answer"),
      __openclaw: { id: "source-640", seq: 640, runId },
    },
  });
  await olderPages(pane, 5);
  expect(state.lastLocalTerminalReconcile?.runId).toBe(runId);
  const terminal = getChatSessionProjection(state).runs[runId]?.message;
  expect(terminal).toBeDefined();
  expect(state.chatHistoryPagination.segments?.flatMap((segment) => segment.sources)).not.toContain(
    "id:source-640",
  );
  pane.presented = false;
  const row = {
    key: state.sessionKey,
    kind: "direct" as const,
    sessionId: state.currentSessionId!,
    updatedAt: 2,
    hasActiveRun: true,
    activeRunIds: ["next-run"],
    status: "running" as const,
  };
  state.sessions.reconcile(row);
  pane.applySessionsState(state.sessions.state);
  expect(state.lastLocalTerminalReconcile).toBeNull();
  expect(getChatSessionProjection(state).runs[runId]?.message).toBeUndefined();
  expect(getChatSessionProjection(state).entries.some((entry) => entry.message === terminal)).toBe(
    false,
  );
});

it.each(["pane", "physical source", "connection"])(
  "does not admit a held bookmark after its %s changes",
  async (change) => {
    const { state } = residentPane();
    await loadChatHistory(state);
    const held = createDeferred();
    const client = state.client!;
    const request = client.request.bind(client);
    client.request = async (...args) => {
      await held.promise;
      return request(...args);
    };
    let ownsPane = true;
    const restoring = restoreChatHistoryBookmark(state, bookmark(), () => ownsPane);
    if (change === "pane") {
      ownsPane = false;
    } else if (change === "physical source") {
      state.currentSessionId = "replacement-session";
    } else {
      state.connectionEpoch++;
    }
    const retained = state.chatMessages;
    held.resolve();
    expect(await restoring).toBe(false);
    expect(state.chatMessages).toBe(retained);
    expect(state.lastError).toBeNull();
  },
);

it.each(["historical", undefined] as const)(
  "rejects non-current bookmark history after a same-session reset (origin=%s)",
  async (historyOrigin) => {
    const { state, replaceTail } = residentPane(undefined, 120);
    await loadChatHistory(state, { deferBranches: true });
    const saved = bookmark();
    const archived = state.chatMessages.find(
      (message) => buildMessageItems([message])[0]?.key === saved.messageKey,
    );
    expect(archived).toBeDefined();
    resetChatHistoryProjection(state);
    replaceTail(641, 720, true);
    await loadChatHistory(state, { deferBranches: true });
    expect(state.currentSessionId).toBe(saved.sessionId);
    expect(state.chatMessages).toHaveLength(80);
    const messages = state.chatMessages;
    const projection = getChatSessionProjection(state);
    const pagination = state.chatHistoryPagination;
    const target = { sessionKey: state.sessionKey };
    const snapshot = readChatSessionSnapshot(state.chatMessagesBySession, state, target);
    const request = vi.spyOn(state.client!, "request").mockResolvedValueOnce({
      messages: [archived],
      sessionId: saved.sessionId,
      ...(historyOrigin ? { historyOrigin } : {}),
      hasMore: false,
    });

    expect(await restoreChatHistoryBookmark(state, saved, () => true)).toBe(false);
    expect(state.lastError).toBe(t("chat.messages.originalUnavailable"));
    expect(state.chatMessages).toBe(messages);
    expect(getChatSessionProjection(state)).toBe(projection);
    expect(state.chatHistoryPagination).toBe(pagination);
    expect(readChatSessionSnapshot(state.chatMessagesBySession, state, target)).toBe(snapshot);
    expect(request).toHaveBeenCalledExactlyOnceWith(
      "chat.history",
      expect.objectContaining({
        messageId: saved.messageId,
        sessionId: saved.sessionId,
        limit: 80,
        maxBytes: 256 * 1024,
      }),
      { signal: expect.any(AbortSignal) },
    );
    expect(request.mock.calls[0]?.[1]).not.toHaveProperty("cursor");
    expect(request.mock.calls[0]?.[1]).not.toHaveProperty("offset");
  },
);
