// @vitest-environment jsdom
import { createEffect, createRoot, flush } from "@solidjs/signals";
import { afterEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../../test/helpers/promise.js";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { preserveDocumentStyle } from "../../test-helpers/preserve-document-style.ts";
import { switchChatHistoryBranch } from "./chat-history-actions.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { loadChatHistory } from "./chat-history.ts";
import {
  makeChatHost,
  makeRequestMock,
  expectRequestCounts,
  requestCalls,
  findChatSendPayload,
} from "./chat-host.test-support.ts";
import { admitHostQueueItems, idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import { createTestPageState } from "./chat-page-state.test-support.ts";
import { updateQueuedMessage } from "./chat-queue.ts";
import { resumeStoredChatOutboxes, retryQueuedChatMessage } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { handlePageGatewayEvent } from "./chat-state-events.ts";
import { queued as makeQueued } from "./chat-thread-fixtures.test-support.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

useChatSendBrowserFixture();

afterEach(() => vi.doUnmock("./chat-outbox-readiness.ts"));

it("waits for a branch switch before sending a message on the new leaf", async () => {
  preserveDocumentStyle();
  const initial = idleChatHistory();
  initial.sessionInfo.sessionId = "conversation";
  initial.sessionInfo.activeLeafEntryId = "previous";
  const refresh = createDeferred<ChatHistoryResult>();
  const history = vi.fn().mockResolvedValueOnce(initial).mockReturnValue(refresh.promise);
  const host = createTestPageState(
    makeChatHost({
      requestHandlers: { "chat.history": history, "chat.send": { status: "started" } },
    }),
  );
  await loadChatHistory(host, { deferBranches: true });
  handlePageGatewayEvent(host, {
    type: "event",
    event: "sessions.changed",
    payload: { sessionKey: host.sessionKey, reason: "branch-switch" },
  });
  host.chatMessage = "On the selected branch";
  const sending = handleSendChat(host);
  try {
    await vi.dynamicImportSettled();
    expect(history).toHaveBeenCalledTimes(2);
    expect(host.chatLoading).toBe(true);
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
  } finally {
    refresh.resolve({
      ...initial,
      sessionInfo: { ...initial.sessionInfo, activeLeafEntryId: "selected" },
    });
    await sending;
    host.sessions.dispose();
  }
  expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
  expect(findChatSendPayload(host)).toMatchObject({ expectedLeafEntryId: "selected" });
});

it.each(["success", "failure"] as const)(
  "does not send across an unresolved local branch switch (%s)",
  async (outcome) => {
    preserveDocumentStyle();
    const initial = idleChatHistory();
    initial.sessionInfo.sessionId = "conversation";
    initial.sessionInfo.activeLeafEntryId = "previous";
    const old = createDeferred<ChatHistoryResult>();
    const fresh = createDeferred<ChatHistoryResult>();
    const mutation = createDeferred<object>();
    const history = vi
      .fn()
      .mockResolvedValueOnce(initial)
      .mockReturnValueOnce(old.promise)
      .mockReturnValue(fresh.promise);
    const host = createTestPageState(
      makeChatHost({
        requestHandlers: {
          "chat.history": history,
          "chat.send": { status: "started", messageSeq: 1 },
        },
      }),
    );
    vi.spyOn(host.sessions, "listBranches").mockResolvedValue([]);
    vi.spyOn(host.sessions, "switchBranch").mockImplementation(() => mutation.promise);
    await loadChatHistory(host, { deferBranches: true });
    const background = loadChatHistory(host, { deferBranches: true });
    const switching = switchChatHistoryBranch(host, "selected");
    const sending = handleSendChat(host, "For the chosen version");
    try {
      await vi.dynamicImportSettled();
      expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
      old.resolve(initial);
      await background;
      await vi.dynamicImportSettled();
      expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
      if (outcome === "success") {
        mutation.resolve({});
        await vi.waitFor(() => expect(history).toHaveBeenCalledTimes(3));
        expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
      } else {
        mutation.reject(new Error("Switch declined"));
      }
    } finally {
      old.resolve(initial);
      mutation.resolve({});
      fresh.resolve({
        ...initial,
        sessionInfo: { ...initial.sessionInfo, activeLeafEntryId: "selected" },
      });
      await Promise.all([background, switching, sending]);
      host.sessions.dispose();
    }
    expect(requestCalls(host.request, "chat.send")).toHaveLength(outcome === "success" ? 1 : 0);
    if (outcome === "success") {
      expect(findChatSendPayload(host)).toMatchObject({ expectedLeafEntryId: "selected" });
    } else {
      expect(host.chatQueue).toMatchObject([{ sendAttempts: 0, text: "For the chosen version" }]);
    }
  },
);

it.each([1, 2, "two across reads"] as const)(
  "keeps the submitted leaf across idle session.message appends (%s)",
  async (count) => {
    preserveDocumentStyle();
    const initial = idleChatHistory();
    initial.sessionInfo.sessionId = "conversation";
    initial.sessionInfo.activeLeafEntryId = "previous";
    const first = { role: "assistant", content: "First", __openclaw: { id: "previous", seq: 1 } };
    const next = { role: "assistant", content: "Next", __openclaw: { id: "appended", seq: 2 } };
    const earlier = count === "two across reads" ? createDeferred<ChatHistoryResult>() : undefined;
    const refresh = createDeferred<ChatHistoryResult>();
    const started = createDeferred();
    const transport = createDeferred();
    const history = vi
      .fn()
      .mockResolvedValueOnce({ ...initial, messages: [first] })
      .mockReturnValue(refresh.promise);
    if (earlier) {
      history.mockReturnValueOnce(earlier.promise);
    }
    const host = createTestPageState(
      makeChatHost({
        requestHandlers: {
          "chat.history": history,
          "chat.send": { status: "started", messageSeq: 3 },
        },
      }),
    );
    await loadChatHistory(host, { deferBranches: true });
    const background = earlier && loadChatHistory(host, { deferBranches: true });
    vi.doMock("./chat-send-delivery.runtime.ts", async (importOriginal) => {
      started.resolve();
      await transport.promise;
      return importOriginal<typeof import("./chat-send-delivery.runtime.ts")>();
    });
    const sending = handleSendChat(host, "Continue");
    try {
      await awaitGateBeforeSettlement(started.promise, sending, "Transport not requested");
      handlePageGatewayEvent(host, {
        type: "event",
        event: "session.message",
        payload: {
          sessionKey: host.sessionKey,
          sessionId: "conversation",
          hasActiveRun: false,
          messageId: "appended",
          messageSeq: 2,
          message: next,
        },
      });
      if (earlier) {
        earlier.resolve({ ...initial, messages: [first] });
        await vi.waitFor(() => expect(history).toHaveBeenCalledTimes(3));
      }
      if (count !== 1) {
        handlePageGatewayEvent(host, {
          type: "event",
          event: "session.message",
          payload: {
            sessionKey: host.sessionKey,
            sessionId: "conversation",
            hasActiveRun: false,
            messageId: "latest",
            messageSeq: 3,
            message: { role: "assistant", content: "Latest", __openclaw: { id: "latest", seq: 3 } },
          },
        });
      }
      transport.resolve();
      await vi.waitFor(() => expect(requestCalls(host.request, "chat.send")).toHaveLength(1));
      await expect(sending).resolves.toBe(true);
      expect(host.chatLoading).toBe(true);
      expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
      expect(findChatSendPayload(host)).toMatchObject({ expectedLeafEntryId: "previous" });
    } finally {
      transport.resolve();
      earlier?.resolve(initial);
      refresh.resolve({
        messages: [first, next],
        sessionInfo: { ...initial.sessionInfo, activeLeafEntryId: "appended" },
      });
      await Promise.all([sending, background]);
      await vi.dynamicImportSettled();
      vi.doUnmock("./chat-send-delivery.runtime.ts");
      host.sessions.dispose();
    }
    expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
  },
);

function delayOutboxReadiness() {
  const started = createDeferred();
  const ready = createDeferred();
  vi.doMock("./chat-outbox-readiness.ts", async () => {
    started.resolve();
    await ready.promise;
    return vi.importActual<typeof import("./chat-outbox-readiness.ts")>(
      "./chat-outbox-readiness.ts",
    );
  });
  return { started, ready };
}

it.each(["reset", "edit", "route", "reconnect", "empty after reconnect"])(
  "holds the reviewed Retry across module loading (%s)",
  async (change) => {
    const sessionKey = "agent:main:retry";
    const history = (lifecycleRevision: string) => ({
      messages:
        change === "empty after reconnect" ? [] : [{ role: "assistant", content: "Previous turn" }],
      sessionInfo: {
        ...idleChatHistory(sessionKey).sessionInfo,
        sessionId: "same-id",
        lifecycleRevision,
      },
    });
    const host = makeChatHost({
      sessionKey,
      chatQueue: [
        makeQueued("failed", "Keep this", 1, "failed", { sessionKey, sendRunId: "original" }),
      ],
      requestHandlers: { "chat.startup": history("first"), "chat.history": history("next") },
    });
    admitHostQueueItems(host);
    await loadChatHistory(host, { startup: true, deferBranches: true });
    if (change === "empty after reconnect") {
      host.connectionEpoch++;
    }
    const { started, ready } = delayOutboxReadiness();
    const retry = retryQueuedChatMessage(host, "failed", { source: "user" });
    try {
      await awaitGateBeforeSettlement(started.promise, retry, "Retry settled before readiness");
      if (change === "edit") {
        updateQueuedMessage(host, "failed", (entry) => ({ ...entry, text: "Edited" }));
      } else if (change === "route") {
        host.sessionKey = "agent:main:other";
      } else if (change === "reconnect") {
        host.connectionEpoch++;
      } else {
        await loadChatHistory(host, { deferBranches: true });
      }
    } finally {
      ready.resolve();
      await retry;
    }
    expectRequestCounts(host.request, { "chat.send": 0 });
    expect(listStoredChatOutboxes(host)[0]?.queue).toMatchObject([
      {
        sendRunId: "original",
        sendState: "failed",
        text: change === "edit" ? "Edited" : "Keep this",
      },
    ]);
  },
);

it.each([
  "current",
  "connection epoch",
  "client replacement",
  "disconnect",
  "load failure",
  "load failure after reconnect",
] as const)("retains outbox ownership across recovery module loading (%s)", async (scenario) => {
  const sessionKey = "agent:main:outbox-loading";
  const history = idleChatHistory(sessionKey);
  history.sessionInfo.sessionId = "outbox-session";
  const host = createTestPageState(
    makeChatHost({
      sessionKey,
      currentSessionId: "outbox-session",
      chatQueue: [
        makeQueued("retained-input", "Retained outbox message", 1, "waiting-idle", {
          sessionKey,
          sendRunId: "next-run",
        }),
      ],
      requestHandlers: {
        "chat.history": history,
        "chat.send": { runId: "next-run", status: "started", messageSeq: 1 },
      },
    }),
  );
  admitHostQueueItems(host);
  const renderedErrors: Array<string | null | undefined> = [];
  const dispose = createRoot((stop) => {
    createEffect(
      () => host.chatError,
      (value) => {
        renderedErrors.push(value);
      },
    );
    return stop;
  });
  flush();

  const { started, ready } = delayOutboxReadiness();
  const draining = resumeStoredChatOutboxes(host);
  try {
    await Promise.race([
      started.promise,
      draining.then(() => {
        throw new Error("Outbox recovery completed before loading its module");
      }),
    ]);
    const queued = listStoredChatOutboxes(host);
    expect(queued).toHaveLength(1);
    expectRequestCounts(host.request, { "chat.history": 0, "chat.send": 0 });
    renderedErrors.length = 0;

    if (scenario === "connection epoch" || scenario === "load failure after reconnect") {
      host.connectionEpoch += 1;
    } else if (scenario === "client replacement") {
      host.client = createTestGatewayClient(makeRequestMock());
    } else if (scenario === "disconnect") {
      host.connected = false;
    }
    if (scenario.startsWith("load failure")) {
      ready.reject(new Error("Synthetic recovery module unavailable"));
    } else {
      ready.resolve();
    }
    await draining;
    flush();

    if (scenario === "current") {
      const sends = host.request.mock.calls.filter(([method]) => method === "chat.send");
      expect(sends).toHaveLength(1);
      expect(sends[0]?.[1]).toMatchObject({ sessionKey, message: "Retained outbox message" });
      expect(listStoredChatOutboxes(host)).toEqual([]);
    } else {
      expectRequestCounts(host.request, { "chat.history": 0, "chat.send": 0 });
      expect(listStoredChatOutboxes(host)).toEqual(queued);
      if (scenario === "load failure") {
        expect(host.chatError?.trim()).not.toBe("");
        expect(host.lastError).toBe(host.chatError);
        expect(renderedErrors).toContain(host.chatError);
      } else {
        expect(host).toMatchObject({ chatError: null, lastError: null });
        expect(renderedErrors).toEqual([]);
      }
    }
  } finally {
    dispose();
    ready.resolve();
    await draining;
  }
});
