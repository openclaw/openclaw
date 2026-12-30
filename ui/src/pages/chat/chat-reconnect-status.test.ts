/* @vitest-environment jsdom */

import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { syncSelectedSessionMessageSubscription } from "./chat-history-subscription.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeChatHost, requestCalls, requireRecord } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import { markQueuedChatSendsWaitingForReconnect } from "./chat-queue-reconnect.ts";
import { retryQueuedChatMessage, resumeStoredChatOutboxes } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { resetChatViewState } from "./chat-view-state.test-support.ts";
import { renderChatInto, renderChatView } from "./chat-view.test-helpers.ts";
import { useTranscriptDom } from "./components/chat-transcript.test-support.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

useTranscriptDom(resetChatViewState);
useChatSendBrowserFixture();

it("explains how to keep or discard an unconfirmed copy without resending", async () => {
  const host = makeChatHost({
    currentSessionId: "conversation",
    chatDisplayedLeafEntryId: "origin",
    chatMessage: "Did the file arrive?",
    requestHandlers: {
      "chat.send": vi.fn().mockRejectedValue(new Error("gateway closed (1006)")),
      "chat.history": () => ({
        sessionInfo: {
          ...idleChatHistory().sessionInfo,
          sessionId: "conversation",
          activeLeafEntryId: "origin",
        },
        messages: [{ role: "assistant", content: "Ready", __openclaw: { id: "origin", seq: 1 } }],
        sessionId: "conversation",
        inputReceipts: [],
      }),
    },
  });
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  await handleSendChat(host);
  const item = host.chatQueue[0]!;
  await retryQueuedChatMessage(host, item.id, { source: "user" });
  expect(requestCalls(host.request, "chat.history").at(-1)?.[1]).toMatchObject({
    inputRunIds: [item.sendRunId],
  });
  expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
  expect(item.sendRunId).toEqual(expect.any(String));
  expect(requestCalls(host.request, "chat.send")[0]?.[1]).toMatchObject({
    sessionKey: host.sessionKey,
    sessionId: "conversation",
    expectedLeafEntryId: "origin",
    idempotencyKey: item.sendRunId,
  });
  expect(host.chatDisplayedLeafEntryId).toBe("origin");
  expect(host.chatQueue).toMatchObject([
    {
      id: item.id,
      sendRunId: item.sendRunId,
      sendAttempts: 1,
      sendState: "held",
      sessionId: "conversation",
      expectedLeafEntryId: "origin",
    },
  ]);
  const view = renderChatView({
    sessionKey: host.sessionKey,
    historyState: host,
    messages: host.chatMessages,
    queue: host.chatQueue,
    connected: true,
    canSend: true,
    onDiscardQueuedMessage: vi.fn(),
    onQueueRetry: vi.fn(),
  });
  const status = await waitForSolid(() => {
    const row = view.querySelector('.chat-send-status[data-send-state="held"] [role=status]');
    expect(row).not.toBeNull();
    return row;
  });
  expect(status?.textContent).toBe(
    "We couldn’t confirm this was sent. Check delivery won’t send it again. Discard removes your copy so the next message can go.",
  );
  expect(status?.textContent).toContain("couldn’t confirm");
  expect(status?.textContent).toContain("won’t send it again");
  expect(status?.textContent).toContain("removes your copy");
  expect(view.querySelector(".chat-send-status")?.textContent).toBe(
    status?.textContent + "Check delivery·Discard",
  );
  expect(
    Array.from(view.querySelectorAll(".chat-send-status button"), (button) => button.textContent),
  ).toEqual(["Check delivery", "Discard"]);
});

it("resumes an unanchored turn with its original session and key after reconnect", async () => {
  const host = makeChatHost({
    currentSessionId: "conversation",
    chatDisplayedLeafEntryId: null,
    chatMessage: "First question",
    requestHandlers: {
      "chat.send": vi
        .fn()
        .mockRejectedValueOnce(new Error("gateway closed (1006)"))
        .mockResolvedValue({ status: "ok" }),
    },
  });
  await handleSendChat(host);
  const original = requireRecord(requestCalls(host.request, "chat.send")[0]?.[1], "first turn");
  expect(original).toMatchObject({
    sessionId: "conversation",
    expectedLeafEntryId: null,
    idempotencyKey: expect.any(String),
  });
  host.connectionEpoch++;
  host.reconnectResumeSessionId = "conversation";
  await resumeStoredChatOutboxes(host);
  expect(requestCalls(host.request, "chat.send").map(([, params]) => params)).toEqual([
    original,
    { ...original, __controlUiReconnectResume: true },
  ]);
});

