/* @vitest-environment jsdom */

import { GatewayProtocolRequestTimeoutError as Timeout } from "@openclaw/gateway-client/browser";
import { expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../../../test/helpers/promise.js";
import { isMovableChatQueueItem } from "../../lib/chat/chat-queue-order.ts";
import * as payloadRead from "../../lib/chat/outbox-payload-read.runtime.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import {
  outboxPayloadMatchesOwner,
  outboxStorageScope,
} from "../../lib/chat/outbox-store-scope.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { useFakeClock } from "../../test-helpers/fake-clock.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import {
  createDeliveryAttachmentBatch,
  reloadChatDocumentStorage,
} from "./chat-delivery-attachments.test-support.ts";
import { chatHistoryRequests, getChatHistoryLoadState } from "./chat-history-state.ts";
import { syncSelectedSessionMessageSubscription } from "./chat-history-subscription.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeRequestMock, requestCalls } from "./chat-host.test-support.ts";
import { chatOutboxHead } from "./chat-outbox-drain.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import {
  makeChatPageHost,
  page,
  sessionId,
  sessionKey,
} from "./chat-pending-inputs.test-support.ts";
import {
  applyChatPendingInputs,
  buildPendingInputQueueItems,
  readChatInputRunIds,
  requestPendingInputPage,
} from "./chat-pending-inputs.ts";
import { shouldRenderQueuedSendInThread } from "./chat-progress.ts";
import { holdProviderReviewQueuedInputs } from "./chat-provider-review.ts";
import { enqueueChatMessage, updateQueuedMessage } from "./chat-queue.ts";
import { checkQuietRunHistory } from "./chat-quiet-run.runtime.ts";
import { resumeStoredChatOutboxes, retryQueuedChatMessage } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { chatQueueCleanupError as cleanupError } from "./chat-send-support.ts";
import { handlePageGatewayEvent } from "./chat-state-events.test-support.ts";
import { emitGatewayEvent, renderedTranscript } from "./chat-state.test-support.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { isChatBusy } from "./run-lifecycle.ts";
import { setChatHistoryCursor } from "./session-message-cache.ts";

const runId = "train";
const timedOut = (method: string) => new Timeout({ method, timeoutMs: 30_000, requestSent: true });
const seed = { role: "assistant", content: "Earlier answer", __openclaw: { id: "start", seq: 1 } };
const user = {
  role: "user",
  content: "Which train?",
  __openclaw: { id: "input", seq: 2, idempotencyKey: runId + ":user" },
};
useChatSendBrowserFixture();

