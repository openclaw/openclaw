// @vitest-environment jsdom
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { makeBootRoster } from "../../app/bootstrap.test-support.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { sessionMutationGatewayHello } from "../../test-helpers/gateway-methods.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { chatHistoryRequests, resetChatHistoryProjection } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeRequestMock, requestCalls } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { admitHostQueueItems } from "./chat-outbox-recovery.test-support.ts";
import { createTestChatPane } from "./chat-pane.test-support.ts";
import { readChatInputRunIds } from "./chat-pending-inputs.ts";
import { resumeStoredChatOutboxes } from "./chat-send-actions.ts";
import { chatOutboxDrainDependencies, sendQueuedChatMessage } from "./chat-send-delivery.ts";
import { emitGatewayEvent } from "./chat-state.test-support.ts";
import { queued } from "./chat-thread-fixtures.test-support.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { applyChatCacheSnapshot, cacheChatSessionSnapshot } from "./session-message-cache.ts";

useChatSendBrowserFixture();

it.each([
  "ack-first",
  "subscription-first",
  "superseded-opening",
  "restored-during-admission",
  "missing-input-coverage",
  "partial",
  "account",
  "reset",
  "hidden",
  "navigation",
] as const)("reconciles the retry from its admitted cursor: %s", async (mode) => {
  const connect = createDeferred<boolean>();
  const subscription = createDeferred<unknown>();
  const ack = createDeferred<unknown>();
  const validation = createDeferred<unknown>();
  const sessionKey = "agent:main:commute";
  const sessionId = "train-session";
  const runId = "train-run";
  const user = {
    role: "user",
    content: "When is the train?",
    __openclaw: { id: "question", seq: 2, idempotencyKey: runId + ":user" },
  };
  const answer = {
    role: "assistant",
    content: "At noon.",
    stopReason: "stop",
    __openclaw: { id: "answer", seq: 3, runId },
  };
  const envelope = (message: typeof user | typeof answer) => ({
    sessionKey,
    message,
    messageId: message["__openclaw"].id,
    messageSeq: message["__openclaw"].seq,
  });
  const delta = {
    kind: "delta",
    deltaCursor: "after-answer",
    sessionInfo: {
      key: sessionKey,
      sessionId,
      kind: "direct",
      updatedAt: 3,
      hasActiveRun: false,
      lastRunId: runId,
      status: "done",
      activeLeafEntryId: "answer",
    },
    messages: [user, answer].map(envelope),
    inputReceipts: [{ runId, state: "consumed", consumedByEventId: "question" }],
  };
  const opening = structuredClone(delta);
  const hasSavedAnswer = [
    "subscription-first",
    "superseded-opening",
    "restored-during-admission",
    "missing-input-coverage",
  ].includes(mode);
  if (!hasSavedAnswer && mode !== "partial") {
    opening.deltaCursor = "before-question";
    opening.messages = [];
    opening.inputReceipts = [];
    opening.sessionInfo = {
      ...opening.sessionInfo,
      hasActiveRun: true,
      status: "running",
      activeLeafEntryId: "old",
    };
  }
  if (mode === "partial") {
    opening.deltaCursor = "after-question";
    opening.messages.pop();
    opening.sessionInfo.activeLeafEntryId = "question";
  }
  if (mode === "missing-input-coverage") {
    opening.inputReceipts = [];
  }
  const request = makeRequestMock({
    "sessions.messages.subscribe": () => subscription.promise,
    "chat.send": () => ack.promise,
    "chat.startup": mode === "superseded-opening" ? () => validation.promise : delta,
    "chat.history": () => validation.promise,
    "agents.list": makeBootRoster(),
    "sessions.subscribe": { subscribed: true },
    "sessions.list": sessionsResult([], 0),
    "question.list": { questions: [] },
  });
  const client = createTestGatewayClient(request);
  Object.defineProperty(client, "connectSent", { configurable: true, get: () => connect.promise });
  const { pane, state } = createTestChatPane({ client });
  pane.sessionKey = sessionKey;
  const hello = sessionMutationGatewayHello(["operator.read", "operator.write"]);
  const connected = {
    ...pane.context.gateway.snapshot,
    hello: { ...hello, auth: { ...hello.auth, recoveryScope: "train-account" } },
  };
  pane.applyGatewaySnapshot({ ...connected, phase: "connecting", hello: null });
  const snapshot = {
    messages: [{ role: "user", content: "Earlier", __openclaw: { id: "old", seq: 1 } }],
    sessionId,
    pagination: { hasMore: false as const },
    deltaCursor: "before-question",
  };
  applyChatCacheSnapshot(state, snapshot);
  cacheChatSessionSnapshot(state.chatMessagesBySession!, state, { sessionKey }, snapshot);
  const restore = () => {
    state.chatQueue = [
      queued("train", user.content, 1, "waiting-reconnect", {
        sessionKey,
        sessionId,
        sendRunId: runId,
        sendAttempts: 1,
      }),
    ];
    admitHostQueueItems(state);
  };
  const covers = mode !== "missing-input-coverage";
  if (covers) {
    restore();
  }
  onTestFinished(chatOutboxOwner(state).subscribe(state));
  const admit = () =>
    subscription.resolve({ key: sessionKey, initialHistory: { ok: true, payload: opening } });
  const accept = () => ack.resolve({ status: "ok", runId });
  onTestFinished(() => {
    admit();
    accept();
    validation.resolve(delta);
  });
  connect.resolve(true);
  await waitForSolid(() =>
    expect(requestCalls(request, "sessions.messages.subscribe")).toHaveLength(1),
  );
  const params = requestCalls(request, "sessions.messages.subscribe")[0]![1];
  expect(params).toMatchObject({
    initialHistory: { cursor: "before-question", ...(covers ? { inputRunIds: [runId] } : {}) },
  });
  if (!covers) {
    restore();
  } else if (mode === "restored-during-admission") {
    state.chatQueue = [];
    expect(readChatInputRunIds(state)).toEqual([]);
  }
  const deliveryStarted = createDeferred();
  const delivery = vi
    .spyOn(chatOutboxDrainDependencies, "sendQueuedChatMessage")
    .mockImplementation((...args) => {
      deliveryStarted.resolve();
      return sendQueuedChatMessage(...args);
    });
  onTestFinished(() => delivery.mockRestore());
  pane.applyGatewaySnapshot(connected);
  if (mode === "restored-during-admission") {
    chatOutboxOwner(state).syncHost(state);
  }
  const drain = resumeStoredChatOutboxes(state);
  await deliveryStarted.promise;
  await vi.dynamicImportSettled();
  expect(delivery).toHaveBeenCalled();
  const load = chatHistoryRequests(state).historyLoad;
  expect(load.phase).toBe("in-flight");
  if (load.phase !== "in-flight") {
    throw new Error("Missing opening read");
  }
  expect(requestCalls(request, "chat.send")).toHaveLength(0);
  const replacement =
    mode === "superseded-opening"
      ? loadChatHistory(state, { supersedeInFlight: true, startup: true, deferBranches: true })
      : undefined;
  admit();
  await load.request;
  if (replacement) {
    await vi.dynamicImportSettled();
    expect(requestCalls(request, "chat.send")).toHaveLength(0);
    validation.resolve(delta);
    await replacement;
  }
  if (hasSavedAnswer) {
    await waitForSolid(() =>
      expect(state.chatMessages.map(extractText)).toEqual([
        "Earlier",
        user.content,
        answer.content,
      ]),
    );
    expect(requestCalls(request, "chat.send")).toHaveLength(0);
    expect(requestCalls(request, "chat.history")).toHaveLength(0);
    expect(requestCalls(request, "chat.startup")).toHaveLength(replacement || !covers ? 1 : 0);
    await drain;
    return;
  }
  if (mode === "partial") {
    expect(state.chatMessages.map(extractText)).toEqual(["Earlier", user.content]);
    expect(requestCalls(request, "chat.send")).toHaveLength(0);
    await drain;
    emitGatewayEvent(state, "sessions.changed", { sessionKey, sessionId, phase: "message" });
    await waitForSolid(() => expect(requestCalls(request, "chat.history")).toHaveLength(1));
    expect(requestCalls(request, "chat.history")[0]![1]).toMatchObject({
      sessionKey,
      cursor: opening.deltaCursor,
    });
    validation.resolve({ ...delta, messages: [envelope(answer)] });
    await waitForSolid(() =>
      expect(chatHistoryRequests(state).historyLoad.phase).toBe("committed"),
    );
    expect(state.chatMessages.map(extractText)).toEqual(["Earlier", user.content, answer.content]);
    expect(requestCalls(request, "chat.send")).toHaveLength(0);
    return;
  }
  await waitForSolid(() => expect(requestCalls(request, "chat.send")).toHaveLength(1));
  expect(requestCalls(request, "chat.send")[0]![1]).toMatchObject({
    sessionKey,
    sessionId,
    idempotencyKey: runId,
  });
  accept();
  await drain;
  await waitForSolid(() => expect(requestCalls(request, "chat.history")).toHaveLength(1));
  const refresh = chatHistoryRequests(state).historyLoad;
  expect(refresh.phase).toBe("in-flight");
  if (refresh.phase !== "in-flight") {
    throw new Error("Missing retry read");
  }
  if (mode === "account") {
    Object.defineProperty(client, "recoveryScope", {
      configurable: true,
      get: () => "another-account",
    });
  } else if (mode === "reset") {
    resetChatHistoryProjection(state);
  } else if (mode === "navigation") {
    pane.setPaneSessionKey("agent:main:elsewhere");
  } else if (mode === "hidden") {
    pane.presented = false;
  }
  if (["account", "reset", "navigation", "hidden"].includes(mode)) {
    validation.resolve(delta);
    await refresh.request;
    expect(requestCalls(request, "chat.history")).toHaveLength(1);
    expect(requestCalls(request, "chat.startup")).toHaveLength(0);
    expect(state.chatMessages.map(extractText)).not.toContain(answer.content);
    return;
  }
  await waitForSolid(() => expect(requestCalls(request, "chat.history")).toHaveLength(1));
  await waitForSolid(() => {
    expect(
      requestCalls(request, "chat.startup").length + requestCalls(request, "chat.history").length,
    ).toBeGreaterThan(0);
    expect(requestCalls(request, "chat.history")[0]?.[1]).toMatchObject({
      cursor: opening.deltaCursor,
    });
  });
  expect(requestCalls(request, "chat.startup")).toHaveLength(covers ? 0 : 1);
  expect(requestCalls(request, "chat.history")).toHaveLength(1);
  expect(requestCalls(request, "chat.history")[0]![1]).toMatchObject({
    sessionKey,
    cursor: opening.deltaCursor,
  });
  expect(state.chatMessages.map(extractText)).not.toContain(answer.content);
  validation.resolve(delta);
  await waitForSolid(() => expect(chatHistoryRequests(state).historyLoad.phase).toBe("committed"));
  expect(state.chatMessages.map(extractText)).toEqual(["Earlier", user.content, answer.content]);
  expect(requestCalls(request, "chat.send")).toHaveLength(1);
});
