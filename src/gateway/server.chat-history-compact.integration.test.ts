import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { sleepWithAbort } from "@openclaw/retry";
import { expect, onTestFinished, test, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import type { SessionsMessagesSubscribeParams } from "../../packages/gateway-protocol/src/schema/sessions.js";
import { GatewayRequestError } from "../../ui/src/api/gateway-connect-errors.ts";
import { buildSlashCommandsFromEntries } from "../../ui/src/lib/chat/commands.ts";
import { refreshSlashCommands } from "../../ui/src/lib/chat/slash-command-catalog.ts";
import { pendingTailEntry } from "../../ui/src/pages/chat/chat-history-pagination.ts";
import {
  chatHistoryRequests,
  retireChatHistoryRead,
} from "../../ui/src/pages/chat/chat-history-state.ts";
import { syncSelectedSessionMessageSubscription as syncSubscription } from "../../ui/src/pages/chat/chat-history-subscription.ts";
import {
  loadChatHistory,
  resumePendingChatHistoryLoad,
} from "../../ui/src/pages/chat/chat-history.ts";
import { makeChatHost } from "../../ui/src/pages/chat/chat-host.test-support.ts";
import { signedText, text } from "../../ui/src/pages/chat/chat-thread-fixtures.test-support.ts";
import {
  applyChatCacheSnapshot,
  cacheChatSessionSnapshot,
  readChatSessionSnapshot,
} from "../../ui/src/pages/chat/session-message-cache.ts";
import { HEARTBEAT_PROMPT } from "../auto-reply/heartbeat.js";
import { appendTranscriptMessage } from "../config/sessions/session-accessor.js";
import { appendTranscriptMessages } from "../config/sessions/session-accessor.transcript-turn.js";
import * as auth from "./server.auth.test-helpers.js";
import { startGatewayServerHarness, type GatewayServerHarness } from "./server.e2e-ws-harness.js";
import { readChatHistoryMessageId } from "./session-history-tail.js";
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

test("bounds only the opted-in browser subscription and pages back complete rows", async () => {
  const block = (n: number, i: number) => text(`Row ${i + 1} ${"sample ".repeat(n)}end`);
  const rows = (...sizes: number[]) =>
    sizes.map((n, i) => ({ role: i % 2 ? "assistant" : "user", content: [block(n, i)] }));
  const web = { client: auth.CONTROL_UI_CLIENT, browserOrigin: auth.originForPort(harness.port) };
  const caps = [GATEWAY_CLIENT_CAPS.CHAT_SUBSCRIPTION_TAIL, GATEWAY_CLIENT_CAPS.APPROVALS];
  const { ws, hello } = await harness.openClient({ ...web, caps });
  const key = "agent:main:browser-history";
  const read = async (method: string, params: unknown) => {
    const { ok, payload } = await rpcReq(ws, method, params);
    assert(ok && payload);
    return payload;
  };
  const { sessionId } = await read("sessions.create", { key, agentId: "main" });
  assert(typeof sessionId === "string");
  const scope = { agentId: "main", sessionKey: key, sessionId };
  const save = (items: ReturnType<typeof rows>) =>
    appendTranscriptMessages(scope, { messages: items.map((message) => ({ message })) });
  await read("chat.metadata", { sessionKey: key });
  const expected = rows(...Array<number>(19).fill(570), 1040);
  await save(expected);
  const request = { limit: 80, maxBytes: 256 * 1024 };
  const direct = await read("chat.startup", { sessionKey: key, ...request });
  expect(direct.messages).toMatchObject(expected);
  const frames = new Map<unknown, number>();
  ws.on("message", (data) => {
    const raw = rawDataToString(data);
    frames.set(asOptionalRecord(JSON.parse(raw))?.id, Buffer.byteLength(raw));
  });
  type Page = Record<string, unknown> & { messages: unknown[] };
  type Receipt = { initialHistory: { ok: boolean; payload: Page }; approvalReplay?: unknown };
  const foreground = { subscriptionId: "foreground", includeApprovals: true };
  type Opening = SessionsMessagesSubscribeParams["initialHistory"];
  const subscribe = async (input: Opening, socket = ws, options?: typeof foreground) => {
    const body = { key, ...options, initialHistory: { ...request, ...input } };
    const { id, ok, payload } = await rpcReq<Receipt>(socket, "sessions.messages.subscribe", body);
    assert(ok && payload?.initialHistory.ok === true);
    const page = payload.initialHistory.payload;
    assert(page.kind === "reset" || Array.isArray(page.messages));
    return { page, bytes: frames.get(id) ?? Infinity, replay: payload.approvalReplay };
  };
  const { IOS_APP, ANDROID_APP } = auth.GATEWAY_CLIENT_NAMES;
  for (const [platform, id] of Object.entries({ ios: IOS_APP, android: ANDROID_APP })) {
    const client = { id, platform, mode: auth.GATEWAY_CLIENT_MODES.UI, version: "1.0.0" };
    const native = await harness.openClient({ client });
    const { page } = await subscribe({ limit: undefined }, native.ws);
    expect(page, id).toMatchObject({ messages: expected, hasMore: false });
    expect(page.boundedTail).toBeUndefined();
  }
  const { ws: legacy } = await harness.openClient(web);
  const { page: base } = await subscribe({ knownState: {} }, legacy, foreground);
  expect(base.messages).toMatchObject(expected);
  expect(base.boundedTail).toBeUndefined();
  const revision = asOptionalRecord(base.stateRevision)?.commands;
  const catalog = asOptionalRecord(base.metadata)?.commands;
  assert(typeof revision === "string" && Array.isArray(catalog) && catalog.length > 0);
  expect(asOptionalRecord(direct.metadata)?.commands).toEqual(catalog);
  const current = { commands: revision };
  let tail: Page | undefined;
  for (const knownState of [undefined, current, { commands: "stale" }, {}]) {
    const { page, bytes, replay } = await subscribe({ knownState }, ws, foreground);
    expect(replay).toMatchObject({ sessionKey: key, approvals: [], truncated: false });
    const tailBytes = Buffer.byteLength(JSON.stringify(page.messages));
    expect(tailBytes).toBeLessThan(8192);
    expect(bytes).toBeLessThan(12000);
    expect(bytes - tailBytes).toBeLessThan(12000 - 8192);
    expect(page).toMatchObject({ messages: expected.slice(-1), boundedTail: true, hasMore: true });
    expect(page.activeLeafEntryId).toBe(base.activeLeafEntryId);
    expect(page.pendingInputs).toEqual(base.pendingInputs);
    expect(asOptionalRecord(page.metadata)?.commands).toBeUndefined();
    const retained = knownState === current ? revision : undefined;
    expect(asOptionalRecord(page.stateRevision)?.commands).toBe(retained);
    tail = page;
  }
  assert(typeof tail?.deltaCursor === "string" && typeof tail.olderCursor === "string");
  const { deltaCursor: cursor, olderCursor } = tail;
  const older = await read("chat.history", { sessionKey: key, cursor: olderCursor });
  assert(Array.isArray(older.messages));
  expect([...older.messages, ...tail.messages]).toMatchObject(expected);
  const ui = makeChatHost({ sessionKey: key, requestHandlers: {} });
  const error = { code: "UNAVAILABLE", message: "busy", retryable: true };
  const failure = { ok: false as const, error, boundedTail: true };
  const hydrate = async (payload?: Page, host = ui, lateCursor?: typeof ui.chatHistoryCursor) => {
    const initialHistory = payload ? { ok: true as const, payload } : failure;
    const receipt = sleepWithAbort(payload ? 0 : 2700).then(() => ({ key, initialHistory }));
    vi.spyOn(host.sessions, "subscribeMessages").mockReturnValueOnce(receipt);
    host.chatHistoryCursor = payload?.kind ? host.chatHistoryCursor : undefined;
    const ready = syncSubscription(host, { initialHistory: true, force: true });
    host.chatHistoryCursor ??= lateCursor;
    await loadChatHistory(host, { startup: true, deferBranches: true });
    expect(await ready).toBe(true);
  };
  await hydrate(tail);
  expect(ui.chatHistoryPagination).toMatchObject({ hasMore: true, boundedTail: true });
  expect(ui.request).not.toHaveBeenCalled();
  ui.request.mockImplementation(read);
  Object.defineProperty(ui.client, "hello", { value: hello });
  const onResolved = vi.fn();
  await refreshSlashCommands({ client: ui.client, agentId: "main", sessionKey: key, onResolved });
  const labels = buildSlashCommandsFromEntries(catalog).map(({ name, description }) =>
    expect.objectContaining({ name, description }),
  );
  expect(onResolved).toHaveBeenCalledExactlyOnceWith(labels);
  const commands = { sessionKey: key, agentId: "main", includeArgs: true };
  expect(ui.request.mock.calls).toMatchObject([["commands.list", commands]]);
  const note = { runId: "active", itemId: "progress" };
  const user = { role: "user", content: [730, 730].map(block) };
  const openclawStreamFallback = { ...note, source: "segment" };
  const segment = { role: "assistant", content: [block(40, 1)], openclawStreamFallback };
  const newest = { role: "user", content: [block(1100, 2)] };
  await save([user]);
  const { page: delta } = await subscribe({ cursor, knownState: current });
  expect(delta).toMatchObject({ kind: "delta", messages: [{ message: user }] });
  await hydrate(delta);
  expect(ui.chatHistoryPagination.totalMessages).toBe(20);
  await save([segment, newest]);
  const { page: spanning } = await subscribe(request);
  const { page: next } = await subscribe({ limit: 3 });
  expect(next).toMatchObject({ messages: [newest], nextOffset: 1 });
  const inFlightRun = { runId: "active", text: "Live reply", events: [] };
  const running = { status: "running", hasActiveRun: true, activeRunIds: [inFlightRun.runId] };
  const sessionInfo = { ...asOptionalRecord(next.sessionInfo), ...running };
  const active = { ...next, sessionInfo, inFlightRun };
  const gap = { cursor: next.olderCursor, limit: 2, maxBytes: 8192 };
  const lookup = ["chat.history", gap, expect.anything()];
  const live = { chatMessages: [newest], chatStream: inFlightRun.text };
  const chatMessages = [...expected.slice(-1), user, segment, newest];
  const cold = makeChatHost({ sessionKey: key, requestHandlers: {} });
  cold.request.mockImplementation(read);
  await hydrate({ ...spanning, sessionInfo, inFlightRun }, cold);
  await vi.waitFor(() =>
    expect(cold).toMatchObject({ chatMessages, chatStream: inFlightRun.text }),
  );
  expect(cold.request.mock.calls[0]?.[1]).toMatchObject({
    messageId: readChatHistoryMessageId(tail.messages.at(-1)),
    limit: 1,
  });
  const chatHistoryPagination = { olderCursor, boundedTail: true };
  ui.request.mockClear().mockImplementationOnce((method, params) => {
    expect.soft(ui).toMatchObject(live);
    expect.soft(ui.chatHistoryPagination).toMatchObject({ olderCursor: next.olderCursor });
    ui.chatStreamSegments = [{ ...note, text: block(40, 1).text, ts: 1 }];
    return read(method, params);
  });
  await hydrate(active);
  await vi.waitFor(() => expect(ui.chatMessages).toMatchObject(chatMessages));
  expect(ui).toMatchObject({ chatHistoryPagination, chatStreamSegments: [] });
  expect(ui.request.mock.calls).toMatchObject([lookup]);
  const pane = makeChatHost({ sessionKey: key, requestHandlers: {} });
  await hydrate(tail, pane);
  await hydrate(delta, pane);
  const stale = Promise.withResolvers<unknown>();
  const rpc = pane.request.mockClear().mockReturnValueOnce(stale.promise);
  await hydrate(active, pane);
  expect(rpc.mock.calls).toMatchObject([lookup]);
  expect(pane).toMatchObject(live);
  retireChatHistoryRead(pane, true);
  expect(rpc.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
  rpc.mockImplementationOnce(async (method, params) => {
    const page = await read(method, params);
    stale.resolve(page);
    await setImmediate();
    expect.soft(pane).toMatchObject(live);
    return page;
  });
  await resumePendingChatHistoryLoad(pane);
  expect(rpc.mock.calls).toMatchObject([lookup, lookup]);
  expect(pane).toMatchObject({ chatMessages, chatHistoryPagination, chatStream: inFlightRun.text });
  const interrupted = makeChatHost({ sessionKey: key, requestHandlers: {} });
  await hydrate(tail, interrupted);
  await hydrate(delta, interrupted);
  const stalledGap = Promise.withResolvers<unknown>();
  const reads = interrupted.request
    .mockClear()
    .mockReturnValueOnce(stalledGap.promise)
    .mockReturnValueOnce(stalledGap.promise)
    .mockImplementation(read).mock.calls;
  await hydrate(active, interrupted);
  vi.useFakeTimers();
  try {
    const refresh = loadChatHistory(interrupted, { fresh: true, deferBranches: true });
    await vi.advanceTimersByTimeAsync(60_000);
    await refresh;
  } finally {
    vi.useRealTimers();
    stalledGap.resolve({});
  }
  await vi.waitFor(() =>
    expect({ resumed: reads.slice(2), rows: interrupted.chatMessages }).toMatchObject({
      resumed: [lookup],
      rows: chatMessages,
    }),
  );
  const { page: reset } = await subscribe({ cursor: "stale" });
  expect(reset.kind).toBe("reset");
  const summary = [
    signedText("Checking the museum schedule.".padEnd(6144, "a"), "commentary", "checking"),
    signedText("Use the north entrance.".padEnd(5120, "b"), "final_answer", "answer"),
  ];
  await save([{ role: "assistant", content: summary }]);
  const parts = (await subscribe(request, legacy)).page.messages.slice(-2);
  const progressRow = { openclawStreamFallback: { itemId: "checking" } };
  expect(parts).toMatchObject([progressRow, { role: "assistant" }]);
  const { page: grouped } = await subscribe(request);
  await hydrate(grouped);
  await vi.waitFor(() => expect(ui.chatMessages.slice(-2)).toEqual(parts));
  const mixed = makeChatHost({ sessionKey: key, requestHandlers: {} });
  mixed.request.mockImplementation(read);
  const mixedPage = { ...grouped, messages: [parts[0], grouped.messages.at(-1)] };
  await hydrate(mixedPage, mixed);
  await vi.waitFor(() => expect(chatHistoryRequests(mixed).historyRead).toBeUndefined());
  expect(mixed.chatMessages).toEqual(parts);
  mixed.connectionEpoch += 1;
  await hydrate(mixedPage, mixed);
  expect(mixed.chatMessages).toEqual(parts);
  expect(mixed.request).toHaveBeenCalledOnce();
  for (const row of [user, segment]) {
    const message = { role: row.role, content: [650, 650, 650].map(block) };
    await save([{ ...row, ...message }]);
    const { page: ordinary } = await subscribe(request, legacy);
    let completeTail = ordinary.messages.slice(-3);
    if (row === segment) {
      expect(ordinary.messages.at(-1)).toMatchObject({
        __openclaw: { truncated: true, reason: "display-cap" },
        openclawStreamFallback,
      });
      const { payload: expanded } = await rpcReq<Page>(legacy, "chat.history", {
        sessionKey: key,
        ...request,
        maxChars: 16_384,
      });
      assert(expanded);
      completeTail = expanded.messages.slice(-3);
      expect(completeTail.at(-1)).toMatchObject({ ...message, openclawStreamFallback });
    }
    const restored = () => expect(ui.chatMessages.at(-1)).toEqual(completeTail.at(-1));
    for (const maxBytes of [request.maxBytes, 2048]) {
      const { page, bytes } = await subscribe({ maxBytes });
      expect(bytes).toBeLessThan(12000);
      const budget = Math.min(maxBytes, 8192);
      expect(Buffer.byteLength(JSON.stringify(page.messages))).toBeLessThanOrEqual(budget);
      const meta = asOptionalRecord(asOptionalRecord(page.messages.at(-1))?.["__openclaw"]);
      assert(page.hasMore === true && meta?.reason === "oversized" && typeof meta.id === "string");
      await hydrate(page, ui, maxBytes === request.maxBytes ? ui.chatHistoryCursor : undefined);
      const marked = { ...meta, truncated: true, boundedTail: true };
      expect(ui.chatMessages.at(-1)).toMatchObject({ role: row.role, __openclaw: marked });
      await vi.waitFor(restored);
      const full = await read("chat.message.get", { sessionKey: key, messageId: meta.id });
      expect(full.message).toMatchObject(message);
    }
    const { page: clipped } = await subscribe(request);
    assert(typeof clipped.deltaCursor === "string");
    const promptLast = row.role === "user";
    const entries = clipped.messages.slice(promptLast ? -2 : -3).map(readChatHistoryMessageId);
    const order = promptLast ? entries : [entries[0], entries[2], entries[1]];
    for (const interrupt of [false, true]) {
      const stalled = Promise.withResolvers<void>();
      ui.request.mockClear().mockImplementationOnce(read);
      ui.request.mockImplementationOnce(async (method, params) => {
        if (promptLast) {
          expect.soft(ui.chatMessages.slice(-3, -1)).toEqual(parts);
        }
        await stalled.promise;
        return interrupt ? {} : read(method, params);
      });
      try {
        await hydrate({ ...clipped, windowReset: true });
        await vi.waitFor(() => expect(ui.request).toHaveBeenCalledTimes(2));
        const calls = ui.request.mock.calls;
        const requested = calls.map(([, params]) => asOptionalRecord(params)?.messageId);
        expect(requested).toEqual(order.slice(0, 2));
        expect(ui.chatMessages).toEqual(expect.arrayContaining(parts));
        expect(ui.chatMessages.slice(-1)).toMatchObject(clipped.messages.slice(-1));
        if (interrupt) {
          retireChatHistoryRead(ui, true);
          await resumePendingChatHistoryLoad(ui);
          expect(calls[2]?.slice(0, 2)).toEqual(calls[1]?.slice(0, 2));
        }
      } finally {
        stalled.resolve();
      }
      await vi.waitFor(() => expect(ui.chatMessages.slice(-3)).toEqual(completeTail));
      expect(ui.chatMessages).toEqual(expect.arrayContaining(parts));
      expect(ui.request.mock.calls.at(-1)?.[1]).toMatchObject({ messageId: order.at(-1) });
    }
    if (promptLast) {
      const reply = { role: "assistant", content: [text("Newer reply")] };
      const mirror = { ...reply, provider: "openclaw", model: "delivery-mirror" };
      const proposal = { ...mirror, idempotencyKey: "skill-workshop-proposal:review" };
      const fallback = {
        ...mirror,
        openclawDeliveryMirror: {
          kind: "model-fallback",
          runId: "switch",
          fromModel: "a",
          toModel: "b",
        },
      };
      for (const [last, first] of [
        [segment, order[0]],
        [proposal, order[0]],
        [fallback, order[0]],
        [reply, order[1]],
      ] as const) {
        const other = makeChatHost({ sessionKey: key, requestHandlers: {} });
        other.request.mockImplementation(read);
        const messages = [...clipped.messages, last];
        await hydrate({ ...clipped, messages, windowReset: true }, other);
        const full = [...ordinary.messages.slice(-3), last];
        await vi.waitFor(() => expect(other.chatMessages.slice(-4)).toEqual(full));
        expect(other.request.mock.calls[0]?.[1]).toMatchObject({ messageId: first });
      }
    }
    ui.request.mockImplementationOnce(read);
    ui.request.mockRejectedValueOnce(new GatewayRequestError(error));
    await hydrate(clipped);
    await vi.waitFor(() => expect(ui.chatMessages).toEqual(expect.arrayContaining(parts)));
    expect(ui.chatMessages.slice(-1)).toMatchObject(clipped.messages.slice(-1));
    const { page: resumed } = await subscribe({ cursor: clipped.deltaCursor });
    expect(resumed.kind).toBe("delta");
    await hydrate(resumed);
    await vi.waitFor(restored);
    if (row.role === "assistant") {
      const leaf = asOptionalRecord(clipped.sessionInfo)?.activeLeafEntryId;
      assert(typeof leaf === "string" && leaf);
      expect(ui).toMatchObject({ currentSessionId: sessionId, chatDisplayedLeafEntryId: leaf });
      ui.connectionEpoch += 1;
      ui.request.mockClear();
      await hydrate(clipped);
      restored();
      expect(ui.request).not.toHaveBeenCalled();
    }
  }
  const pair = [
    { role: "assistant", content: [text("a".repeat(6144))] },
    { role: "user", content: [text("b".repeat(4096))] },
  ];
  await save(pair);
  const ordinary = (await subscribe(request, legacy)).page.messages;
  expect(ordinary.slice(-2)).toMatchObject(pair);
  const messageId = readChatHistoryMessageId(ordinary.at(-2));
  assert(messageId);
  const { page: split, bytes } = await subscribe(request);
  expect(bytes).toBeLessThan(12000);
  expect(Buffer.byteLength(JSON.stringify(split.messages))).toBeLessThanOrEqual(8192);
  expect(split).toMatchObject({
    messages: [{ __openclaw: { id: messageId, reason: "oversized" } }, pair[1]],
    nextOffset: 2,
  });
  const reopened = makeChatHost({ sessionKey: key, requestHandlers: {} });
  const answerRead = Promise.withResolvers<void>();
  reopened.request.mockImplementationOnce(async (method, params) => {
    await answerRead.promise;
    return read(method, params);
  });
  await hydrate(split, reopened);
  const partial = readChatSessionSnapshot(reopened.chatMessagesBySession!, reopened, {
    sessionKey: key,
  });
  expect
    .soft([partial?.messages, partial?.deltaCursor, partial?.historyState])
    .toEqual([split.messages, undefined, undefined]);
  answerRead.resolve();
  await vi.waitFor(() => expect(reopened.chatMessages).toEqual(ordinary.slice(-2)));
  expect(reopened.request.mock.calls).toMatchObject([
    ["chat.history", { sessionId, messageId, limit: 1 }, expect.anything()],
  ]);
  const previous = await read("chat.history", {
    sessionKey: key,
    cursor: split.olderCursor,
    limit: 1,
  });
  expect(previous.messages).toEqual(ordinary.slice(-3, -2));
  const { page: packed } = await subscribe({ maxBytes: 4500 });
  expect(Buffer.byteLength(JSON.stringify(packed.messages))).toBeLessThanOrEqual(4500);
  expect(packed.messages.map(readChatHistoryMessageId)).toEqual(
    ordinary.slice(-2).map(readChatHistoryMessageId),
  );
  await save([
    pair[0]!,
    { role: "user", content: [text("c".repeat(3072))] },
    { role: "user", content: [text("d".repeat(6144))] },
  ]);
  const complete = (await subscribe(request, legacy)).page.messages;
  const { page: intervening, bytes: frameBytes } = await subscribe(request);
  expect(frameBytes).toBeLessThan(12000);
  expect(Buffer.byteLength(JSON.stringify(intervening.messages))).toBeLessThanOrEqual(8192);
  const lastTurn = complete.slice(-3);
  expect(intervening.messages.map(readChatHistoryMessageId)).toEqual(
    lastTurn.map(readChatHistoryMessageId),
  );
  expect(intervening.nextOffset).toBe(3);
  const fresh = makeChatHost({ sessionKey: key, requestHandlers: {} });
  fresh.request.mockImplementation(read);
  await hydrate(intervening, fresh);
  await vi.waitFor(() => expect(fresh.chatMessages).toEqual(lastTurn));
  expect(fresh.request.mock.calls.map(([, query]) => asOptionalRecord(query)?.messageId)).toEqual(
    lastTurn.slice(0, 2).map(readChatHistoryMessageId),
  );
  const earlier = await read("chat.history", {
    sessionKey: key,
    cursor: intervening.olderCursor,
    limit: 1,
  });
  expect(earlier.messages).toEqual(complete.slice(-4, -3));
  const assistantRow = (id: string, phase: string) => ({
    role: "assistant",
    content: [text(id.padEnd(6144, "a"))],
    ...(phase === "commentary"
      ? { openclawStreamFallback: { source: "segment", itemId: id } }
      : { phase }),
  });
  await save([
    assistantRow("Final", "final_answer"),
    assistantRow("First", "commentary"),
    assistantRow("Second", "commentary"),
    { role: "user", content: [text("q".repeat(2048))] },
  ]);
  const withNotes = (await subscribe(request, legacy)).page.messages;
  const notes = withNotes.slice(-4);
  expect(notes.map((row) => asOptionalRecord(row)?.role)).toEqual([
    "assistant",
    "assistant",
    "assistant",
    "user",
  ]);
  const { page: progress, bytes: progressBytes } = await subscribe(request);
  expect(progressBytes).toBeLessThan(12000);
  expect(Buffer.byteLength(JSON.stringify(progress.messages))).toBeLessThanOrEqual(8192);
  expect
    .soft(progress.messages.map(readChatHistoryMessageId))
    .toEqual(notes.map(readChatHistoryMessageId));
  const reading = makeChatHost({ sessionKey: key, requestHandlers: {} });
  reading.request.mockImplementation(read);
  await hydrate(progress, reading);
  await vi.waitFor(() => expect(chatHistoryRequests(reading).historyRead).toBeUndefined());
  expect
    .soft(reading.request.mock.calls[0]?.[1])
    .toMatchObject({ messageId: readChatHistoryMessageId(notes[0]), limit: 1 });
  expect
    .soft(reading.chatMessages.map(readChatHistoryMessageId))
    .toEqual(notes.map(readChatHistoryMessageId));
  const prior = await read("chat.history", {
    sessionKey: key,
    cursor: progress.olderCursor,
    limit: 1,
  });
  expect.soft(prior.messages).toEqual(withNotes.slice(-5, -4));
  const large = {
    role: "assistant",
    content: Array.from({ length: 18 }, (_, i) => text(String(i).padEnd(7500, "x"))),
  };
  await save([large]);
  const { page: oversized } = await subscribe({ limit: 1 });
  const id = readChatHistoryMessageId(oversized.messages[0]);
  assert(id);
  const target = { sessionKey: key, sessionId, messageId: id };
  const lookupPage = await read("chat.history", {
    ...target,
    limit: 1,
    maxBytes: request.maxBytes,
  });
  expect(lookupPage.messages).toMatchObject([
    { __openclaw: { id, truncated: true, reason: "oversized" } },
  ]);
  const full = await read("chat.message.get", target);
  expect(full.message).toMatchObject(large);
  const fields = asOptionalRecord(asOptionalRecord(full.message)?.["__openclaw"]);
  expect
    .soft(fields)
    .toMatchObject({ id, seq: expect.any(Number), transcriptPosition: expect.any(Object) });
  const reader = makeChatHost({ sessionKey: key, requestHandlers: {} });
  Object.defineProperty(reader.client, "hello", { value: hello });
  const exact = Promise.withResolvers<unknown>();
  reader.request.mockImplementation((method, params) =>
    method === "chat.message.get" ? exact.promise : read(method, params),
  );
  try {
    await hydrate(oversized, reader);
    await vi.waitFor(() =>
      expect(reader.request.mock.calls.map(([method]) => method)).toEqual([
        "chat.history",
        "chat.message.get",
      ]),
    );
    expect(pendingTailEntry(reader.chatMessages[0])).toBe(true);
  } finally {
    exact.resolve(full);
  }
  await vi.waitFor(() => expect(reader.chatMessages).toMatchObject([large]));
  const { page: unavailablePage } = await subscribe({ limit: 2, maxBytes: 2048 });
  const unavailable = makeChatHost({ sessionKey: key, requestHandlers: {} });
  unavailable.request.mockImplementation((method, params) =>
    method === "chat.message.get"
      ? Promise.resolve({ ok: false, unavailableReason: "oversized" })
      : read(method, params),
  );
  await hydrate(unavailablePage, unavailable);
  await vi.waitFor(() => expect(chatHistoryRequests(unavailable).historyRead).toBeUndefined());
  expect(unavailable.chatMessages[0]).toEqual(notes.at(-1));
  expect(pendingTailEntry(unavailable.chatMessages.at(-1))).toBe(true);
  const offlinePage = readChatSessionSnapshot(unavailable.chatMessagesBySession!, unavailable, {
    sessionKey: key,
  });
  expect([
    offlinePage?.messages[0],
    pendingTailEntry(offlinePage?.messages.at(-1)),
    offlinePage?.deltaCursor,
  ]).toEqual([notes.at(-1), false, undefined]);
  const repeated = "Checking the museum schedule.";
  const finalBlocks = [text(repeated), ...large.content];
  await save([
    {
      role: "assistant",
      content: [
        signedText(repeated, "commentary", "schedule"),
        ...finalBlocks.map(({ text: answerText }) =>
          signedText(answerText, "final_answer", "complete"),
        ),
      ],
    },
  ]);
  const search = await harness.openClient({
    ...web,
    caps: [...caps, GATEWAY_CLIENT_CAPS.SESSION_SEARCH_MATCH_LINES],
  });
  const { page: projected } = await subscribe({ limit: 1 }, search.ws);
  const projectedId = readChatHistoryMessageId(projected.messages[0]);
  assert(projectedId);
  const single = await read("chat.message.get", { ...target, messageId: projectedId });
  expect(single.messages).toBeUndefined();
  expect(single.message).toMatchObject({ content: [text(repeated), ...finalBlocks] });
  const reopenedGroup = makeChatHost({ sessionKey: key, requestHandlers: {} });
  reopenedGroup.request.mockImplementation(async (method, params) => {
    const result = await rpcReq(search.ws, method, params);
    assert(result.ok && result.payload);
    return result.payload;
  });
  await hydrate(projected, reopenedGroup);
  await vi.waitFor(() => expect(chatHistoryRequests(reopenedGroup).historyRead).toBeUndefined());
  expect(reopenedGroup.request.mock.calls.map(([method]) => method)).toEqual([
    "chat.history",
    "chat.message.get",
  ]);
  const restoredGroup = reopenedGroup.chatMessages;
  expect(restoredGroup.map(readChatHistoryMessageId)).toEqual([projectedId, projectedId]);
  expect(restoredGroup).toMatchObject([
    {
      content: [text(repeated)],
      openclawStreamFallback: { source: "segment", itemId: "schedule", startLine: 0, endLine: 1 },
    },
    { content: finalBlocks },
  ]);
  const snapshot = readChatSessionSnapshot(reopenedGroup.chatMessagesBySession!, reopenedGroup, {
    sessionKey: key,
  });
  expect(snapshot?.messages).toEqual(restoredGroup);
  const savedPrompt = { role: "user", content: [text("p".repeat(10_040) + "done")] };
  await save([savedPrompt]);
  const { page: promptPage } = await subscribe({ limit: 1, maxBytes: 4500 });
  assert(typeof promptPage.olderCursor === "string" && typeof projected.olderCursor === "string");
  const { payload: backscroll } = await rpcReq<Page>(search.ws, "chat.history", {
    sessionKey: key,
    cursor: promptPage.olderCursor,
    limit: 1,
    maxBytes: request.maxBytes,
  });
  expect(backscroll).toMatchObject({
    olderCursor: projected.olderCursor,
    messages: [
      restoredGroup[0],
      { __openclaw: { id: projectedId, reason: "oversized", truncated: true } },
    ],
  });
  const promptId = readChatHistoryMessageId(promptPage.messages[0]);
  assert(promptId && typeof promptPage.deltaCursor === "string");
  const promptHost = makeChatHost({ sessionKey: key, requestHandlers: {} });
  const promptSnapshot = () =>
    readChatSessionSnapshot(promptHost.chatMessagesBySession!, promptHost, { sessionKey: key });
  let targetedPreview: unknown;
  let beforeFullPrompt: unknown;
  promptHost.request.mockImplementation(async (method, params) => {
    const result = await read(method, params);
    if (method === "chat.history") {
      targetedPreview = result.messages;
    } else if (method === "chat.message.get") {
      beforeFullPrompt = [
        params,
        pendingTailEntry(promptHost.chatMessages[0]),
        promptSnapshot()?.deltaCursor,
      ];
    }
    return result;
  });
  const recoverPrompt = async () => {
    targetedPreview = undefined;
    beforeFullPrompt = undefined;
    await hydrate(promptPage, promptHost);
    await vi.waitFor(() => expect(chatHistoryRequests(promptHost).historyRead).toBeUndefined());
    expect(targetedPreview).toMatchObject([
      { __openclaw: { id: promptId, truncated: true, reason: "display-cap" } },
    ]);
    expect
      .soft(beforeFullPrompt)
      .toMatchObject([{ messageId: promptId, sessionId, asHistory: true }, true, undefined]);
    expect.soft(promptHost.chatMessages).toMatchObject([savedPrompt]);
    expect(promptSnapshot()).toMatchObject({
      messages: [savedPrompt],
      deltaCursor: promptPage.deltaCursor,
    });
  };
  await recoverPrompt();
  const { page: heldPreview } = await subscribe({ limit: 1 }, legacy);
  await hydrate({ ...heldPreview, deltaCursor: undefined }, promptHost);
  expect(promptHost.chatMessages).toEqual(targetedPreview);
  promptHost.connectionEpoch += 1;
  await recoverPrompt();
  const preamble = { role: "assistant", stopReason: "toolUse", content: [text("t".repeat(1024))] };
  await save([
    { role: "assistant", content: [text("a".repeat(7680))] },
    { role: "user", content: [text("p".repeat(10240))] },
    preamble,
  ]);
  const [answer] = (await subscribe({ limit: 3 }, legacy)).page.messages;
  const afterFirstLookup = [];
  for (const maxBytes of [8192, 1536]) {
    const host = makeChatHost({ sessionKey: key, requestHandlers: {} });
    const blocked = Promise.withResolvers<unknown>();
    host.request.mockImplementationOnce(read).mockReturnValue(blocked.promise);
    try {
      await hydrate((await subscribe({ limit: 3, maxBytes })).page, host);
      await vi.waitUntil(() => host.request.mock.calls.length === 2);
      afterFirstLookup.push(host.chatMessages[0]);
    } finally {
      blocked.resolve({});
    }
  }
  expect(afterFirstLookup).toEqual([answer, answer]);
  const previousReply = { role: "assistant", content: [text("Cached reply")] };
  const visibleReply = { role: "assistant", content: [text("Missing reply")] };
  const heartbeat = [
    { role: "user", content: [text(HEARTBEAT_PROMPT)] },
    { role: "assistant", content: [text("HEARTBEAT_OK")] },
  ];
  await save([previousReply]);
  const priorPage = (await subscribe({ limit: 1 })).page;
  await save(heartbeat);
  const cachedThroughHeartbeat = (await subscribe({ limit: 1 })).page;
  expect(cachedThroughHeartbeat).toMatchObject({
    messages: [previousReply],
    olderCursor: priorPage.olderCursor,
    nextOffset: 3,
  });
  await save([visibleReply, newest]);
  const openingPage = (await subscribe({ limit: 1 })).page;
  const gapPage = await read("chat.history", {
    sessionKey: key,
    cursor: openingPage.olderCursor,
    limit: 4,
    maxBytes: 8192,
  });
  assert(Array.isArray(gapPage.messages));
  expect(gapPage.messages).toMatchObject([previousReply, visibleReply]);
  expect(gapPage.olderCursor).toBe(priorPage.olderCursor);
  const overlap = asOptionalRecord(gapPage.messages[0]);
  assert(overlap);
  const unrelated = {
    ...overlap,
    __openclaw: { ...asOptionalRecord(overlap["__openclaw"]), id: "other" },
  };
  for (const messages of [gapPage.messages.slice(1), [unrelated, gapPage.messages[1]]]) {
    const rejected = makeChatHost({ sessionKey: key, requestHandlers: {} });
    await hydrate(cachedThroughHeartbeat, rejected);
    rejected.request.mockResolvedValue({ ...gapPage, messages });
    await hydrate(openingPage, rejected);
    await vi.waitUntil(() => !chatHistoryRequests(rejected).historyRead);
    expect(rejected.chatMessages).toMatchObject([newest]);
    expect
      .soft(readChatSessionSnapshot(rejected.chatMessagesBySession!, rejected, { sessionKey: key }))
      .toMatchObject({
        messages: [previousReply],
        deltaCursor: cachedThroughHeartbeat.deltaCursor,
        pagination: { olderCursor: priorPage.olderCursor, nextOffset: 3 },
      });
  }
  const checkJoin = async (cached: Page, opening: Page) => {
    const hidden = makeChatHost({ sessionKey: key, requestHandlers: {} });
    await hydrate(cached, hidden);
    hidden.request.mockImplementation(read);
    await hydrate(opening, hidden);
    await vi.waitUntil(() => !chatHistoryRequests(hidden).historyRead);
    expect
      .soft(hidden.request.mock.calls)
      .toMatchObject([
        [
          "chat.history",
          { cursor: opening.olderCursor, limit: 4, maxBytes: 8192 },
          expect.anything(),
        ],
      ]);
    const joined = [previousReply, visibleReply, newest];
    expect.soft(hidden.chatMessages).toMatchObject(joined);
    expect
      .soft(readChatSessionSnapshot(hidden.chatMessagesBySession!, hidden, { sessionKey: key }))
      .toMatchObject({
        messages: joined,
        deltaCursor: opening.deltaCursor,
        pagination: { olderCursor: cached.olderCursor, nextOffset: 5 },
      });
  };
  await checkJoin(priorPage, openingPage);
  await checkJoin(cachedThroughHeartbeat, openingPage);
  await save([previousReply]);
  const beforeReply = (await subscribe({ limit: 1 })).page;
  await save([visibleReply, ...heartbeat, newest]);
  await checkJoin(beforeReply, (await subscribe({ limit: 1 })).page);
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  ui.request.mockClear().mockResolvedValue(next);
  const opening = hydrate();
  await vi.advanceTimersByTimeAsync(2700);
  expect(await syncSubscription(ui)).toBe(true);
  await vi.advanceTimersByTimeAsync(500);
  await opening;
  await hydrate(reset);
  const calls = ui.request.mock.calls;
  expect(calls.map(([method]) => method)).toEqual(["chat.startup", "chat.startup"]);
  expect(calls.map(([, p]) => asOptionalRecord(p)?.retryInitialHistory)).toEqual([true, undefined]);
});
