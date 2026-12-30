/* @vitest-environment jsdom */

import { GatewayProtocolRequestTimeoutError as Timeout } from "@openclaw/gateway-client/browser";
import { expect, it, vi } from "vitest";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { useFakeClock } from "../../test-helpers/fake-clock.ts";
import { getChatHistoryLoadState } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { requestCalls } from "./chat-host.test-support.ts";
import {
  makeChatPageHost,
  page,
  sessionId,
  sessionKey,
} from "./chat-pending-inputs.test-support.ts";
import { applyChatPendingInputs } from "./chat-pending-inputs.ts";
import { holdProviderReviewQueuedInputs } from "./chat-provider-review.ts";
import { updateQueuedMessage } from "./chat-queue.ts";
import { retryQueuedChatMessage } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { chatQueueCleanupError as cleanupError } from "./chat-send-support.ts";
import { handlePageGatewayEvent } from "./chat-state-events.test-support.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { setChatHistoryCursor } from "./session-message-cache.ts";

const runId = "train";
const seed = { role: "assistant", content: "Earlier answer", __openclaw: { id: "start", seq: 1 } };
const user = {
  role: "user",
  content: "Which train?",
  __openclaw: { id: "input", seq: 2, idempotencyKey: runId + ":user" },
};
useChatSendBrowserFixture();

async function live(selectedKey = sessionKey, branch?: { activeLeafEntryId: string }) {
  const active = {
    sessionKey: selectedKey,
    sessionId,
    agentId: "main",
    hasActiveRun: true,
    activeRunIds: [runId],
  };
  const pendingInputs = { items: [], total: 0, queuedCount: 0 };
  const sessionInfo = {
    key: selectedKey,
    kind: "direct",
    sessionId,
    activeLeafEntryId: "start",
    hasActiveRun: false,
    ...branch,
  };
  const host = makeChatPageHost({
    sessionKey: selectedKey,
    currentSessionId: sessionId,
    requestHandlers: {
      "chat.history": {
        sessionId,
        messages: [seed],
        sessionInfo,
        deltaCursor: "from-start",
        pendingInputs,
      },
    },
  });
  await loadChatHistory(host, { deferBranches: true });
  expect(getChatHistoryLoadState(host).phase).toBe("committed");
  expect(host.chatHistoryCursor?.cursor).toBe("from-start");
  host.chatRunId = runId;
  host.chatStream = "";
  host.request.mockClear();
  host.request.mockResolvedValue({
    sessionId,
    messages: [seed, user],
    sessionInfo: { ...sessionInfo, ...active, activeLeafEntryId: "input" },
    deltaCursor: "through-input",
    pendingInputs,
  });
  const deliver = (message: unknown = user, fields: Record<string, unknown> = {}) =>
    handlePageGatewayEvent(host, {
      type: "event",
      event: "session.message",
      payload: { ...active, messageId: "input", messageSeq: 2, message, ...fields },
    });
  const change = (reason: string, fields: Record<string, unknown> = {}) =>
    handlePageGatewayEvent(host, {
      type: "event",
      event: "sessions.changed",
      payload: { ...active, reason, ...fields },
    });
  const settle = async () => {
    const load = getChatHistoryLoadState(host);
    if (load.phase === "in-flight") {
      await load.promise;
    }
  };
  const reads = () => requestCalls(host.request, "chat.history");
  return { host, deliver, change, settle, reads };
}