async function live(
  selectedKey = sessionKey,
  branch?: { activeLeafEntryId: string | null; lifecycleRevision?: string },
  unbound = false,
) {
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
    currentSessionId: unbound ? null : sessionId,
    requestHandlers: {
      "chat.history": {
        ...(unbound ? {} : { sessionId, sessionInfo }),
        messages: unbound || branch?.activeLeafEntryId === null ? [] : [seed],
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

const savedReply = { role: "assistant", content: "Now", __openclaw: { id: "end", seq: 3, runId } };
const sessionRow = {
  key: sessionKey,
  kind: "direct" as const,
  sessionId,
  updatedAt: 5,
  lifecycleRevision: "original-branch",
};
const done = { ...sessionRow, lastRunId: runId, status: "done" as const };
const idle = { ...done, hasActiveRun: false, activeRunIds: [] };
const running = { ...sessionRow, status: "running" as const, hasActiveRun: true };
const active = { ...running, activeRunIds: [runId] };
const replies = [seed, user, savedReply];
const completed = { messages: replies, sessionId, sessionInfo: idle };
const inputBranch = { ...active, activeLeafEntryId: "input" };
const currentBranch = { sessionId, messages: [seed, user], sessionInfo: inputBranch };
const progress = { stream: "usage", seq: 1, ts: 10, data: { outputTokens: 1 } };
const delta = (content: string) => ({ state: "delta", message: { role: "assistant", content } });
const capture = { sessionKey, sessionId, queueMode: "interrupt", offlineTarget: "captured" };
const historyTimeout = () => Promise.reject(timedOut("chat.history"));
const nextAck = { status: "started", runId: "next" };
const final = { state: "final", message: savedReply };
const remote = { ...page.items[0]!, state: "queued", queued: true } as const;

async function turn({
  empty = false,
  unbound = false,
  ms = 0,
  status = "started",
  wait = false,
  text = "",
  notify = true,
} = {}) {
  const { host, ...chat } = await live(
    sessionKey,
    { activeLeafEntryId: empty ? null : "start", lifecycleRevision: sessionRow.lifecycleRevision },
    unbound,
  );
  Object.assign(host, { chatRunId: null, chatStream: null });
  const subscription = wait && Promise.withResolvers<{ key: string }>();
  const sends = () => requestCalls(host.request, "chat.send").map(([, params]) => params);
  const send = async () => {
    if (notify) {
      chat.change("send", unbound ? { sessionId: undefined } : {});
    }
    await vi.advanceTimersByTimeAsync(ms);
    expect.soft(chat.reads()).toHaveLength(0);
    return { status, runId };
  };
  const subscribe = subscription ? subscription.promise : { key: sessionKey };
  const handlers = { "sessions.messages.subscribe": subscribe, "chat.send": send };
  host.request.mockImplementation(makeRequestMock({ ...handlers, "chat.history": completed }));
  const ready = syncSelectedSessionMessageSubscription(host);
  let nextId = 0;
  vi.stubGlobal("crypto", { randomUUID: () => (nextId++ ? "next-" + nextId : runId) });
  useFakeClock();
  await handleSendChat(host, user.content);
  expect(sends()).toMatchObject([{ idempotencyKey: runId }]);
  const emit = (event: string, fields?: object) =>
    emitGatewayEvent(host, event, { sessionKey, runId, ...fields });
  const probe = {};
  const current = vi.fn(() => true);
  const observe = () => checkQuietRunHistory(probe, host, host.sessions, current);
  const describe = vi.spyOn(host.sessions, "describe");
  const check = async (elapsed: number, history: number, probes = 0, settle = true) => {
    await vi.advanceTimersByTimeAsync(elapsed);
    await observe();
    await (settle ? chat.settle() : vi.dynamicImportSettled());
    expect([describe.mock.calls.length, chat.reads().length]).toEqual([probes, history]);
  };
  if (text) {
    chat.deliver();
    emit("chat", delta(text));
    expect(host.chatStream).toBe(text);
    await check(0, 0);
  }
  return { host, ...chat, emit, sends, check, current, observe, describe, subscription, ready };
}

it.each([runId, "other"])("checks a 7s ACK at +5s after a lost final: %s", async (lastRunId) => {
  const { host, check, describe } = await turn({ ms: 7_000 });
  describe.mockResolvedValue({ session: { ...idle, lastRunId } });
  await check(4_999, 0);
  const settled = lastRunId === runId;
  await check(1, Number(settled), 1);
  expect(isChatBusy(host)).toBe(!settled);
  expect(host.chatMessages).toMatchObject(settled ? replies : [seed, { role: "user" }]);
});

it.each([false, true])("folds -15 ms and +30 s changes at turn end (peer: %s)", async (peer) => {
  const { host, change, check, emit, reads } = await turn({ ms: 15, text: "Working" });
  expect(host.chatRunId).toBe(runId);
  change("agent.run.started");
  await vi.advanceTimersByTimeAsync(30_000);
  change("send");
  await check(0, 0);
  if (peer) {
    const pendingInputs = { items: [remote], total: 1, queuedCount: 1 };
    host.request.mockResolvedValue({ ...completed, pendingInputs });
    change("agent.input.queued", { sessionId: "other" });
    await vi.dynamicImportSettled();
    expect(reads()).toHaveLength(0);
    change("agent.input.queued");
    change("agent.input.queued");
    emit("chat", delta("Working on it"));
    await vi.dynamicImportSettled();
    expect(reads().map(([, params]) => params)).toMatchObject([
      { sessionKey, limit: 20, maxBytes: 8192 },
    ]);
    expect(buildPendingInputQueueItems(host.chatPendingInputs?.queuedInputs ?? [])).toMatchObject([
      { pendingRunId: remote.runId, serverQueued: true, editable: true },
    ]);
    expect(host.chatStream).toBe("Working on it");
    expect(host.chatMessages).toMatchObject([seed, user]);
    expect(host.chatHistoryCursor?.cursor).toBe("from-start");
  }
  const pendingReads = Number(peer);
  emit("chat", { state: "final", runId: "other", message: seed });
  await check(64, pendingReads);
  emit("chat", final);
  await check(12, pendingReads, 0, false);
  change("agent.input.settled", { ...idle, session: idle, clientRunId: runId });
  await check(52, pendingReads + 1);
  emit("chat", final);
  await check(64, pendingReads + 1);
  expect(host.chatMessages).toMatchObject(replies);
  expect(host.chatPendingInputs?.page.items ?? []).toMatchObject(peer ? [remote] : []);
});

it.each(["refresh", "navigation", "navigation after queue"])(
  "keeps peer input visible across an older response (%s)",
  async (order) => {
    const { host, change, reads } = await turn({ text: "Working" });
    const before = order === "refresh" ? undefined : 21;
    const stale = Promise.withResolvers<unknown>();
    const empty = { sessionId, pendingInputs: { items: [], total: 0, queuedCount: 0 } };
    const pendingInputs = { items: [remote], total: 1, queuedCount: 1 };
    host.request.mockReturnValueOnce(stale.promise).mockResolvedValue({ sessionId, pendingInputs });
    const replacing = order === "navigation after queue";
    if (replacing) {
      change("agent.input.queued");
      await vi.dynamicImportSettled();
      expect(reads()).toHaveLength(1);
      host.request.mockResolvedValueOnce(empty);
    }
    const opening = requestPendingInputPage(
      host,
      before,
      before === undefined ? "refresh" : "navigation",
    );
    if (!replacing) {
      await vi.dynamicImportSettled();
      expect(reads()).toHaveLength(1);
      change("agent.input.queued");
      change("agent.input.queue-status");
      expect(reads()).toHaveLength(1);
    }
    stale.resolve(empty);
    await opening;
    await vi.dynamicImportSettled();
    expect(host.chatPendingInputs?.queuedInputs).toMatchObject([remote]);
    expect(host.chatPendingInputs?.before).toBe(before);
    expect(reads()).toHaveLength(replacing ? 3 : 2);
    expect(reads().at(-1)?.[1]).toMatchObject({ maxBytes: 8192, limit: 20 });
    expect(reads().at(-1)?.[1]).not.toHaveProperty("pendingBefore");
    expect(host.chatStream).toBe("Working");
  },
);

it("keeps a trailing peer queue read after transcript refresh", async () => {
  const { host, change, reads } = await turn({ text: "Working" });
  const queue = Promise.withResolvers<unknown>();
  const history = Promise.withResolvers<unknown>();
  const empty = { items: [], total: 0, queuedCount: 0 };
  host.request
    .mockReturnValueOnce(queue.promise)
    .mockReturnValueOnce(history.promise)
    .mockResolvedValue({ sessionId, pendingInputs: { items: [remote], total: 1, queuedCount: 1 } });
  change("agent.input.queued");
  await vi.dynamicImportSettled();
  expect(reads()).toHaveLength(1);
  const refreshing = loadChatHistory(host, { fresh: true });
  await vi.dynamicImportSettled();
  expect(reads()).toHaveLength(2);
  change("agent.input.queued");
  change("agent.input.queue-status");
  history.resolve({ ...currentBranch, pendingInputs: empty });
  await refreshing;
  queue.resolve({ sessionId, pendingInputs: empty });
  await vi.dynamicImportSettled();
  expect(buildPendingInputQueueItems(host.chatPendingInputs?.queuedInputs ?? [])).toMatchObject([
    { pendingRunId: remote.runId, serverQueued: true, editable: true },
  ]);
  expect(reads()).toHaveLength(3);
  expect(reads().at(-1)?.[1]).toMatchObject({ limit: 20, maxBytes: 8192 });
  expect(host.chatPendingInputs?.before).toBeUndefined();
  expect(host.chatStream).toBe("Working");
  expect(host.chatMessages).toMatchObject([seed, user]);
});

async function pendingInterrupt({
  empty = false,
  snapshot = "",
  text = "Change trains",
  notify = true,
} = {}) {
  const { host, subscription, ...chat } = await turn({ empty, wait: snapshot === "await", notify });
  const held = Promise.withResolvers<unknown>();
  host.request.mockImplementation((method) => (method === "chat.history" ? held.promise : nextAck));
  if (snapshot) {
    chat.deliver();
    expect(host.chatMessages).toMatchObject([seed, user]);
    expect(host.chatHistoryCursor?.cursor).toBe("from-start");
    if (snapshot !== "ordinary delta") {
      await chat.check(90_000, subscription ? 0 : 1, 0, false);
    }
  }
  const queued = () => listStoredChatOutboxes(host).flatMap(({ queue }) => queue);
  host.chatMessage = text;
  const sending = handleSendChat(host, undefined, { followUpMode: "interrupt" });
  await vi.dynamicImportSettled();
  if (subscription) {
    expect(chat.reads()).toHaveLength(0);
    subscription.resolve({ key: sessionKey });
    await vi.dynamicImportSettled();
  }
  expect([await chat.ready, chat.reads().length, chat.sends().length, host.chatMessage]).toEqual([
    true,
    1,
    1,
    "",
  ]);
  const tip = snapshot ? {} : { expectedLeafEntryId: empty ? null : "start" };
  const { id, sendRunId } = queued()[0]!;
  const original = { ...capture, ...tip, id, sendRunId, text, sendAttempts: 0, sendState: "held" };
  const expectDelivery = (leaf: string | null, finished = false, attempts = 1) => {
    if (!leaf) {
      return expect([chat.sends().length, queued()]).toMatchObject([1, [original]]);
    }
    const guard = finished ? { requireIdle: true } : { queueMode: "interrupt" };
    const target = { ...guard, sessionKey, sessionId, expectedSessionId: sessionId, message: text };
    const input = { ...target, idempotencyKey: sendRunId, expectedLeafEntryId: leaf };
    expect(chat.sends()).toMatchObject([{}, ...Array.from({ length: attempts }, () => input)]);
    expect(chat.sends().at(-1)).not.toHaveProperty(finished ? "queueMode" : "requireIdle");
    expect(queued()).toEqual([]);
  };
  expectDelivery(null);
  const retry = () => retryQueuedChatMessage(host, id, { source: "user" });
  return { host, ...chat, held, sending, queued, original, expectDelivery, retry };
}

it.each([false, true])(
  "refreshes after a replacement Interrupt only for a pending notification (pre-ACK: %s)",
  async (notify) => {
    const { host, held, sending, original, ...chat } = await pendingInterrupt({ notify: false });
    const replacement = original.sendRunId;
    const message = { ...savedReply, __openclaw: { id: "end", seq: 3, runId: replacement } };
    const sessionInfo = { ...idle, lastRunId: replacement };
    const pendingInputs = { items: [remote], total: 1, queuedCount: 1 };
    host.request.mockImplementation(
      makeRequestMock({
        "chat.send": async () => {
          if (notify) {
            chat.change("agent.input.queued");
            await vi.dynamicImportSettled();
            expect.soft(chat.reads()[1]?.[1]).toMatchObject({ limit: 20, maxBytes: 8192 });
            expect.soft(host.chatPendingInputs?.queuedInputs).toMatchObject([remote]);
          }
          await vi.advanceTimersByTimeAsync(15);
          expect.soft([host.chatRunId, chat.reads().length]).toEqual([runId, notify ? 2 : 1]);
          return { ...nextAck, runId: replacement };
        },
        "chat.history": { sessionId, messages: [seed, user, message], sessionInfo, pendingInputs },
      }),
    );
    held.resolve(currentBranch);
    expect(await sending).toBe(true);
    chat.expectDelivery("input");
    await vi.advanceTimersByTimeAsync(64);
    expect([host.chatRunId, chat.reads().length]).toEqual([replacement, notify ? 2 : 1]);
    chat.emit("chat", { state: "final", runId: replacement, message });
    await vi.advanceTimersByTimeAsync(64);
    await chat.settle();
    expect(host.chatRunId).toBeNull();
    expect.soft(chat.reads()).toHaveLength(notify ? 3 : 1);
    expect(host.chatPendingInputs?.page.items ?? []).toMatchObject(notify ? [remote] : []);
  },
);

const accepted = ["await", "started"];
const stale = ["delta", "other leaf", "resubscribed", "timeout", "ordinary delta"];
it.each([...accepted, ...stale])("checks a snapshot after live output: %s", async (snapshot) => {
  const { host, held, reads, ...chat } = await pendingInterrupt({ snapshot });
  expect(requestCalls(host.request, "sessions.messages.subscribe")).toHaveLength(1);
  expect(getChatHistoryLoadState(host).phase).toBe("in-flight");
  chat.emit("chat", delta("Live"));
  expect(host.chatStream).toBe("Live");
  if (snapshot === "resubscribed") {
    expect(await syncSelectedSessionMessageSubscription(host)).toBe(true);
  }
  const info = snapshot === "other leaf" ? { ...active, activeLeafEntryId: "side" } : inputBranch;
  const patch = snapshot.endsWith("delta") ? { kind: "delta", messages: [] } : {};
  const result = { ...currentBranch, deltaCursor: "stale", sessionInfo: info, ...patch };
  held.resolve(snapshot === "timeout" ? historyTimeout() : result);
  await chat.settle();
  expect([getChatHistoryLoadState(host).phase, host.chatStream]).toEqual(["committed", "Live"]);
  const valid = accepted.includes(snapshot);
  expect([await chat.sending, reads().length]).toEqual([valid, 1]);
  expect(reads()[0]?.[1]).not.toHaveProperty("cursor");
  expect(host.chatHistoryCursor?.cursor).not.toBe("stale");
  chat.expectDelivery(valid ? "input" : null);
});

it("keeps known redirect commands out of literal Interrupt delivery", async () => {
  const { host, reads, sends } = await turn();
  host.request.mockResolvedValue(nextAck);
  await handleSendChat(host, "/redirect Change trains", { followUpMode: "interrupt" });
  expect(sends()).toMatchObject([{}, { queueMode: "interrupt", message: "Change trains" }]);
  expect(reads()).toHaveLength(0);
});

it.each([
  ["matching", {}],
  ["leaf changed", { chatDisplayedLeafEntryId: "sibling" }],
  ["run changed", { chatRunId: "other" }],
  ["resubscribed", {}],
  ["replacement run", {}],
  ["finished", {}],
  ["slash finished", {}, "/reports/draft.txt is ready"],
  ["bang finished", {}, "!sample"],
  ["refused", null],
] as const)(
  "checks Interrupt again after automatic settings repair: %s",
  async (...[mode, change, text]) => {
    const { host, held, sending, sends, reads, expectDelivery, emit } = await pendingInterrupt({
      text,
    });
    const replace = mode === "resubscribed" || mode === "replacement run";
    const finished = mode.endsWith("finished");
    const repairing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const model = { id: "sample", name: "sample", provider: "openai" };
    const config = { ...inputBranch, model: model.id, modelProvider: model.provider };
    const row = { ...config, cyberAccessProgram: "daybreak_blue" as const };
    const entry = { ...config, cyberAccessProgram: "standard" as const };
    host.sessionsResult = sessionsResult([row], 10);
    host.chatModelCatalog = [{ ...model, availableAccessPrograms: { cyber: ["standard"] } }];
    const repair = async () => {
      expect.soft(sends()).toHaveLength(1);
      if (finished) {
        repairing.resolve();
        await release.promise;
      }
      if (replace) {
        expect.soft(await syncSelectedSessionMessageSubscription(host, { force: true })).toBe(true);
      }
      if (!change) {
        throw gatewayRequestError("INVALID_REQUEST", "Settings rejected");
      }
      Object.assign(host, change);
      return { ok: true, path: "", key: sessionKey, entry };
    };
    host.request.mockImplementation(
      makeRequestMock({
        "sessions.patch": repair,
        "sessions.list": sessionsResult([entry], 11),
        "sessions.messages.subscribe": { key: sessionKey },
        "sessions.messages.unsubscribe": {},
        "chat.history": () => {
          expect.soft(sends()).toHaveLength(1);
          if (finished) {
            return { ...completed, sessionInfo: { ...entry, ...idle, activeLeafEntryId: "end" } };
          }
          return {
            ...currentBranch,
            sessionInfo: mode === "replacement run" ? { ...entry, activeRunIds: ["other"] } : entry,
          };
        },
        "chat.send": nextAck,
      }),
    );
    held.resolve({ ...currentBranch, sessionInfo: row });
    if (finished) {
      await awaitGateBeforeSettlement(
        repairing.promise,
        sending,
        "No automatic settings repair was requested",
      );
      const subscription = chatHistoryRequests(host).subscriptionReady;
      try {
        expect(subscription).toBeDefined();
        expect(reads()).toHaveLength(1);
        expect(host.chatRunId).toBe(runId);
        emit("chat", final);
        expect(host.chatRunId).toBeNull();
        expect(chatHistoryRequests(host).subscriptionReady).toBe(subscription);
        expect(sends()).toHaveLength(1);
      } finally {
        release.resolve();
        await vi.advanceTimersByTimeAsync(64);
      }
    }
    await sending;
    expect(requestCalls(host.request, "sessions.patch")).toHaveLength(1);
    expectDelivery(
      mode === "finished" ? "end" : mode === "matching" || mode === "resubscribed" ? "input" : null,
      finished,
    );
    if (finished && text) {
      expect(host.chatQueue[0]?.sendError).toMatch(/not sent.*retry.*open.*review/i);
    }
    expect(reads()).toHaveLength(finished ? 3 : replace ? 2 : 1);
    expect(reads().at(-1)?.[1]).not.toHaveProperty("cursor");
  },
);

it("rechecks a timed-out Interrupt on Retry without losing the unsent text", async () => {
  const { host, held, sending, queued, retry, reads, expectDelivery } = await pendingInterrupt();
  held.reject(timedOut("chat.history"));
  await vi.advanceTimersByTimeAsync(60_001);
  await sending;
  expectDelivery(null);
  expect(queued()[0]?.sendError).toMatch(/couldn.t verify.*conversation.*retry/i);
  const before = reads().length;
  host.request.mockResolvedValueOnce(currentBranch);
  const verifying = Promise.all([loadChatHistory(host, { snapshot: {} }), retry(), retry()]);
  expectDelivery(null);
  await verifying;
  expect([Boolean(host.chatQueuedEdit), reads().length]).toEqual([false, before + 1]);
  expectDelivery("input");
});

it("saves an unverified Interrupt as a draft during provider review", async () => {
  const { host, held, sending, original, reads, sends, retry } = await pendingInterrupt();
  held.reject(timedOut("chat.history"));
  await vi.advanceTimersByTimeAsync(60_001);
  await sending;
  expect(host.chatQueue[0]?.sendError).toMatch(/couldn.t verify.*conversation.*retry/i);
  const before = reads().length;
  const providerReview = { id: "review", runId, canContinue: true, explanation: "Stopped" };
  host.sessionsResult = sessionsResult([{ ...idle, providerReview }], 10);
  await retry();
  expect(host.chatQueuedEdit).toBeFalsy();
  host.editQueuedChatMessage(original.id);
  host.updateQueuedChatMessageEdit("Edited during review");
  host.submitQueuedChatMessageEdit();
  expect(host.chatError || host.chatQueuedEdit).toBeNull();
  host.sessionsResult = sessionsResult([idle], 11);
  await retry();
  expect(host.chatQueuedEdit).toMatchObject({ draftText: "Edited during review" });
  expect([sends().length, reads().length]).toEqual([1, before]);
});

it.each(["same pane", "another pane"] as const)(
  "does not send an unchanged saved Interrupt when verification finishes in %s",
  async (editingPane) => {
    const { host, held, sending, original, queued, reads, sends, retry } = await pendingInterrupt();
    const owner = chatOutboxOwner(host);
    onTestFinished(owner.subscribe(host));
    const editor =
      editingPane === "same pane"
        ? host
        : makeChatPageHost({
            requestHandlers: {},
            client: host.client,
            sessionKey: host.sessionKey,
            currentSessionId: host.currentSessionId,
          });
    if (editor !== host) {
      expect(chatOutboxOwner(editor)).toBe(owner);
      onTestFinished(owner.subscribe(editor));
    }
    const providerReview = { id: "review", runId, canContinue: true, explanation: "Stopped" };
    host.sessionsResult = sessionsResult([{ ...idle, providerReview }], 10);
    editor.sessionsResult = sessionsResult([{ ...idle, providerReview }], 10);
    expect(chatHistoryRequests(host).interruptRetries.has(original.id)).toBe(true);
    editor.editQueuedChatMessage(original.id);
    expect(editor.chatQueuedEdit).toMatchObject({ id: original.id, draftText: original.text });
    editor.submitQueuedChatMessageEdit();
    expect(editor.chatError || editor.chatQueuedEdit).toBeNull();
    host.sessionsResult = sessionsResult([idle], 11);
    editor.sessionsResult = sessionsResult([idle], 11);
    held.resolve(currentBranch);
    await sending;
    expect(sends()).toHaveLength(1);
    expect(queued()).toMatchObject([{ ...original }]);
    expect(queued()[0]?.sendError).toBe("Not sent. Choose Retry to open this draft for review.");
    const before = reads().length;
    await retry();
    expect(host.chatQueuedEdit).toMatchObject({ id: original.id, draftText: original.text });
    expect([sends().length, reads().length]).toEqual([1, before]);
  },
);

it.each(["same pane", "another pane"] as const)(
  "does not send an unchanged saved Interrupt after Retry verifies in %s",
  async (editingPane) => {
    const { host, held, sending, original, queued, sends, retry } = await pendingInterrupt();
    held.reject(timedOut("chat.history"));
    await vi.advanceTimersByTimeAsync(60_001);
    await sending;
    const owner = chatOutboxOwner(host);
    onTestFinished(owner.subscribe(host));
    const editor =
      editingPane === "same pane"
        ? host
        : makeChatPageHost({
            requestHandlers: {},
            client: host.client,
            sessionKey: host.sessionKey,
            currentSessionId: host.currentSessionId,
          });
    if (editor !== host) {
      expect(chatOutboxOwner(editor)).toBe(owner);
      onTestFinished(owner.subscribe(editor));
    }
    const repairing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const model = { id: "sample", name: "sample", provider: "openai" };
    const config = { ...inputBranch, model: model.id, modelProvider: model.provider };
    const row = { ...config, cyberAccessProgram: "daybreak_blue" as const };
    const entry = { ...config, cyberAccessProgram: "standard" as const };
    host.sessionsResult = sessionsResult([row], 10);
    host.chatModelCatalog = [{ ...model, availableAccessPrograms: { cyber: ["standard"] } }];
    host.request.mockImplementation(
      makeRequestMock({
        "sessions.patch": async () => {
          repairing.resolve();
          await release.promise;
          return { ok: true, path: "", key: sessionKey, entry };
        },
        "sessions.list": sessionsResult([entry], 11),
        "chat.history": { ...currentBranch, sessionInfo: row },
        "chat.send": nextAck,
      }),
    );
    const retrying = retry();
    try {
      await awaitGateBeforeSettlement(repairing.promise, retrying, "Settings repair did not start");
      expect(chatHistoryRequests(host).interruptRetries.get(original.id) ?? null).toBeNull();
      const providerReview = { id: "review", runId, canContinue: true, explanation: "Stopped" };
      host.sessionsResult = sessionsResult([{ ...row, providerReview }], 12);
      editor.sessionsResult = sessionsResult([{ ...row, providerReview }], 12);
      editor.editQueuedChatMessage(original.id);
      expect(editor.chatQueuedEdit).toMatchObject({ id: original.id, draftText: original.text });
      editor.submitQueuedChatMessageEdit();
      expect(editor.chatError || editor.chatQueuedEdit).toBeNull();
      host.sessionsResult = sessionsResult([row], 13);
      editor.sessionsResult = sessionsResult([row], 13);
    } finally {
      release.resolve();
      await retrying;
    }
    expect(sends()).toHaveLength(1);
    expect(queued()).toMatchObject([
      { ...original, sendError: "Not sent. Choose Retry to open this draft for review." },
    ]);
  },
);

it("keeps another pending Interrupt retryable after saving a different draft", async () => {
  const { host, held, sending, original, queued, sends } = await pendingInterrupt();
  held.reject(timedOut("chat.history"));
  await vi.advanceTimersByTimeAsync(60_001);
  await sending;
  expect(chatHistoryRequests(host).interruptRetries.get(original.id)).toBeTruthy();
  const later = Promise.withResolvers<unknown>();
  host.request.mockImplementation((method) =>
    method === "chat.history" ? later.promise : nextAck,
  );
  host.chatMessage = "Second Interrupt draft";
  const secondSending = handleSendChat(host, undefined, { followUpMode: "interrupt" });
  await vi.dynamicImportSettled();
  const second = queued().find((item) => item.text === "Second Interrupt draft");
  expect(second).toBeDefined();
  expect(chatHistoryRequests(host).interruptRetries.has(second!.id)).toBe(true);
  const providerReview = { id: "review", runId, canContinue: true, explanation: "Stopped" };
  host.sessionsResult = sessionsResult([{ ...idle, providerReview }], 10);
  host.editQueuedChatMessage(original.id);
  expect(host.chatQueuedEdit?.id).toBe(original.id);
  host.submitQueuedChatMessageEdit();
  expect(host.chatError || host.chatQueuedEdit).toBeNull();
  later.resolve(currentBranch);
  await secondSending;
  expect(chatHistoryRequests(host).interruptRetries.has(second!.id)).toBe(false);
  host.sessionsResult = sessionsResult([idle], 11);
  await retryQueuedChatMessage(host, second!.id, { source: "user" });
  expect(host.chatQueuedEdit).toMatchObject({ id: second!.id, draftText: second!.text });
  expect(sends()).toHaveLength(1);
});

it("keeps a recorded Interrupt local when its destination changes at admission", async () => {
  const { host, sends } = await turn({ text: "N" });
  vi.useRealTimers();
  const recordingTarget = {
    runId: "11111111-1111-4111-8111-111111111111",
    sessionId,
    leaf: "input",
  };
  host.chatAttachments = [
    {
      id: "clip",
      recordedAudio: true,
      recordingRevision: "destination",
      recordingTarget,
      fileName: "mic.wav",
      mimeType: "audio/wav",
      dataUrl:
        "data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAIlYAAESsAAACABAAZGF0YQIAAAAAAA==",
    },
  ];
  host.request.mockImplementation(
    makeRequestMock({
      "chat.history": currentBranch,
      "chat.send": () => {
        throw gatewayRequestError("INVALID_REQUEST", "Refused", {
          details: { reason: "active-leaf-changed" },
        });
      },
    }),
  );
  await handleSendChat(host, undefined, { followUpMode: "interrupt" });
  await vi.dynamicImportSettled();
  expect(sends()).toMatchObject([
    {},
    { idempotencyKey: recordingTarget.runId, queueMode: "interrupt" },
  ]);
  const [saved] = listStoredChatOutboxes(host).flatMap(({ queue }) => queue);
  expect(saved).toMatchObject({
    savedRecording: "local",
    sendRunId: recordingTarget.runId,
    sendState: "failed",
    attachments: [{ recordedAudio: true }],
  });
  expect(
    outboxPayloadMatchesOwner({ ...host, settings: { gatewayUrl: "https://other.test" } }, saved!),
  ).toBe(false);
  await retryQueuedChatMessage(host, saved!.id, { source: "user" });
  expect(sends()).toHaveLength(2);
});

const literal = "/reports/draft.txt is ready";
const otherReply = { ...savedReply, __openclaw: { id: "sibling", seq: 4, runId: "other" } };
const partial = {
  role: "assistant",
  content: "Checking",
  __openclaw: { id: "step", seq: 3, runId },
};
const toolStep = {
  ...partial,
  content: [{ type: "toolCall", id: "check", name: "read", arguments: {} }],
  stopReason: "toolUse",
};
const commentary = {
  ...partial,
  openclawStreamFallback: { source: "segment", itemId: "update", runId },
  stopReason: "stop",
};
const mixedStep = {
  ...toolStep,
  content: [{ type: "text", text: "Checking" }, ...toolStep.content],
  stopReason: "stop",
};
const laterIdle = { ...idle, lastRunId: "other", activeLeafEntryId: "sibling" };
const answered = [seed, user, { ...savedReply, stopReason: "stop" }, otherReply];
it.each([
  ["active", active, [seed, user], "input", "input"],
  ["first message", active, [user], "input", "input"],
  ["replacement", { ...active, sessionId: "replacement" }, [seed, user], "input", null],
  ["another run", { ...active, activeRunIds: ["other"] }, [seed, user], "input", null],
  ["appended", idle, [...replies, otherReply], "sibling", "end"],
  ["tool only", idle, [seed, user, toolStep], "step", null],
  ["commentary only", idle, [seed, user, commentary], "step", null],
  ["unconfirmed text", laterIdle, [seed, user, partial, otherReply], "sibling", null],
  ["mixed tool", idle, [seed, user, mixedStep], "step", null],
  ["silent", { ...idle, silentReplyRunId: runId }, [seed, user, partial], "step", null],
  ["terminal append", laterIdle, answered, "sibling", "end"],
  ["literal active", active, [seed, user], "input", "input", literal],
  ["literal settled", idle, replies, "end", null, literal],
  ["bang settled", idle, replies, "end", null, "!sample"],
  ["emphasis", idle, replies, "end", "end", "!! Wonderful"],
  ["literal replacement", { ...idle, sessionId: "replacement" }, replies, "end", null, literal],
  ["literal sibling", idle, [otherReply], "sibling", null, literal],
  ["sibling", idle, [otherReply], "sibling", null],
  ["shared input", idle, [seed, user, otherReply], "sibling", null],
  ["shared answer", idle, [...replies, otherReply], "sibling", null],
  [
    "unannounced switch",
    { ...idle, lifecycleRevision: "other-branch" },
    [...replies, otherReply],
    "sibling",
    null,
  ],
  ["missing branch proof", { ...idle, lifecycleRevision: undefined }, answered, "sibling", null],
  ["active sibling", active, [seed, user, otherReply], "sibling", null],
  ["unidentified", { ...active, activeRunIds: [] }, [seed, user], "input", null],
] as const)("keeps Interrupt on its branch: %s", async (...[mode, info, rows, leaf, to, text]) => {
  const { host, ...chat } = await pendingInterrupt({ empty: mode === "first message", text });
  const draft = mode === "sibling" ? "Next draft" : "";
  host.chatMessage = draft;
  const sessionInfo = { ...info, activeLeafEntryId: leaf };
  if (
    mode === "shared answer" ||
    mode === "unannounced switch" ||
    mode === "missing branch proof"
  ) {
    chat.emit("chat", final);
    if (mode === "shared answer") {
      chat.change("branch-switch", { ...sessionInfo, session: sessionInfo });
    }
  }
  chat.held.resolve({ sessionId: info.sessionId, sessionInfo, messages: rows });
  expect([await chat.sending, host.chatMessage]).toEqual([Boolean(to), draft]);
  chat.expectDelivery(to, !info.hasActiveRun);
  if (mode.endsWith("settled")) {
    expect(host.chatQueue[0]?.sendError).toMatch(/not sent.*retry.*open.*review/i);
    await chat.retry();
    expect(host.chatQueuedEdit).toMatchObject({ id: chat.original.id, draftText: text });
    chat.expectDelivery(null);
    host.updateQueuedChatMessageEdit("Edited draft");
    host.submitQueuedChatMessageEdit();
    await handleSendChat(host, "Send this now");
    expect(chat.sends()).toMatchObject([{}, { message: "Send this now" }]);
    expect(chat.queued()).toMatchObject([{ ...chat.original, text: "Edited draft" }]);
    await chat.retry();
    expect(host.chatQueuedEdit?.draftText).toBe("Edited draft");
  } else if (!to) {
    const reason = mode === "unidentified" ? /verify/i : /conversation changed/i;
    expect(host.chatQueue[0]?.sendError).toMatch(reason);
  }
});

it.each(["original", "sibling"])(
  "rechecks the %s branch when a reply finishes while an Interrupt image loads",
  async (branch) => {
    const { host, emit, reads, sends } = await turn({ notify: false });
    vi.useRealTimers();
    const { attachments, dataUrls } = createDeliveryAttachmentBatch();
    host.chatAttachments = attachments.slice(0, 1);
    const message = "Use this map";
    host.chatMessage = message;
    const sibling = branch === "sibling";
    const sessionInfo = sibling ? { ...laterIdle, lifecycleRevision: "sibling" } : idle;
    const history = vi
      .fn()
      .mockResolvedValueOnce(currentBranch)
      .mockResolvedValue({
        sessionId,
        sessionInfo,
        messages: sibling ? answered : replies,
      });
    host.request.mockImplementation(
      makeRequestMock({ "chat.history": history, "chat.send": nextAck }),
    );
    const queued = () => listStoredChatOutboxes(host).flatMap(({ queue }) => queue);
    const read = payloadRead.readOutboxPayload;
    let deliveryId: string | undefined;
    const loading = vi.spyOn(payloadRead, "readOutboxPayload").mockImplementationOnce((...args) => {
      const pending = read(...args);
      deliveryId = queued()[0]?.sendRunId;
      emit("chat", final);
      return pending;
    });
    await handleSendChat(host, undefined, { followUpMode: "interrupt" });
    expect(loading).toHaveBeenCalledOnce();
    expect(deliveryId).toBeTruthy();
    expect(reads()).toHaveLength(2);
    expect(reads()[1]?.[1]).not.toHaveProperty("cursor");
    if (sibling) {
      expect(sends()).toHaveLength(1);
      expect(queued()).toMatchObject([
        {
          ...capture,
          sendRunId: deliveryId,
          sendState: "held",
          sendAttempts: 0,
          text: message,
          attachments: [{ mimeType: "image/png" }],
        },
      ]);
      return;
    }
    expect(sends()).toMatchObject([
      {},
      {
        message,
        idempotencyKey: deliveryId,
        expectedSessionId: sessionId,
        expectedLeafEntryId: "end",
        requireIdle: true,
        attachments: [{ mimeType: "image/png", content: dataUrls[0]!.split(",")[1] }],
      },
    ]);
    expect(sends()[1]).not.toHaveProperty("queueMode");
    expect(queued()).toEqual([]);
  },
);

async function firstTurn() {
  const host = makeChatPageHost({
    sessionKey,
    currentSessionId: null,
    requestHandlers: {
      "chat.send": { status: "started", runId },
      "chat.history": { messages: [] },
    },
  });
  await handleSendChat(host, user.content);
  expect(host.chatRunId).toBe(runId);
  return host;
}

it("refreshes peer input queued during first-turn binding", async () => {
  const { host, change, ready, reads, settle } = await turn({ unbound: true });
  await ready;
  const binding = Promise.withResolvers<unknown>();
  const pendingInputs = { items: [remote], total: 1, queuedCount: 1 };
  host.request.mockReturnValueOnce(binding.promise).mockResolvedValue({ sessionId, pendingInputs });
  change("agent.run.started");
  await vi.dynamicImportSettled();
  expect(reads()).toHaveLength(1);
  change("agent.input.queued", { sessionId: undefined, activeRunIds: undefined });
  change("agent.input.queue-status");
  expect(reads()).toHaveLength(1);
  binding.resolve({ ...currentBranch, pendingInputs: { items: [], total: 0, queuedCount: 0 } });
  await settle();
  await vi.dynamicImportSettled();
  expect(host.chatPendingInputs?.queuedInputs).toMatchObject([remote]);
  expect(reads()).toHaveLength(2);
  expect(reads()[1]?.[1]).toMatchObject({ sessionKey, limit: 20, maxBytes: 8192 });
  expect(host.chatRunId).toBe(runId);
});

it.each(["ordinary", "projected", "full"])(
  "binds the first reply after an overlapping history read before allowing Interrupt (%s)",
  async (overlap) => {
    const { host, change, deliver, settle, reads, sends, ready } = await turn({ unbound: true });
    await ready;
    const olderRead = Promise.withResolvers<unknown>();
    const started = Promise.withResolvers<void>();
    const read = vi
      .fn()
      .mockResolvedValue(currentBranch)
      .mockImplementationOnce(() => {
        started.resolve();
        return olderRead.promise;
      });
    host.request.mockImplementation(
      makeRequestMock({ "chat.history": read, "chat.send": nextAck }),
    );
    const earlier = loadChatHistory(host, {
      deferBranches: true,
      snapshot: overlap === "full" ? {} : undefined,
    });
    await awaitGateBeforeSettlement(started.promise, earlier, "Earlier history did not start");
    if (overlap !== "projected") {
      change("agent.run.started");
    }
    olderRead.resolve({
      ...currentBranch,
      sessionInfo: { ...running, activeLeafEntryId: "input" },
      pendingInputs: { items: [], total: 0, queuedCount: 0 },
      deltaCursor: "through-input",
    });
    await earlier;
    if (overlap === "projected") {
      deliver();
      change("agent.run.started");
    }
    await settle();
    expect(reads()).toHaveLength(2);
    expect(reads().at(-1)?.[1]).not.toHaveProperty("cursor");
    host.chatMessage = "Another correction";
    await handleSendChat(host, undefined, { followUpMode: "interrupt" });
    expect(sends()).toMatchObject([
      {},
      { queueMode: "interrupt", expectedSessionId: sessionId, expectedLeafEntryId: "input" },
    ]);
  },
);

it.each(["first history", "first notification", "active Interrupt", "settled Interrupt"])(
  "verifies the next Interrupt against the local run after %s",
  async (source) => {
    let host: ReturnType<typeof makeChatPageHost>;
    let target = runId;
    if (source === "first history" || source === "first notification") {
      host = await firstTurn();
      expect(host.currentSessionId).toBeNull();
      host.request.mockClear().mockResolvedValue(currentBranch);
      if (source === "first notification") {
        const change = (reason: string) =>
          handlePageGatewayEvent(host, {
            type: "event",
            event: "sessions.changed",
            payload: { ...active, sessionKey, reason },
          });
        change("send");
        change("agent.run.started");
        await vi.dynamicImportSettled();
        emitGatewayEvent(host, "chat", { sessionKey, runId, ...delta("Still working") });
        change("send");
        await vi.dynamicImportSettled();
        expect(requestCalls(host.request, "chat.history")).toHaveLength(1);
        expect(host.chatStream).toBe("Still working");
      } else {
        await loadChatHistory(host, { fresh: true, deferBranches: true });
      }
    } else {
      const chat = await pendingInterrupt();
      host = chat.host;
      const finished = source === "settled Interrupt";
      const key = chat.original.sendRunId;
      if (!key) {
        throw new Error("Missing Interrupt delivery ID");
      }
      target = key;
      host.request.mockResolvedValue({ ...nextAck, runId: target });
      chat.held.resolve(
        finished
          ? { ...completed, sessionInfo: { ...idle, activeLeafEntryId: "end" } }
          : currentBranch,
      );
      expect(await chat.sending).toBe(true);
      chat.expectDelivery(finished ? "end" : "input", finished);
    }
    expect(host).toMatchObject({ currentSessionId: sessionId, chatRunId: target });
    const sent = vi.fn().mockResolvedValue({ ...nextAck, runId: "correction" });
    const snapshot = Promise.withResolvers<unknown>();
    const read = vi.fn().mockReturnValue(snapshot.promise);
    host.request.mockImplementation(makeRequestMock({ "chat.send": sent, "chat.history": read }));
    host.chatMessage = "Another correction";
    const sending = handleSendChat(host, undefined, { followUpMode: "interrupt" });
    await vi.dynamicImportSettled();
    const leaf = target === runId ? "input" : "replacement-input";
    const input = {
      ...user,
      __openclaw: { id: leaf, seq: 2, idempotencyKey: target + ":user" },
    };
    try {
      expect(sent).not.toHaveBeenCalled();
      expect(read).toHaveBeenCalledOnce();
      expect(listStoredChatOutboxes(host).flatMap(({ queue }) => queue)).toMatchObject([
        { ...capture, text: "Another correction", sendState: "held", sendAttempts: 0 },
      ]);
    } finally {
      snapshot.resolve({
        sessionId,
        messages: [seed, input],
        sessionInfo: { ...active, activeRunIds: [target], activeLeafEntryId: leaf },
      });
      await sending;
    }
    expect(sent).toHaveBeenCalledOnce();
    expect(sent.mock.calls[0]?.[0]).toMatchObject({
      sessionId,
      expectedSessionId: sessionId,
      expectedLeafEntryId: leaf,
      queueMode: "interrupt",
    });
  },
);

it.each(["notified", "unannounced", "unconfirmed"])(
  "keeps the Interrupt in the composer until the first turn has a verified session: %s",
  async (source) => {
    const host = await firstTurn();
    if (source === "notified") {
      handlePageGatewayEvent(host, {
        type: "event",
        event: "sessions.changed",
        payload: { sessionKey, reason: "send", hasActiveRun: true, activeRunIds: [runId] },
      });
    }
    if (source === "unconfirmed") {
      host.request.mockResolvedValue({ ...currentBranch, sessionInfo: running });
      await loadChatHistory(host, { fresh: true, deferBranches: true });
      expect(host).toMatchObject({ currentSessionId: sessionId, chatRunId: runId });
    } else {
      expect(host.currentSessionId).toBeNull();
      expect(chatHistoryRequests(host).localTurn?.deferred).toBe(source === "notified");
    }
    const file = {
      id: "note",
      mimeType: "text/plain",
      fileName: "note.txt",
      dataUrl: "data:text/plain;base64,SGk=",
    };
    host.chatMessage = "Keep this correction";
    host.chatAttachments = [file];
    await handleSendChat(host, undefined, { followUpMode: "interrupt" });
    expect(host.chatMessage).toBe("Keep this correction");
    expect(host.chatAttachments).toEqual([file]);
    expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
    expect(listStoredChatOutboxes(host)).toEqual([]);
  },
);

it.each(["timeout", "paused wake"])(
  "releases later sends while an unsent Interrupt waits for manual Retry: %s",
  async (mode) => {
    const paused = mode === "paused wake";
    const { host, held, sending, sends, queued, emit, change, original, settle } = paused
      ? await temporarilyRefusedInterrupt()
      : await pendingInterrupt();
    if (paused) {
      const outbox = listStoredChatOutboxes(host)[0]!;
      expect(chatOutboxHead(host, outbox.queue, () => true, outbox)?.id).toBe(original.id);
      host.gatewayWorkPaused = true;
      await vi.advanceTimersByTimeAsync(250);
      host.gatewayWorkPaused = false;
    } else {
      held.reject(timedOut("chat.history"));
      await vi.advanceTimersByTimeAsync(60_001);
      await sending;
    }
    expect(queued()).toMatchObject([original]);
    host.request.mockImplementation(
      makeRequestMock({ "chat.history": completed, "chat.send": nextAck }),
    );
    emit("chat", final);
    change("agent.input.settled", { ...idle, session: idle, clientRunId: runId });
    await vi.advanceTimersByTimeAsync(64);
    await settle();
    expect(host.chatRunId).toBeNull();
    const message = "Later message";
    await handleSendChat(host, message);
    expect(sends()).toMatchObject(
      paused ? [{}, { idempotencyKey: original.sendRunId }, { message }] : [{}, { message }],
    );
    expect(queued()).toMatchObject([original]);
    expect(chatHistoryRequests(host).interruptRetries.get(original.id)).toMatchObject({ runId });
  },
);

it("keeps a later send behind an Interrupt being verified", async () => {
  const { host, held, sending, queued, sends, emit, change, original } = await pendingInterrupt();
  emit("chat", final);
  change("agent.input.settled", { ...idle, session: idle, clientRunId: runId });
  const outbox = listStoredChatOutboxes(host)[0]!;
  expect(chatOutboxHead(host, outbox.queue, () => true, outbox)?.id).toBe(original.id);
  const later = handleSendChat(host, "Later while verifying");
  await vi.dynamicImportSettled();
  expect(sends()).toHaveLength(1);
  expect(queued().map((item) => item.text)).toEqual(["Change trains", "Later while verifying"]);
  held.resolve(completed);
  await Promise.all([sending, later]);
});

it.each(["full", "delta"])(
  "rechecks the settled answer if the final arrives during verification: %s",
  async (kind) => {
    const { host, emit, held, sending, expectDelivery, reads } = await pendingInterrupt();
    const history = kind === "full" ? completed : { ...completed, kind };
    host.request.mockImplementation(
      makeRequestMock({ "chat.history": history, "chat.send": nextAck }),
    );
    emit("chat", final);
    await vi.advanceTimersByTimeAsync(64);
    held.resolve(currentBranch);
    await sending;
    await vi.dynamicImportSettled();
    expect(reads()).toHaveLength(2);
    expect(reads()[1]?.[1]).not.toHaveProperty("cursor");
    expectDelivery(kind === "full" ? "end" : null, true);
  },
);

const fromSeed = ["start", "sibling", "replacement"].map((leaf) => ({ leaf, empty: false }));
const fromEmpty = [null, "sibling"].map((leaf) => ({ leaf, empty: true }));
it.each([...fromSeed, ...fromEmpty])("returns to $leaf (empty=$empty)", async ({ empty, leaf }) => {
  const { host, held, sending, original, ...chat } = await pendingInterrupt({ empty });
  const other = { sessionKey: "agent:main:other", currentSessionId: "other", chatRunId: null };
  Object.assign(host, { ...other, chatMessage: "New draft", chatQueue: [] });
  held.resolve(completed);
  expect(await sending).toBe(true);
  await resumeStoredChatOutboxes(host);
  await resumeStoredChatOutboxes(host);
  expect(host.chatMessage).toBe("New draft");
  chat.expectDelivery(null);
  const target = leaf === "replacement" ? leaf : sessionId;
  Object.assign(host, { sessionKey, currentSessionId: target });
  const sessionInfo = { ...idle, sessionId: target, activeLeafEntryId: leaf };
  host.request.mockResolvedValue({ ...completed, sessionId: target, sessionInfo });
  await loadChatHistory(host, { fresh: true });
  chatOutboxOwner(host).syncHost(host);
  const row = host.chatQueue[0]!;
  expect(row).toMatchObject(original);
  expect(isMovableChatQueueItem(row) || shouldRenderQueuedSendInThread(row)).toBe(false);
  const later = leaf === "start";
  if (later) {
    expect(row.sendError).toBeUndefined();
    host.request.mockImplementation(makeRequestMock({ "chat.send": nextAck }));
    await handleSendChat(host, "Later message");
    expect(chat.sends()).toMatchObject([{}, { sessionKey, message: "Later message" }]);
    expect(chat.queued()).toMatchObject([original]);
  }
  const attachments = [{ id: "map", mimeType: "image/png", dataUrl: "data:image/png;base64,aQ==" }];
  updateQueuedMessage(host, row.id, (item) => ({ ...item, attachments }));
  await chat.retry();
  const text = empty ? "/help deploy" : "Correction";
  host.updateQueuedChatMessageEdit(text);
  host.uploadConfig!.current.uploadsEnabled = false;
  host.submitQueuedChatMessageEdit();
  expect(host.chatError || host.chatQueuedEdit).toBeNull();
  expect(chat.sends()).toHaveLength(later ? 2 : 1);
  expect(chat.queued()).toMatchObject([{ ...original, text, attachments }]);
});

async function temporarilyRefusedInterrupt() {
  const chat = await pendingInterrupt();
  const refusal = gatewayRequestError("UNAVAILABLE", "Chat history is rebuilding.", {
    details: { method: "chat.send" },
    retryable: true,
    retryAfterMs: 250,
  });
  const send = vi.fn().mockRejectedValueOnce(refusal).mockResolvedValue(nextAck);
  const history = vi.fn().mockResolvedValue(completed);
  chat.host.request.mockImplementation(
    makeRequestMock({ "chat.send": send, "chat.history": history }),
  );
  chat.held.resolve(currentBranch);
  await chat.sending;
  return { ...chat, history, refusal, send };
}

it("rechecks the first refused Interrupt on schedule after a second Interrupt", async () => {
  const { host, history, original, queued, reads, sends, refusal, send } =
    await temporarilyRefusedInterrupt();
  history.mockResolvedValue(currentBranch);
  send.mockRejectedValueOnce(refusal);
  await vi.advanceTimersByTimeAsync(100);
  const message = "Change platforms";
  host.chatMessage = message;
  await handleSendChat(host, undefined, { followUpMode: "interrupt" });
  await vi.advanceTimersByTimeAsync(149);
  const before = reads().length;
  await vi.advanceTimersByTimeAsync(1);
  await vi.dynamicImportSettled();
  expect([before, reads().length, sends().slice(2)]).toMatchObject([
    2,
    3,
    [
      { message, queueMode: "interrupt" },
      { idempotencyKey: original.sendRunId, expectedLeafEntryId: "input" },
    ],
  ]);
  const replacement = { ...inputBranch, activeRunIds: [nextAck.runId] };
  history.mockResolvedValue({ ...currentBranch, sessionInfo: replacement });
  await vi.advanceTimersByTimeAsync(100);
  await vi.dynamicImportSettled();
  expect([reads().length, sends().length, queued()]).toMatchObject([
    4,
    4,
    [{ text: message, sendState: "held", sendAttempts: 0 }],
  ]);
});

it("recovers a temporarily refused Interrupt after verification times out", async () => {
  const { history, original, queued, reads, sends } = await temporarilyRefusedInterrupt();
  history.mockImplementation(historyTimeout);
  await vi.advanceTimersByTimeAsync(250 + 60_001);
  expect([sends().length, queued()]).toMatchObject([2, [original]]);
  const before = reads().length;
  history.mockResolvedValue(completed);
  await vi.advanceTimersByTimeAsync(1_000);
  await vi.dynamicImportSettled();
  const target = { idempotencyKey: original.sendRunId, expectedSessionId: sessionId };
  expect([reads().length - before, sends().slice(2), queued()]).toMatchObject([
    1,
    [{ ...target, requireIdle: true, expectedLeafEntryId: "end" }],
    [],
  ]);
});

it("reverifies a temporarily refused Interrupt before the delayed retry", async () => {
  const { original, reads, sends } = await temporarilyRefusedInterrupt();
  await vi.advanceTimersByTimeAsync(249);
  const before = [reads().length, sends().length];
  await vi.advanceTimersByTimeAsync(1);
  await vi.dynamicImportSettled();
  const target = { idempotencyKey: original.sendRunId, expectedSessionId: sessionId };
  expect([before, reads().length, sends().slice(1)]).toMatchObject([
    [1, 2],
    2,
    [
      { ...target, queueMode: "interrupt", expectedLeafEntryId: "input" },
      { ...target, requireIdle: true, expectedLeafEntryId: "end" },
    ],
  ]);
});

const receipts = [
  "model",
  "refused",
  "found",
  "missing",
  "row 51",
  "row 51 refresh",
  "missing receipt before any session change",
  "quiet found",
  "quiet missing",
  "quiet late found",
];
const withoutReply = new Map<string, unknown[]>([
  ["busy no reply", []],
  ["busy no reply timer", []],
  ["busy no reply tool", [toolStep]],
  ["busy no reply commentary", [commentary]],
  ["busy no reply same entry", [{ ...commentary, __openclaw: { id: "end", seq: 3, runId } }]],
  ["busy no reply partial", [partial]],
]);
const deliveries = [
  "busy",
  "busy switched",
  "busy timer",
  "busy timeout",
  "busy refresh",
  "busy again",
  ...withoutReply.keys(),
  ...receipts,
];
it.each(deliveries)("checks only the original Interrupt delivery: %s", async (mode) => {
  const { host, held, sending, original, ...chat } = await pendingInterrupt({
    notify: mode !== "missing receipt before any session change",
  });
  const busy = mode.startsWith("busy");
  const model = mode === "model";
  const attempted = !busy && !model && mode !== "refused";
  const details = { reason: busy ? "chat-session-busy" : "active-leaf-changed" };
  const code = busy ? "UNAVAILABLE" : "INVALID_REQUEST";
  const refusal = gatewayRequestError(code, "Refused", { details, retryable: busy });
  const reject = () => {
    expect.soft(chat.queued()).toMatchObject([{ ...original, sendAttempts: 1 }]);
    throw attempted ? timedOut("chat.send") : refusal;
  };
  const kept = { ...original, sendAttempts: Number(attempted) };
  const send = vi.fn().mockImplementationOnce(reject).mockResolvedValue(nextAck);
  const newer = { ...currentBranch, sessionInfo: { ...active, activeRunIds: ["other"] } };
  const later = laterIdle;
  const settled = { sessionId, messages: [...replies, otherReply], sessionInfo: later };
  const read = vi.fn().mockResolvedValueOnce(newer).mockResolvedValue(settled);
  host.request.mockImplementation(makeRequestMock({ "chat.send": send, "chat.history": read }));
  if (model) {
    updateQueuedMessage(host, original.id, (item) => ({ ...item, sendState: "waiting-model" }));
    kept.sendState = "failed";
  }
  held.resolve(attempted ? currentBranch : completed);
  expect(await sending).toBe(mode !== "refused");
  await vi.dynamicImportSettled();
  const { id, sendRunId } = original;
  expect(chat.sends()).toMatchObject(model ? [{}] : [{}, { sessionId, idempotencyKey: sendRunId }]);
  if (busy) {
    expect(chat.queued()).toMatchObject([original]);
    host.chatRunId = "other";
    if (mode === "busy refresh") {
      const verifying = Promise.withResolvers<unknown>();
      read
        .mockReset()
        .mockReturnValueOnce(verifying.promise)
        .mockResolvedValueOnce(newer)
        .mockResolvedValue(settled);
      const retrying = chat.retry();
      await vi.dynamicImportSettled();
      expect(read).toHaveBeenCalledOnce();
      const refresh = loadChatHistory(host, { deferBranches: true, fresh: true });
      verifying.resolve(newer);
      await Promise.all([retrying, refresh]);
      expect([read.mock.calls.length, chat.sends().length]).toEqual([2, 2]);
      await vi.advanceTimersByTimeAsync(500);
      expect(read).toHaveBeenCalledTimes(3);
      expect(read.mock.calls[2]?.[0]).not.toHaveProperty("cursor");
      return chat.expectDelivery("end", true, 2);
    }
    await chat.retry();
    expect(chat.sends()).toHaveLength(2);
    const wake = (key = sessionKey) => {
      const payload = { ...later, key, sessionKey: key };
      return resumeStoredChatOutboxes(host, { type: "event", event: "sessions.changed", payload });
    };
    await wake("agent:main:unrelated");
    expect(read).toHaveBeenCalledOnce();
    const steps = withoutReply.get(mode);
    if (steps) {
      read.mockResolvedValue({ ...settled, messages: [seed, user, ...steps, otherReply] });
      const laterText = "Continue without the held draft";
      host.chatMessage = laterText;
      expect(await handleSendChat(host, undefined, { followUpMode: "queue" })).toBe(true);
      expect(chat.sends()).toHaveLength(2);
      if (mode.endsWith("timer")) {
        await vi.advanceTimersByTimeAsync(500);
      } else {
        await wake();
      }
      await vi.dynamicImportSettled();
      expect(chatHistoryRequests(host).interruptRetries.has(id)).toBe(false);
      expect(chat.queued()).toMatchObject([original]);
      expect(chat.sends()).toHaveLength(3);
      expect(chat.sends().at(-1)).toMatchObject({ message: laterText });
      expect(
        chat
          .sends()
          .filter(
            (params) =>
              typeof params === "object" &&
              params !== null &&
              "idempotencyKey" in params &&
              params.idempotencyKey === sendRunId,
          ),
      ).toHaveLength(1);
      await chat.retry();
      expect(host.chatQueuedEdit).toMatchObject({ id });
      return expect(chat.sends()).toHaveLength(3);
    }
    if (mode === "busy timer") {
      read.mockResolvedValueOnce(newer);
      await vi.advanceTimersByTimeAsync(500);
      expect(read).toHaveBeenCalledTimes(2);
      expect(chat.sends()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1_000);
      return chat.expectDelivery("end", true, 2);
    }
    if (mode === "busy timeout") {
      read.mockImplementationOnce(historyTimeout);
      await vi.advanceTimersByTimeAsync(500);
      expect([read.mock.calls.length, chat.sends().length]).toEqual([2, 2]);
    }
    if (mode === "busy again") {
      send.mockImplementationOnce(reject);
      await wake();
      await vi.dynamicImportSettled();
      expect(chat.queued()).toMatchObject([original]);
      expect(chat.sends()).toHaveLength(3);
    }
    if (mode === "busy switched") {
      chat.change("branch-switch", later);
      await wake();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(chat.queued()).toMatchObject([original]);
      return expect(chat.sends()).toHaveLength(2);
    }
    const attempts = mode === "busy again" ? 3 : 2;
    await wake();
    await vi.dynamicImportSettled();
    chat.expectDelivery("end", true, attempts);
    await wake();
    await vi.advanceTimersByTimeAsync(1_000);
    return chat.expectDelivery("end", true, attempts);
  }
  const found = mode.endsWith("found") || mode === "row 51";
  const receipt = { runId: sendRunId, state: "consumed", consumedByEventId: "saved" };
  const history = { ...currentBranch, inputReceipts: found ? [receipt] : [] };
  if (mode.startsWith("quiet")) {
    const snapshot = Promise.withResolvers<unknown>();
    host.request.mockReturnValueOnce(snapshot.promise);
    await chat.check(90_000, 2, 0, false);
    expect.soft(chat.queued()[0]?.sendError).toMatch(/delivery unconfirmed/i);
    const retry = chat.retry();
    const resume = () => chat.emit("chat", delta("Live"));
    if (mode === "quiet late found") {
      const stream = await import("./chat-history-progress.ts");
      const prepare = stream.prepareHistoryStream;
      using pending = vi.spyOn(stream, "prepareHistoryStream");
      pending.mockImplementationOnce((...args) => {
        resume();
        return prepare(...args);
      });
      const cursor = host.chatHistoryCursor?.cursor;
      const inFlightRun = { runId, text: "Earlier" };
      snapshot.resolve({ ...history, inFlightRun, deltaCursor: "stale" });
      await retry;
      expect(host.chatHistoryCursor?.cursor).toBe(cursor);
    } else {
      resume();
      snapshot.resolve(history);
      await retry;
    }
    expect([host.chatStream, Boolean(host.chatQueuedEdit)]).toEqual(["Live", false]);
    expect(chat.queued()).toMatchObject(found ? [] : [kept]);
    return expect([chat.reads().length, chat.sends().length]).toEqual([2, 2]);
  }
  if (attempted) {
    const row = chat.queued()[0]!;
    expect(row.storageScope).not.toBe(outboxStorageScope(host));
    expect(
      outboxPayloadMatchesOwner({ ...host, settings: { gatewayUrl: "https://other.test" } }, row),
    ).toBe(false);
  }
  reloadChatDocumentStorage([]);
  const leaf = attempted ? "input" : "sibling";
  const { host: restored, reads } = await live(sessionKey, { activeLeafEntryId: leaf });
  await resumeStoredChatOutboxes(restored);
  expect(restored).toMatchObject({ chatDisplayedLeafEntryId: leaf, chatQueue: [kept] });
  if (mode.startsWith("row 51")) {
    const items = Array.from({ length: 50 }, (_, i) => ({ ...remote, id: `i${i}`, runId: `${i}` }));
    applyChatPendingInputs(restored, { items, total: 50, queuedCount: 50 });
    const batch = items.map((item) => item.runId).toSorted();
    expect(readChatInputRunIds(restored)).toEqual(batch);
    if (mode === "row 51 refresh") {
      const lookup = Promise.withResolvers<unknown>();
      const receiptPage = {
        ...currentBranch,
        pendingInputs: { items: [], total: 50, nextBefore: 21 },
      };
      restored.request.mockReturnValueOnce(lookup.promise).mockImplementation(
        makeRequestMock({
          "chat.history": ({ inputRunIds }: { inputRunIds: string[] }) => ({
            ...receiptPage,
            inputReceipts: inputRunIds.map((key) =>
              key === "0"
                ? { ...receipt, runId: key }
                : { runId: key, state: "pending", queued: true },
            ),
          }),
        }),
      );
      const start = reads().length;
      const retry = retryQueuedChatMessage(restored, id, { source: "user" });
      await vi.dynamicImportSettled();
      expect(
        reads()
          .slice(start)
          .map(([, params]) => params),
      ).toMatchObject([{ inputRunIds: [sendRunId] }]);
      const refresh = loadChatHistory(restored, { deferBranches: true });
      lookup.resolve({ ...receiptPage, inputReceipts: [receipt], deltaCursor: "after-retry" });
      await Promise.all([retry, refresh]);
      expect(reads()).toHaveLength(start + 2);
      expect(reads().at(-1)?.[1]).toMatchObject({ inputRunIds: batch, cursor: "after-retry" });
      expect(restored.chatPendingInputs?.queuedInputs.map((item) => item.runId)).toEqual(
        items.slice(1).map((item) => item.runId),
      );
      expect(restored.chatQueue).toEqual([]);
      return expect(requestCalls(restored.request, "chat.send")).toEqual([]);
    }
  }
  restored.request.mockResolvedValue(history);
  const before = reads().length;
  await retryQueuedChatMessage(restored, id, { source: "user" });
  expect(requestCalls(restored.request, "chat.send")).toEqual([]);
  expect(reads()).toHaveLength(before + Number(attempted));
  if (attempted) {
    expect(reads().at(-1)?.[1]).toHaveProperty("inputRunIds", [sendRunId]);
    expect(restored.chatError || restored.chatQueuedEdit).toBeFalsy();
  } else {
    expect(restored.chatQueuedEdit).toMatchObject({ id, draftText: original.text });
  }
  expect(restored.chatQueue).toMatchObject(found ? [] : [kept]);
});

it("shows peer input while joining a session run before the send is acknowledged", async () => {
  const { host, change, reads, settle } = await live();
  Object.assign(host, {
    chatRunId: null,
    chatStream: null,
    sessionsResult: sessionsResult([active]),
  });
  const ack = Promise.withResolvers<typeof nextAck>();
  const pendingInputs = { items: [remote], total: 1, queuedCount: 1 };
  host.request.mockImplementation(
    makeRequestMock({
      "chat.send": ack.promise,
      "chat.history": { ...currentBranch, pendingInputs },
    }),
  );
  const sending = handleSendChat(host, "Join this reply");
  try {
    await vi.dynamicImportSettled();
    const sends = requestCalls(host.request, "chat.send");
    expect(sends).toHaveLength(1);
    expect(sends[0]?.[1]).not.toHaveProperty("queueMode");
    expect(host.chatRunId).toBeNull();
    expect(host.chatQueue).toMatchObject([{ waitingForInjection: true }]);
    change("agent.input.queued");
    await settle();
    expect.soft(reads()).toHaveLength(1);
    expect(host.chatPendingInputs?.page.items).toMatchObject([remote]);
  } finally {
    ack.resolve(nextAck);
    await sending;
  }
  expect(host.chatRunId).not.toBe(nextAck.runId);
  expect(reads()).toHaveLength(1);
});

const terminal = ["ok", "error", "timeout"];
it.each(["reconnect", "branch-switch", "reset", ...terminal])("one read: %s", async (reason) => {
  const status = terminal.includes(reason) ? reason : "started";
  const { host, change, check } = await turn({ status });
  if (status === "started") {
    host.connectionEpoch += Number(reason === "reconnect");
    change(reason === "reconnect" ? "send" : reason);
  }
  await check(0, 1);
});

const note = { runId: "inject-note", seq: 0, state: "final", message: seed };
it.each(["chat", "agent", "session.tool"])("tracks only this run's %s activity", async (event) => {
  const { host, emit, check, describe } = await turn({ text: "N" });
  for (let seq = 1; seq <= 4; seq++) {
    await check(30_000, 0);
    await check(30_000, 0);
    emit(event, { ...(event === "chat" ? delta("N") : progress), seq });
  }
  expect(host).toMatchObject({ chatRunId: runId, chatStream: "N" });
  const peer = () => emit(event, event === "chat" ? note : { ...progress, runId: "peer" });
  const session = event === "chat" ? { ...idle, lastRunId: "other" } : idle;
  host.request.mockResolvedValueOnce(currentBranch);
  host.request.mockResolvedValueOnce({ ...completed, sessionInfo: session });
  await check(89_999, 0);
  peer();
  await check(1, 1);
  describe.mockImplementationOnce(async () => {
    peer();
    return { session };
  });
  await check(30_000, 2, 1);
  const injected = { ...seed, __openclaw: { id: "note" } };
  const chatMessages = event === "chat" ? [seed, injected, user, savedReply] : replies;
  expect(host).toMatchObject({ chatRunId: null, chatMessages });
});

it.each(["idle", "successor", "provisional"])("90s missing final: %s", async (scenario) => {
  const provisional = scenario === "provisional";
  const { host, emit, check } = await turn({ text: provisional ? "Still working" : "N" });
  const next = scenario === "successor" ? "next" : null;
  const sessionInfo = next ? { ...running, activeRunIds: [next] } : idle;
  host.request.mockResolvedValue({ ...completed, sessionInfo });
  await check(30_000, 0);
  emit("tick");
  emit("heartbeat");
  emit("agent", { ...progress, isHeartbeat: true });
  emit("chat", delta("HEARTBEAT_OK"));
  await check(30_000, 0);
  emit("agent", { ...progress, sessionKey: "agent:main:other" });
  emit("chat", { ...delta("Other"), sessionKey: "agent:main:other" });
  await check(29_999, 0);
  await check(1, 1);
  const openclawStreamFallback = { runId, replacementText: "Still working" };
  const chatMessages = provisional ? [...replies, { openclawStreamFallback }] : replies;
  expect(host).toMatchObject({ chatRunId: next, chatMessages });
  const answers = renderedTranscript(host).filter(({ text }) => text === "Now");
  expect(answers).toEqual([{ role: "assistant", text: "Now" }]);
  await check(180_000, 1);
});

it.each([
  ["missing IDs", running],
  ["empty IDs", { ...running, activeRunIds: [] }],
  ["running status only", { ...running, hasActiveRun: undefined }],
  ["queued status only", { ...running, status: "queued", hasActiveRun: undefined }],
] as const)("keeps live text and queue on unidentified activity: %s", async (_, info) => {
  const { host, check, sends, reads } = await turn({ text: "N" });
  const sessionInfo = { ...info, activeLeafEntryId: "start" };
  host.request.mockResolvedValue({ messages: [seed], sessionId, sessionInfo });
  const item = enqueueChatMessage(host, "After this reply");
  expect(host.chatQueue).toMatchObject([{ id: item?.id, text: "After this reply" }]);
  await check(90_000, 1);
  await vi.dynamicImportSettled();
  expect([reads().length, sends().length]).toEqual([1, 1]);
  expect(host).toMatchObject({ chatRunId: runId, chatStream: "N", chatMessages: [seed, user] });
  expect(host.chatQueue).toMatchObject([item]);
});

it.each(["timeout", "unidentified"])(
  "recovers the first unbound turn only after its own settlement: %s",
  async (mode) => {
    const { host, check, describe, sends } = await turn({ unbound: true });
    expect(host.currentSessionId).toBeNull();
    const first = { ...currentBranch, sessionInfo: running };
    host.request.mockImplementationOnce(mode === "timeout" ? historyTimeout : () => first);
    await check(90_000, 1);
    expect(host).toMatchObject({ currentSessionId: null, chatRunId: runId });
    for (const [index, session] of [
      active,
      { ...idle, lastRunId: "other" },
      { ...idle, key: "agent:main:other" },
      { ...idle, sessionId: "" },
    ].entries()) {
      describe.mockResolvedValueOnce({ session });
      await check(30_000, 1, index + 1);
    }
    describe.mockResolvedValueOnce({ session: idle });
    const messages = [user, savedReply];
    host.request.mockResolvedValueOnce({ ...completed, messages });
    await check(29_999, 1, 4);
    await check(1, 2, 5);
    expect(host).toMatchObject({
      currentSessionId: sessionId,
      chatRunId: null,
      chatMessages: messages,
    });
    expect(isChatBusy(host)).toBe(false);
    expect(sends()).toHaveLength(1);
    await check(60_000, 2, 5);
  },
);

it.each(["chat", "session.tool"])(
  "waits for %s output to go quiet again before checking status",
  async (event) => {
    const { host, check, emit, describe } = await turn({ text: "N" });
    host.request.mockResolvedValueOnce(currentBranch);
    describe.mockResolvedValue({ session: idle });
    await check(90_000, 1);
    await check(25_000, 1);
    if (event === "chat") {
      emit(event, delta("No"));
      await check(5_000, 1);
      emit(event, delta("Now"));
    } else {
      emit(event, {
        stream: "tool",
        seq: 1,
        ts: 115_000,
        data: { phase: "result", name: "read", toolCallId: "report", result: "Ready" },
      });
      expect(host.chatStream).toBe("N");
    }
    await check(5_000, 1);
    await check(24_999, 1);
    await check(1, 2, 1);
    expect(isChatBusy(host)).toBe(false);
  },
);

it("keeps the status check due while quiet recovery spans pane polls", async () => {
  const { host, check, describe, settle } = await turn({ text: "N" });
  const held = Promise.withResolvers<unknown>();
  host.request.mockReturnValueOnce(held.promise);
  describe.mockResolvedValue({ session: idle });
  await check(90_000, 1, 0, false);
  for (let i = 0; i < 6; i++) {
    await check(5_000, 1, 0, false);
  }
  await vi.advanceTimersByTimeAsync(5_000);
  held.resolve(currentBranch);
  await settle();
  expect(isChatBusy(host)).toBe(true);
  await check(0, 2, 1);
  expect([isChatBusy(host), host.chatMessages]).toMatchObject([false, replies]);
});

it("retries a transcript refresh queued behind busy Interrupt verification", async () => {
  const { host, reads } = await turn({ text: "N" });
  const held = Promise.withResolvers<unknown>();
  const refusal = gatewayRequestError("UNAVAILABLE", "History is rebuilding", {
    details: { method: "chat.history" },
    retryable: true,
    retryAfterMs: 250,
  });
  host.request
    .mockReturnValueOnce(held.promise)
    .mockRejectedValueOnce(refusal)
    .mockResolvedValue(completed);
  const verify = loadChatHistory(host, { deferBranches: true, snapshot: { busy: true } });
  await vi.dynamicImportSettled();
  expect(reads()).toHaveLength(1);
  expect(reads()[0]?.[1]).not.toHaveProperty("cursor");
  const refresh = loadChatHistory(host, { deferBranches: true, fresh: true });
  held.resolve(currentBranch);
  await vi.advanceTimersByTimeAsync(499);
  expect(reads()).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1);
  await refresh;
  expect(reads()).toHaveLength(3);
  expect(reads()[2]?.[1]).toEqual(reads()[1]?.[1]);
  expect(getChatHistoryLoadState(host).phase).toBe("committed");
  expect(host.chatMessages).toMatchObject(replies);
  expect(await verify).toBeUndefined();
});

const retries = ["settlement timeout", "settlement activity"];
const recoveries = ["missed final", "unidentified", "timeout", "interrupted", ...retries];
it.each(recoveries)("recovers only after confirmed settlement: %s", async (mode) => {
  const { host, check, emit, describe: probe } = await turn({ text: "N" });
  const retrySettlement = retries.includes(mode);
  probe.mockResolvedValue({ session: mode === "interrupted" ? { ...idle, status: mode } : idle });
  const saved = { ...currentBranch, sessionInfo: mode === "unidentified" ? running : active };
  host.request.mockImplementationOnce(mode === "timeout" ? historyTimeout : () => saved);
  await check(90_000, 1);
  expect(isChatBusy(host)).toBe(true);
  if (mode !== "missed final" && !retrySettlement) {
    const identity = [{ lastRunId: undefined }, { lastRunId: " " }, { sessionId: "other" }];
    const gaps = [...identity, { hasActiveRun: undefined }, { activeRunIds: [runId] }];
    const rows = [active, active, active, running, ...gaps.map((p) => Object.assign({}, idle, p))];
    probe.mockRejectedValueOnce(new Error("offline"));
    rows.forEach((session) => probe.mockResolvedValueOnce({ session }));
    emit("chat", delta("HEARTBEAT_OK"));
    for (let i = 1; i <= rows.length + 1; i++) {
      emit("tick");
      await check(30_000, 1, i);
    }
    emit("agent", progress);
  } else if (retrySettlement) {
    const activity = () => {
      emit("agent", progress);
      return completed;
    };
    host.request.mockImplementationOnce(mode === "settlement timeout" ? historyTimeout : activity);
    await check(30_000, 2, 1);
    expect(isChatBusy(host)).toBe(true);
  }
  const attempts = probe.mock.calls.length;
  const total = retrySettlement ? 3 : 2;
  await check(29_999, total - 1, attempts);
  await check(1, total, attempts + 1);
  expect([isChatBusy(host), host.chatMessages]).toMatchObject([false, replies]);
  await check(120_000, total, attempts + 1);
});

it.each([
  ["run", { chatRunId: "next", chatStream: "New reply" }],
  ["session", { currentSessionId: "replacement" }],
  ["branch", { chatDisplayedLeafEntryId: "other" }],
  ["disconnect", { connected: false }],
  ["disposal", {}],
  ["activity", null],
  ["same clock", null],
  ["delta", null],
] as const)("discards an in-flight probe on %s", async (change, patch) => {
  const { host, observe, current, check, emit, describe } = await turn({ text: "N" });
  host.request.mockResolvedValueOnce(currentBranch);
  await check(90_000, 1);
  describe.mockResolvedValue({ session: idle }).mockImplementationOnce(async () => {
    current.mockReturnValue(change !== "disposal");
    Object.assign(host, patch);
    if (change === "delta") {
      emit("chat", delta("Now"));
      await vi.advanceTimersByTimeAsync(5_000);
    } else if (!patch) {
      emit("agent", progress);
    }
    await observe();
    return { session: idle };
  });
  await vi.advanceTimersByTimeAsync(30_000);
  if (change === "same clock") {
    emit("agent", progress);
  }
  await check(0, 1, 1);
  expect(host).toMatchObject(patch ?? { chatRunId: runId });
  if (change === "delta") {
    expect(host.chatStream).toBe("Now");
    await check(29_999, 1, 1);
    await check(1, 2, 2);
    expect(host).toMatchObject({ chatRunId: null, chatMessages: completed.messages });
  }
});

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
