/* @vitest-environment jsdom */

import { expect, it, vi } from "vitest";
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
import { requestChatSend } from "./chat-send-request.ts";
import { handleSendChat } from "./chat-send-submit.ts";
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

async function live(selectedKey = sessionKey, activeLeafEntryId = "start") {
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
    activeLeafEntryId,
    hasActiveRun: false,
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

it.each(["committed", "idle", "failed"] as const)("early saved prompt: %s", async (phase) => {
  const { host, deliver, change, settle, reads } = await live(sessionKey, "prior");
  const send = { id: "pending", text: user.content, createdAt: 1, sessionId, sendRunId: runId };
  Object.assign(host, { chatRunId: null, chatStream: null, chatSending: true });
  host.chatQueue = [{ ...send, sendState: "sending", sendAttempts: 1 }];
  host.request.mockResolvedValueOnce({ runId, status: "started" });
  const ack = requestChatSend(host, { message: user.content, runId, expectedLeafEntryId: "prior" });
  deliver();
  await Promise.all([ack, settle()]);
  Object.assign(host, { chatQueue: [], chatSending: false, chatRunId: runId });
  change("agent.run.started");
  await settle();
  expect.soft(reads()).toHaveLength(0);
  expect(host.chatDisplayedLeafEntryId).toBe("input");
  host.request.mockClear();
  const message = { role: "assistant", content: "In ten minutes." };
  const answer = { ...message, stopReason: "stop", __openclaw: { id: "answer", seq: 3, runId } };
  const fields = { runId, messageId: "answer", messageSeq: 3 };
  deliver(answer, fields);
  await settle();
  expect(reads()).toHaveLength(0);
  const idle = { status: "done", hasActiveRun: false, activeRunIds: [], lastRunId: runId };
  const session = { key: sessionKey, sessionId, kind: "direct", updatedAt: 3, ...idle };
  const sessionInfo = { ...session, activeLeafEntryId: "reply-anchor" };
  const messages = [seed, user, answer];
  const saved = { sessionId, sessionInfo, messages, deltaCursor: "saved" };
  const held = Promise.withResolvers<typeof saved>();
  host.request.mockReturnValue(held.promise);
  const payload = { sessionKey, runId, state: "final", message };
  useFakeClock();
  handlePageGatewayEvent(host, { type: "event", event: "chat", payload });
  await vi.advanceTimersByTimeAsync(10);
  change("agent.input.settled", { ...idle, session });
  if (phase !== "idle") {
    change("agent.input.queued", { ...idle, session });
  }
  await vi.advanceTimersByTimeAsync(phase === "committed" ? 64 : 60_064);
  held.resolve(saved);
  await settle();
  expect.soft(reads()).toHaveLength(1);
  if (phase !== "committed") {
    const expected = phase === "idle" ? { phase } : { phase, retryable: true };
    expect(getChatHistoryLoadState(host)).toMatchObject(expected);
    expect(host.chatMessages.at(-1)).toMatchObject(message);
    return;
  }
  expect(host.chatMessages).toEqual(messages);
  expect(host.chatDisplayedLeafEntryId).toBe("reply-anchor");
  const correction = { ...answer, content: "In five minutes." };
  host.request.mockClear().mockResolvedValue({ ...saved, messages: [seed, user, correction] });
  deliver(correction, { ...fields, session });
  await settle();
  expect(reads()).toHaveLength(1);
  expect(host.chatMessages.at(-1)).toEqual(correction);
  host.request.mockResolvedValue({ status: "started", runId: "next" });
  await handleSendChat(host, "From which platform?");
  const sends = requestCalls(host.request, "chat.send").map(([, params]) => params);
  expect(sends).toMatchObject([{ sessionId, expectedLeafEntryId: "reply-anchor" }]);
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