const phases = [
  "committed",
  "idle",
  "add",
  "idless",
  "cleanup",
  "read",
  "redirect",
  "retry",
  "edited",
];
it.each(phases)("echo: %s", async (phase) => {
  const review = phase === "retry" || phase === "edited";
  const storage = (review || phase === "cleanup" || phase === "read") && sessionStorage;
  const { host: ui, ...chat } = await live(sessionKey, { activeLeafEntryId: "prior" });
  vi.stubGlobal("crypto", { randomUUID: vi.fn(() => "next").mockReturnValueOnce(runId) });
  useFakeClock();
  ui.request.mockImplementationOnce(() => {
    chat.deliver();
    vi.stubGlobal("sessionStorage", phase === "read" ? undefined : sessionStorage);
    const timeout = { method: "chat.send", timeoutMs: 30_000, requestSent: true };
    return storage ? Promise.reject(new Timeout(timeout)) : { runId, status: "started" };
  });
  await handleSendChat(Object.assign(ui, { chatRunId: null, chatStream: null }), user.content);
  expect(ui.chatDisplayedLeafEntryId).toBe("input");
  if (storage) {
    vi.stubGlobal("sessionStorage", storage);
    if (phase === "cleanup" || review) {
      vi.spyOn(storage, "removeItem").mockThrowOnce(new Error("Storage blocked"));
      await vi.advanceTimersByTimeAsync(500);
      expect([ui.chatError, ui.chatQueue[0]?.sendRunId]).toEqual([cleanupError(), runId]);
    }
    if (review) {
      const { id } = ui.chatQueue[0]!;
      const row = {
        key: sessionKey,
        kind: "direct" as const,
        agentId: "main",
        sessionId,
        updatedAt: 20,
      };
      const providerReview = {
        id: "review",
        runId,
        explanation: "Confirm the next step.",
        continuationMessage: "Continue.",
        canContinue: true,
      };
      ui.sessionsResult = sessionsResult([{ ...row, providerReview }], 20);
      expect(holdProviderReviewQueuedInputs(ui)).toBe(true);
      await retryQueuedChatMessage(ui, id, { source: "user" });
      expect(ui.chatQueue).toMatchObject([{ id, sendState: "held", sendRunId: runId }]);
      ui.sessionsResult = sessionsResult([{ ...row, updatedAt: 21 }], 21);
      if (phase === "edited") {
        updateQueuedMessage(ui, id, (item) => ({ ...item, text: "Another train?" }));
      }
      await retryQueuedChatMessage(ui, id, { source: "user" });
      const stored = listStoredChatOutboxes(ui).flatMap((outbox) => outbox.queue);
      const expected = phase === "edited" ? [{ id, text: "Another train?" }] : [];
      expect(requestCalls(ui.request, "chat.send")).toHaveLength(1);
      expect([ui.chatQueue, stored]).toMatchObject([expected, expected]);
      if (phase === "retry") {
        ui.request.mockResolvedValueOnce({ status: "started", runId: "next", messageSeq: 4 });
        await handleSendChat(ui, "From which platform?");
        const sends = requestCalls(ui.request, "chat.send").map(([, params]) => params);
        expect(sends).toMatchObject([
          { message: user.content },
          { message: "From which platform?" },
        ]);
      }
      return;
    }
    chat.change("mailbox");
    await vi.dynamicImportSettled();
    return expect([requestCalls(ui.request, "chat.send").length, ui.chatQueue]).toEqual([1, []]);
  }
  chat.change("agent.run.started");
  const message = { role: "assistant", content: "In ten minutes." };
  const answer = { ...message, stopReason: "stop", __openclaw: { id: "answer", seq: 3, runId } };
  chat.deliver(answer, { runId, messageId: "answer", messageSeq: 3 });
  expect.soft(chat.reads()).toHaveLength(0);
  const session = { status: "done", hasActiveRun: false, activeRunIds: [], lastRunId: runId };
  const sessionInfo = { key: sessionKey, sessionId, activeLeafEntryId: "tip", ...session };
  const row = { sessionId, sessionInfo, messages: [seed, user, answer], deltaCursor: "saved" };
  const io = Promise.withResolvers<typeof row>();
  ui.request.mockClear().mockReturnValue(io.promise);
  const payload = { sessionKey, runId, state: "final", message };
  handlePageGatewayEvent(ui, { type: "event", event: "chat", payload });
  if (phase === "redirect") {
    ui.request.mockResolvedValueOnce({ status: "started", runId: "next" });
    await handleSendChat(ui, "/redirect Take the bus").then(() => io.resolve(row));
    await vi.advanceTimersByTimeAsync(64).then(chat.settle);
    return expect([ui.chatRunId, chat.reads().length]).toEqual(["next", 1]);
  }
  chat.change("agent.input.settled", { ...session, session, clientRunId: runId });
  const change = phase === "idless" ? "agent.input.settled" : "agent.input.queued";
  chat.change(phase === "idle" ? "mailbox" : change, { ...session, session });
  await vi.advanceTimersByTimeAsync(phase === "committed" ? 64 : 60064).then(() => io.resolve(row));
  await chat.settle();
  const want = ["add", "idless"].includes(phase) ? { phase: "failed", retryable: true } : { phase };
  expect([chat.reads().length, getChatHistoryLoadState(ui)]).toMatchObject([1, want]);
  if (phase !== "committed") {
    return expect(ui.chatMessages.at(-1)).toMatchObject(message);
  }
  expect([ui.chatDisplayedLeafEntryId, ui.chatMessages]).toEqual(["tip", [seed, user, answer]]);
  const correction = { ...answer, content: "In five minutes." };
  ui.request.mockReset().mockResolvedValueOnce({ ...row, messages: [seed, user, correction] });
  chat.deliver(correction, { runId, messageId: "answer", messageSeq: 3, session });
  await chat.settle();
  expect([chat.reads().length, ui.chatMessages.at(-1)]).toEqual([1, correction]);
  await handleSendChat(ui, "From which platform?");
  const sends = requestCalls(ui.request, "chat.send").map(([, params]) => params);
  expect(sends).toMatchObject([{ sessionId, expectedLeafEntryId: "tip" }]);
});
it("folds only the selected Matrix thread's echo when stored keys coincide", async () => {
  const selected = "agent:main:matrix:direct:@alice:example.org:thread:$Ab";
  const sibling = { sessionKey: selected.toLowerCase() };
  const { host, deliver, change, settle, reads } = await live(selected);
  deliver(user, sibling);
  change("agent.run.started", sibling);
  await settle();
  expect(host.chatMessages).toEqual([seed]);
  expect(host.chatDisplayedLeafEntryId).toBe("start");
  expect(reads()).toHaveLength(0);

  deliver();
  change("agent.run.started");
  await settle();
  expect(host.chatMessages).toMatchObject([seed, user]);
  expect(host.chatDisplayedLeafEntryId).toBe("input");
  expect(host.chatHistoryCursor?.cursor).toBe("from-start");
  expect(reads()).toHaveLength(0);
});