it("restores an attempted turn while reconnect history is held, then shows its consumed answer", async () => {
  const sent = createDeferred<string>();
  const ack = createDeferred();
  let attempted = false;
  const host = makeChatHost({
    sessionKey: "agent:main:example",
    currentSessionId: "conversation",
    chatDisplayedLeafEntryId: "origin",
    chatMessage: "Question",
    requestHandlers: {
      "chat.send": ({ idempotencyKey }: { idempotencyKey: string }) => {
        if (attempted) {
          return { runId: idempotencyKey, status: "ok" };
        }
        attempted = true;
        sent.resolve(idempotencyKey);
        return ack.promise;
      },
    },
  });
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  const sending = handleSendChat(host);
  const runId = await sent.promise;
  host.connected = false;
  host.connectionEpoch++;
  host.reconnectResumeSessionId = "conversation";
  markQueuedChatSendsWaitingForReconnect(host);
  ack.reject(new Error("gateway closed"));
  await sending;
  expect(host.chatQueue[0]).toMatchObject({ sendRunId: runId, sendAttempts: 1 });

  host.chatMessage = "Next draft";
  const props = () => ({
    sessionKey: host.sessionKey,
    historyState: host,
    messages: host.chatMessages,
    queue: host.chatQueue,
    connected: host.connected,
    runId: host.chatRunId,
    draft: host.chatMessage,
    onDiscardQueuedMessage: vi.fn(),
    onQueueRetry: vi.fn(),
  });
  const view = renderChatView(props());
  await waitForSolid(() => expect(view.textContent).toContain("Waiting for reconnect"));
  host.connected = true;
  host.connectionEpoch++;
  const subscription =
    createDeferred<Awaited<ReturnType<typeof host.sessions.subscribeMessages>>>();
  const subscribe = vi
    .spyOn(host.sessions, "subscribeMessages")
    .mockReturnValue(subscription.promise);
  const selected = syncSelectedSessionMessageSubscription(host, {
    force: true,
    initialHistory: true,
  });
  const reading = loadChatHistory(host, { startup: true, deferBranches: true });
  const resuming = resumeStoredChatOutboxes(host);
  await vi.dynamicImportSettled();
  renderChatInto(view, props());
  await waitForSolid(() =>
    expect(view.querySelector(".chat-send-status")?.textContent).toBe("Restoring…"),
  );
  expect(view.querySelectorAll(".chat-send-status button")).toHaveLength(0);
  expect(host.chatQueue[0]).toMatchObject({ sendRunId: runId, sendAttempts: 1 });
  expect(requestCalls(host.request, "chat.send")).toHaveLength(1);

  expect(subscribe.mock.calls[0]?.[1]?.initialHistory).toMatchObject({ inputRunIds: [runId] });
  subscription.resolve({
    key: host.sessionKey,
    agentId: null,
    initialHistory: {
      ok: true,
      payload: {
        sessionId: "conversation",
        messages: [
          {
            role: "user",
            content: "Question",
            __openclaw: { id: "input", seq: 1, idempotencyKey: runId + ":user" },
          },
          {
            role: "assistant",
            content: "Saved answer",
            __openclaw: { id: "reply", seq: 2, runId },
          },
        ],
        inputReceipts: [{ runId, state: "consumed", consumedByEventId: "input" }],
        sessionInfo: {
          key: host.sessionKey,
          sessionId: "conversation",
          kind: "direct",
          updatedAt: 3,
          status: "done",
          hasActiveRun: false,
          activeRunIds: [],
          activeLeafEntryId: "reply",
          lastRunId: runId,
        },
      },
    },
  });
  await Promise.all([selected, reading, resuming]);
  renderChatInto(view, props());
  flush();
  expect(view.querySelector(".chat-thread")?.textContent).toContain("Saved answer");
  expect(view.querySelector(".chat-send-status")).toBeNull();
  expect(view.querySelectorAll(".chat-group.user")).toHaveLength(1);
  expect(host.chatQueue).toHaveLength(0);
  expect(host.chatMessage).toBe("Next draft");
  const calls = requestCalls(host.request, "chat.send");
  expect(calls).toHaveLength(1);
  expect(requireRecord(calls[0]?.[1], "original send")).toMatchObject({
    sessionKey: host.sessionKey,
    sessionId: "conversation",
    message: "Question",
    idempotencyKey: runId,
    expectedLeafEntryId: "origin",
  });
});