it("folds the local echo, same-run start and repeated echo into terminal catch-up", async () => {
  const { host, deliver, change, settle, reads } = await live();
  deliver();
  await settle();
  change("agent.run.started");
  await settle();
  deliver();
  await settle();
  expect(reads()).toHaveLength(0);
  expect(host.chatRunId).toBe(runId);
  expect(host.chatMessages).toHaveLength(2);
  expect(host.chatMessages.at(-1)).toMatchObject(user);
  expect(host.chatHistoryCursor?.cursor).toBe("from-start");
  handlePageGatewayEvent(host, {
    type: "event",
    event: "chat",
    payload: {
      sessionKey,
      runId,
      state: "delta",
      seq: 1,
      deltaText: "The train",
      message: { role: "assistant", content: "The train" },
    },
  });
  expect(host.chatStream).toContain("The train");
  expect(reads()).toHaveLength(0);
  const answer = {
    role: "assistant",
    content: "The train leaves now.",
    __openclaw: { id: "answer", seq: 3, runId },
  };
  host.request.mockResolvedValue({
    sessionId,
    messages: [seed, user, answer],
    sessionInfo: {
      key: sessionKey,
      sessionId,
      kind: "direct",
      activeLeafEntryId: "answer",
      hasActiveRun: false,
      lastRunId: runId,
    },
    deltaCursor: "through-answer",
  });
  handlePageGatewayEvent(host, {
    type: "event",
    event: "chat",
    payload: { sessionKey, runId, state: "final", message: answer },
  });
  await settle();
  expect(reads()).toHaveLength(1);
  expect(reads()[0]?.[1]).toMatchObject({ cursor: "from-start" });
  expect(host.chatMessages).toMatchObject([seed, user, answer]);
  expect(host.chatRunId).toBeNull();
});

it.each([
  "cursor",
  "epoch",
  "branch",
  "pending",
  "queue",
  "other-run",
  "other-session",
  "gap",
  "steer",
  "idless",
  "unconfirmed",
])("reads fresh history for %s instead of trusting a similar user row", async (variant) => {
  const { host, deliver, reads, settle } = await live();
  const fields: Record<string, unknown> = {};
  const meta: Record<string, unknown> = { ...user["__openclaw"] };
  switch (variant) {
    case "cursor":
      setChatHistoryCursor(host, undefined);
      break;
    case "epoch":
      host.connectionEpoch++;
      break;
    case "branch":
      host.chatDisplayedLeafEntryId = "other-branch";
      break;
    case "pending":
      applyChatPendingInputs(host, page);
      break;
    case "queue":
      host.chatQueue = [
        { id: "held", text: "Another input", createdAt: 2, sendRunId: "next", sendAttempts: 1 },
      ];
      break;
    case "other-run":
      meta.idempotencyKey = "other:user";
      break;
    case "other-session":
      fields.sessionId = "replaced";
      break;
    case "gap":
      meta.seq = 5;
      fields.messageSeq = 5;
      break;
    case "steer":
      meta.steerTargetRunId = "prior";
      break;
    case "idless":
      delete meta.id;
      delete meta.idempotencyKey;
      fields.messageId = undefined;
      break;
    case "unconfirmed":
      fields.activeRunIds = undefined;
      break;
  }
  deliver({ ...user, __openclaw: meta }, fields);
  await settle();
  expect(reads()).toHaveLength(1);
});

it.each([
  "send",
  "agent.input.queued",
  "agent.input.steering",
  "agent.input.settled",
  "agent.input.queue-status",
  "reset",
  "branch-switch",
])("does not absorb a %s invalidation", async (reason) => {
  const { deliver, change, settle, reads } = await live();
  deliver();
  await settle();
  const prior = reads().length;
  change(reason);
  await settle();
  expect(reads()).toHaveLength(prior + 1);
});

it("does not absorb a run start without a matching projected message", async () => {
  const { change, settle, reads } = await live();
  change("agent.run.started");
  await settle();
  expect(reads()).toHaveLength(1);
});

it("targets the projected input rather than its shared parent when interrupting", async () => {
  const { host, deliver, settle, reads } = await live();
  deliver();
  await settle();
  expect(reads()).toHaveLength(0);
  expect(host.chatHistoryCursor?.cursor).toBe("from-start");
  host.request.mockResolvedValue({ status: "started" });
  host.chatMessage = "Book that train.";
  await handleSendChat(host, undefined, { followUpMode: "interrupt" });
  const sends = requestCalls(host.request, "chat.send");
  expect(sends, host.chatError ?? undefined).toHaveLength(1);
  expect(sends[0]?.[1]).toMatchObject({
    sessionId,
    expectedLeafEntryId: "input",
    queueMode: "interrupt",
  });
});
