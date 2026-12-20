import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import {
  createConnectionBootstrapCoordinator,
  ownsPendingReconnectReply,
  pendingReconnectDispatch,
  pendingReconnectReply,
} from "../../app/connection-bootstrap.ts";
import { createGatewayPresenceObserver } from "../../app/gateway-store.presence.ts";
import { outboxOwnerKey } from "../../lib/chat/outbox-owner-registry.ts";
import { resetChatHistoryProjection, setChatHistoryLoad } from "./chat-history-state.ts";
import { loadChatHistory, refreshChatHistoryAfterRetry } from "./chat-history.ts";
import { makeChatHost, requestCalls } from "./chat-host.test-support.ts";
import { handleChatLiveEvent } from "./chat-live-events.runtime.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { admitHostQueueItems } from "./chat-outbox-recovery.test-support.ts";
import { admitAndSubscribe } from "./chat-outbox-subscription.test-support.ts";
import { input, makeChatPageHost } from "./chat-pending-inputs.test-support.ts";
import { applyChatPendingInputs } from "./chat-pending-inputs.ts";
import { reconnectChatRunId } from "./chat-queue-reconnect.ts";
import { removeQueuedMessage } from "./chat-queue.ts";
import { reconcileRetainedReconnectReply } from "./chat-reconnect-reply-render.ts";
import {
  clearRetainedReconnectReply,
  readRetainedReconnectReply,
  retainReconnectReply,
} from "./chat-reconnect-reply.ts";
import { sendQueuedChatMessage } from "./chat-send-delivery.ts";
import { requestChatSend } from "./chat-send-request.ts";
import { syncChatSending } from "./chat-send-state.ts";
import { handlePageGatewayEvent } from "./chat-state-events.test-support.ts";
import { queued } from "./chat-thread-fixtures.test-support.ts";
import {
  getChatSessionProjection,
  readChatSessionProjectionScope,
  reduceChatSessionProjection,
} from "./history-merge.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { captureOutboxPayloadOwner } from "./outbox-payloads.ts";

useChatSendBrowserFixture();

function paintFrames() {
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const id = ++next;
    frames.set(id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  return {
    frames,
    step() {
      const pending = [...frames.values()];
      frames.clear();
      for (const callback of pending) {
        callback(performance.now());
      }
    },
  };
}

function harness(origin: "reconnect" | "connected" = "reconnect") {
  const connected = origin === "connected";
  const sessionKey = "agent:main:main";
  const runId = "foreground-run";
  const host = makeChatHost({
    sessionKey,
    currentSessionId: "physical-session",
    connected,
    chatQueue: [
      queued("foreground", "Question", 1, connected ? "sending" : "waiting-reconnect", {
        sendRunId: runId,
        sendAttempts: 1,
        sessionId: "physical-session",
      }),
    ],
    requestHandlers: {},
  });
  admitAndSubscribe(host);
  const coordinator = createConnectionBootstrapCoordinator();
  onTestFinished(() => coordinator.reset());
  const client = host.client!;
  const pane = {
    sessionKey,
    client,
    ready: true,
    replyHost: host,
    replyRunId: () => reconnectChatRunId(host),
    replyScope: () => ({
      ownerKey: outboxOwnerKey(host),
      sessionId: host.currentSessionId ?? null,
    }),
  };
  coordinator.setForegroundRoute(sessionKey);
  coordinator.setForegroundPane(host, pane);
  if (!connected) {
    coordinator.prioritizeReconnect(client);
    host.connected = true;
    host.connectionEpoch += 1;
  }
  coordinator.synchronize({ client, connected: true });
  if (connected) {
    coordinator.prioritizeReconnect(client, { host, runId });
  }
  const reconcile = () => {
    reconcileRetainedReconnectReply(host);
    coordinator.reconcileReply(host);
  };
  host.transcriptLoadingChanged = reconcile;
  const read = vi.fn(async () => {});
  const background = coordinator.run("inventory", read, { background: true });
  retainReconnectReply(host, runId, { sessionKey }, sessionKey, "physical-session");
  host.chatQueue = [];
  coordinator.reconcileReply(host);
  expect(read).not.toHaveBeenCalled();
  return { host, client, coordinator, pane, runId, sessionKey, read, background, reconcile };
}

function publishAnswer(
  host: ReturnType<typeof makeChatHost>,
  runId: string,
  options: { partial?: boolean; imported?: boolean } = {},
) {
  const answer = {
    role: "assistant",
    content: "A reply",
    stopReason: options.partial ? "toolUse" : "stop",
    __openclaw: { id: "answer", seq: 2, runId, ...(options.imported ? { imported: true } : {}) },
  };
  reduceChatSessionProjection(
    host,
    { type: "snapshotLoaded", messages: [answer] },
    { scope: readChatSessionProjectionScope(host) },
  );
}

function acceptHistory(host: ReturnType<typeof makeChatHost>, sessionId = "physical-session") {
  setChatHistoryLoad(host, {
    phase: "committed",
    sessions: host.sessions,
    client: host.client!,
    connectionEpoch: host.connectionEpoch,
    sessionKey: host.sessionKey,
    requestAgentId: undefined,
    sessionInfo: { key: host.sessionKey, kind: "direct", sessionId, updatedAt: 1 },
    sessionId,
  });
}

it.each(["waiting-idle", "waiting-reconnect", "no successor"] as const)(
  "keeps a roster-tracked foreground run through paint with %s",
  async (sendState) => {
    const paint = paintFrames();
    const sessionKey = "agent:main:main";
    const host = makeChatHost({
      connected: false,
      sessionKey,
      currentSessionId: "physical-session",
      requestHandlers: {
        "chat.startup": {
          messages: [
            {
              role: "assistant",
              content: "The roster-tracked answer.",
              stopReason: "stop",
              __openclaw: { id: "answer", seq: 2, runId: "server-run", runTerminal: true },
            },
          ],
          sessionInfo: {
            key: sessionKey,
            kind: "direct",
            sessionId: "physical-session",
            updatedAt: 2,
            status: "done",
            hasActiveRun: false,
            lastRunId: "server-run",
            activeLeafEntryId: "answer",
          },
        },
      },
      chatQueue:
        sendState === "no successor"
          ? []
          : [
              queued("next", "Next question", 2, sendState, {
                sendRunId: "next-run",
                sendAttempts: 0,
                sessionId: "physical-session",
              }),
            ],
    });
    admitAndSubscribe(host);
    const client = host.client!;
    const row = {
      key: host.sessionKey,
      kind: "direct" as const,
      hasActiveRun: true,
      activeRunIds: ["server-run"],
    };
    const coordinator = createConnectionBootstrapCoordinator();
    onTestFinished(() => coordinator.reset());
    coordinator.setForegroundRoute(host.sessionKey);
    coordinator.setForegroundPane(host, {
      sessionKey: host.sessionKey,
      client,
      ready: true,
      replyHost: host,
      replyRunId: () => reconnectChatRunId(host, row),
      replyScope: () => ({
        ownerKey: outboxOwnerKey(host),
        sessionId: host.currentSessionId ?? null,
      }),
    });
    coordinator.prioritizeReconnect(client);
    host.connected = true;
    host.connectionEpoch += 1;
    coordinator.synchronize({ client, connected: true });
    host.transcriptLoadingChanged = () => {
      reconcileRetainedReconnectReply(host);
      coordinator.reconcileReply(host);
    };
    const read = vi.fn(async () => {});
    const background = coordinator.run("models.list", read, { background: true });
    expect(read).not.toHaveBeenCalled();
    coordinator.reconcileReply(host);
    expect(read).not.toHaveBeenCalled();
    expect(ownsPendingReconnectReply(client, host, "server-run")).toBe(true);
    row.hasActiveRun = false;
    coordinator.reconcileReply(host);
    expect(read).not.toHaveBeenCalled();
    await loadChatHistory(host, { startup: true });
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
    expect(read).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(paint.frames.size).toBeGreaterThan(0));
    paint.step();
    expect(read).not.toHaveBeenCalled();
    paint.step();
    await background;
    expect(read).toHaveBeenCalledOnce();
    expect(host.chatQueue[0]?.sendAttempts).toBe(sendState === "no successor" ? undefined : 0);
  },
);

it.each(["account", "physical session", "navigation"] as const)(
  "retires a roster-tracked hold when the %s changes",
  async (change) => {
    const host = makeChatHost({
      connected: false,
      currentSessionId: "physical-session",
      requestHandlers: {},
      chatQueue: [
        queued("next", "Next question", 2, "waiting-reconnect", {
          sendRunId: "next-run",
          sendAttempts: 0,
          sessionId: "physical-session",
        }),
      ],
    });
    admitAndSubscribe(host);
    const client = host.client!;
    const row = {
      key: host.sessionKey,
      kind: "direct" as const,
      hasActiveRun: true,
      activeRunIds: ["server-run"],
    };
    const coordinator = createConnectionBootstrapCoordinator();
    onTestFinished(() => coordinator.reset());
    coordinator.setForegroundRoute(host.sessionKey);
    coordinator.setForegroundPane(host, {
      sessionKey: host.sessionKey,
      client,
      ready: true,
      replyHost: host,
      replyRunId: () => reconnectChatRunId(host, row),
      replyScope: () => ({
        ownerKey: outboxOwnerKey(host),
        sessionId: host.currentSessionId ?? null,
      }),
    });
    coordinator.prioritizeReconnect(client);
    host.connected = true;
    host.connectionEpoch += 1;
    coordinator.synchronize({ client, connected: true });
    const read = vi.fn(async () => {});
    const background = coordinator.run("models.list", read, { background: true });
    expect(readRetainedReconnectReply(host)?.runId).toBe("server-run");
    expect(read).not.toHaveBeenCalled();
    row.hasActiveRun = false;
    if (change === "account") {
      vi.spyOn(client, "recoveryScope", "get").mockReturnValue("another-account");
      syncChatSending(host);
    } else if (change === "physical session") {
      host.currentSessionId = "replacement";
    } else {
      host.sessionKey = "agent:main:elsewhere";
      coordinator.setForegroundRoute(host.sessionKey);
      expect(ownsPendingReconnectReply(client, host, "server-run")).toBe(false);
      coordinator.setForegroundPane(host, { sessionKey: host.sessionKey, client, ready: true });
    }
    coordinator.reconcileReply(host);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce(), { timeout: 1_000 });
    await background;
    expect(readRetainedReconnectReply(host)).toBeUndefined();
  },
);

it.each([false, true])(
  "keeps the current send through pre-existing roster lag but not a replacement (catch-up: %s)",
  async (catchUp) => {
    const runId = "new-session-run";
    const sessionId = "current";
    const host = makeChatHost({
      connected: false,
      currentSessionId: sessionId,
      chatQueue: [
        queued("foreground", "Question", 1, "waiting-reconnect", {
          sendRunId: runId,
          sendAttempts: 1,
          sessionId,
        }),
      ],
      requestHandlers: {},
    });
    admitAndSubscribe(host);
    const client = host.client!;
    const row = {
      key: host.sessionKey,
      kind: "direct" as const,
      sessionId: "old",
      updatedAt: 1,
      hasActiveRun: true,
      activeRunIds: ["old-run"],
    };
    const coordinator = createConnectionBootstrapCoordinator();
    onTestFinished(() => coordinator.reset());
    coordinator.setForegroundRoute(host.sessionKey);
    coordinator.setForegroundPane(host, {
      sessionKey: host.sessionKey,
      client,
      ready: true,
      replyHost: host,
      replyRunId: () => reconnectChatRunId(host, row),
      replyScope: () => ({
        ownerKey: outboxOwnerKey(host),
        sessionId: host.currentSessionId ?? row.sessionId,
        rosterSessionId: row.sessionId,
      }),
    });
    coordinator.prioritizeReconnect(client);
    expect(ownsPendingReconnectReply(client, host, runId)).toBe(true);
    host.connected = true;
    coordinator.synchronize({ client, connected: true });
    const read = vi.fn(async () => {});
    const background = coordinator.run("config.get", read, { background: true });
    expect(read).not.toHaveBeenCalled();
    applyChatPendingInputs(
      host,
      { items: [], total: 0 },
      { receipts: [{ runId, state: "consumed", consumedByEventId: "question" }] },
    );
    expect(host.chatQueue).toHaveLength(0);
    coordinator.reconcileReply(host);
    expect(reconnectChatRunId(host, row)).toBe(runId);
    expect(read).not.toHaveBeenCalled();
    if (catchUp) {
      row.sessionId = sessionId;
      row.hasActiveRun = false;
      coordinator.reconcileReply(host);
      expect(read).not.toHaveBeenCalled();
    }
    row.sessionId = catchUp ? "old" : "replacement";
    expect(reconnectChatRunId(host, row)).toBeUndefined();
    coordinator.reconcileReply(host);
    expect(read).toHaveBeenCalledOnce();
    await background;
  },
);

it("hands priority past a discarded unattempted head", async () => {
  const host = makeChatHost({
    connected: false,
    currentSessionId: "physical-session",
    requestHandlers: {},
    chatQueue: [
      queued("first", "First question", 1, "waiting-reconnect", {
        sendRunId: "first-run",
        sendAttempts: 0,
        sessionId: "physical-session",
      }),
      queued("next", "Next question", 2, "waiting-reconnect", {
        sendRunId: "next-run",
        sendAttempts: 0,
        sessionId: "physical-session",
      }),
    ],
  });
  admitAndSubscribe(host);
  const client = host.client!;
  const coordinator = createConnectionBootstrapCoordinator();
  onTestFinished(() => coordinator.reset());
  coordinator.setForegroundRoute(host.sessionKey);
  coordinator.setForegroundPane(host, {
    sessionKey: host.sessionKey,
    client,
    ready: true,
    replyHost: host,
    replyRunId: () => reconnectChatRunId(host),
    replyScope: () => ({
      ownerKey: outboxOwnerKey(host),
      sessionId: host.currentSessionId ?? null,
    }),
    unattemptedSend: (id) =>
      host.chatQueue.some((item) => item.sendRunId === id && item.sendAttempts === 0),
  });
  coordinator.prioritizeReconnect(client);
  host.connected = true;
  host.connectionEpoch += 1;
  coordinator.synchronize({ client, connected: true });
  const read = vi.fn(async () => {});
  const background = coordinator.run("models.list", read, { background: true });
  expect(ownsPendingReconnectReply(client, host, "first-run")).toBe(true);
  removeQueuedMessage(host, "first");
  coordinator.reconcileReply(host);
  expect(ownsPendingReconnectReply(client, host, "next-run")).toBe(true);
  expect(read).not.toHaveBeenCalled();
  coordinator.setForegroundRoute(null);
  await background;
  expect(read).toHaveBeenCalledOnce();
});

it.each([
  "pending receipt",
  "top-level session ID",
  "queued page",
  "later cancellation",
  "cancelled",
  "interrupted",
] as const)(
  "keeps startup work behind a restored foreground input until its outcome: %s",
  async (outcome) => {
    const paint = paintFrames();
    const runId = "restored-run";
    const sessionKey = "agent:main:main";
    const sessionId = "physical-session";
    const pending =
      outcome === "pending receipt" ||
      outcome === "later cancellation" ||
      outcome === "top-level session ID";
    const host = makeChatHost({
      sessionKey,
      connected: false,
      currentSessionId: sessionId,
      chatQueue: [
        queued("restored", "Question", 1, "waiting-reconnect", {
          sendRunId: runId,
          sendAttempts: 1,
          sessionId,
        }),
      ],
      requestHandlers: {
        "chat.history": {
          sessionId,
          sessionInfo:
            outcome === "top-level session ID"
              ? undefined
              : { key: sessionKey, kind: "direct", sessionId, updatedAt: 1 },
          messages: [],
          pendingInputs:
            outcome === "queued page" || outcome === "interrupted"
              ? {
                  items: [
                    {
                      ...input,
                      runId,
                      state: outcome === "queued page" ? "queued" : "interrupted",
                    },
                  ],
                  total: 1,
                }
              : { items: [], total: 0 },
          inputReceipts:
            pending || outcome === "cancelled"
              ? [
                  {
                    runId,
                    state: "pending",
                    ...(outcome === "cancelled" ? { cancelled: true } : {}),
                  },
                ]
              : [],
        },
      },
    });
    admitAndSubscribe(host);
    const client = host.client!;
    const coordinator = createConnectionBootstrapCoordinator();
    onTestFinished(() => coordinator.reset());
    coordinator.setForegroundRoute(host.sessionKey);
    coordinator.setForegroundPane(host, {
      sessionKey: host.sessionKey,
      client,
      ready: true,
      replyHost: host,
      replyRunId: () => reconnectChatRunId(host),
      replyScope: () => ({ ownerKey: outboxOwnerKey(host), sessionId }),
    });
    coordinator.prioritizeReconnect(client);
    host.connected = true;
    host.connectionEpoch += 1;
    coordinator.synchronize({ client, connected: true });
    const reconcile = () => {
      reconcileRetainedReconnectReply(host);
      coordinator.reconcileReply(host);
    };
    host.transcriptLoadingChanged = reconcile;
    const read = vi.fn(async () => {});
    const background = coordinator.run("config.get", read, { background: true });
    expect(read).not.toHaveBeenCalled();
    await loadChatHistory(host);
    reconcile();
    expect(requestCalls(host.request, "chat.history")).toHaveLength(1);
    expect(host.chatQueue).toHaveLength(0);
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
    if (outcome !== "cancelled" && outcome !== "interrupted") {
      expect(read).not.toHaveBeenCalled();
      if (outcome === "later cancellation") {
        applyChatPendingInputs(host, {
          items: [{ ...input, runId, state: "cancelled" }],
          total: 1,
        });
        reconcile();
      } else {
        publishAnswer(host, runId);
        reconcile();
        await vi.waitFor(() => expect(paint.frames.size).toBeGreaterThan(0));
        paint.step();
        expect(read).not.toHaveBeenCalled();
        paint.step();
      }
    }
    expect(read).toHaveBeenCalledOnce();
    await background;
  },
);

it.each(["queue", "roster"] as const)(
  "settles a %s cancellation before recovery storage is ready despite a stale active roster",
  async (source) => {
    const runId = "cancelled-run";
    const sessionKey = "agent:main:main";
    const sessionId = "original";
    const row = {
      key: sessionKey,
      kind: "direct" as const,
      sessionId,
      updatedAt: 1,
      hasActiveRun: true,
      activeRunIds: [runId],
    };
    const host = makeChatHost({
      sessionKey,
      currentSessionId: sessionId,
      connected: false,
      chatQueue:
        source === "queue"
          ? [
              queued("restored", "Question", 1, "waiting-reconnect", {
                sessionId,
                sendAttempts: 1,
                sendRunId: runId,
              }),
            ]
          : [],
      requestHandlers: {
        "chat.startup": {
          messages: [],
          sessionInfo: { ...row, hasActiveRun: false, activeRunIds: [] },
          pendingInputs:
            source === "roster"
              ? { items: [{ ...input, runId, state: "cancelled" }], total: 1 }
              : { items: [], total: 0 },
          inputReceipts: source === "queue" ? [{ runId, state: "pending", cancelled: true }] : [],
        },
      },
    });
    const client = host.client!;
    let ready = false;
    Object.defineProperties(client, {
      recoveryScopeReady: { configurable: true, get: () => ready },
      offlineRecoveryScope: { configurable: true, get: () => client.recoveryScope },
    });
    admitAndSubscribe(host);
    const coordinator = createConnectionBootstrapCoordinator();
    onTestFinished(() => coordinator.reset());
    coordinator.setForegroundRoute(sessionKey);
    coordinator.setForegroundPane(host, {
      sessionKey,
      client,
      ready: true,
      replyHost: host,
      replyRunId: () => reconnectChatRunId(host, row),
      replyScope: () =>
        host.connected && !ready ? undefined : { ownerKey: outboxOwnerKey(host), sessionId },
    });
    coordinator.prioritizeReconnect(client);
    host.connected = true;
    coordinator.synchronize({ client, connected: true });
    const read = vi.fn(async () => {});
    const background = coordinator.run("config.get", read, { background: true });
    expect(ownsPendingReconnectReply(client, host, runId)).toBe(true);
    expect(readRetainedReconnectReply(host)).toBeUndefined();
    await loadChatHistory(host, { startup: true, deferBranches: true });
    expect(requestCalls(host.request, "chat.startup")).toHaveLength(1);
    ready = true;
    coordinator.reconcileReply(host);
    expect(ownsPendingReconnectReply(client, host, runId)).toBe(false);
    expect(read).toHaveBeenCalledOnce();
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
    expect(reconnectChatRunId(host, row)).not.toBe(runId);
    await background;
  },
);

it.each(["cancelled receipt", "interrupted page", "replacement roster"] as const)(
  "releases a retired hold without adopting an unsent follow-up: %s",
  async (reason) => {
    const fromRoster = reason === "replacement roster";
    const runId = "retired-run";
    const sessionId = fromRoster ? undefined : "original";
    const host = makeChatHost({
      connected: false,
      currentSessionId: sessionId,
      requestHandlers: {},
      chatQueue: [
        ...(fromRoster
          ? []
          : [
              queued("first", "Question", 1, "waiting-reconnect", {
                sendRunId: runId,
                sendAttempts: 1,
                sessionId,
              }),
            ]),
        queued("next", "Follow-up", 2, "waiting-reconnect", {
          sendRunId: "next-run",
          sendAttempts: 0,
          sessionId,
        }),
      ],
    });
    admitAndSubscribe(host);
    const client = host.client!;
    const row = {
      key: host.sessionKey,
      kind: "direct" as const,
      sessionId,
      updatedAt: 1,
      hasActiveRun: fromRoster,
      activeRunIds: fromRoster ? [runId] : [],
    };
    const coordinator = createConnectionBootstrapCoordinator();
    onTestFinished(() => coordinator.reset());
    coordinator.setForegroundRoute(host.sessionKey);
    coordinator.setForegroundPane(host, {
      sessionKey: host.sessionKey,
      client,
      ready: true,
      replyHost: host,
      replyRunId: () => reconnectChatRunId(host, row),
      replyScope: () => ({ ownerKey: outboxOwnerKey(host), sessionId: row.sessionId ?? null }),
      unattemptedSend: (id) => id === "next-run",
    });
    coordinator.prioritizeReconnect(client);
    host.connected = true;
    coordinator.synchronize({ client, connected: true });
    const read = vi.fn(async () => {});
    const background = coordinator.run("models.list", read, { background: true });
    expect(ownsPendingReconnectReply(client, host, runId)).toBe(true);
    expect(read).not.toHaveBeenCalled();
    if (fromRoster) {
      row.sessionId = "replacement";
      row.activeRunIds = ["replacement-run"];
    } else if (reason === "interrupted page") {
      applyChatPendingInputs(host, {
        items: [{ ...input, runId, state: "interrupted" }],
        total: 1,
      });
    } else {
      applyChatPendingInputs(
        host,
        { items: [], total: 0 },
        { receipts: [{ runId, state: "pending", cancelled: true }] },
      );
    }
    coordinator.reconcileReply(host);
    expect(host.chatQueue.map((item) => item.id)).toEqual(["next"]);
    expect(ownsPendingReconnectReply(client, host, runId)).toBe(false);
    expect(ownsPendingReconnectReply(client, host, "next-run")).toBe(false);
    expect(read).toHaveBeenCalledOnce();
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
    await background;
  },
);

it.each(["matching", "replacement", "newer summary", "imported answer"] as const)(
  "checks the first history identity before the roster catches up: %s",
  async (outcome) => {
    const paint = paintFrames();
    const sessionKey = "agent:main:current";
    const runId = "roster-run";
    const sessionInfo: GatewaySessionRow = {
      key: sessionKey,
      kind: "direct",
      sessionId: "identified",
      updatedAt: 2,
      status: "done",
      hasActiveRun: false,
      lastRunId: outcome === "matching" ? runId : "unrelated-run",
    };
    const messages =
      outcome === "newer summary" || outcome === "imported answer"
        ? [
            {
              role: "assistant",
              content: "The held answer",
              stopReason: "stop",
              __openclaw: {
                id: "answer",
                seq: 2,
                runId,
                runTerminal: true,
                ...(outcome === "imported answer" ? { importedFrom: "external" } : {}),
              },
            },
            {
              role: "assistant",
              content: "Later answer",
              stopReason: "stop",
              __openclaw: { id: "later", seq: 4, runId: "unrelated-run", runTerminal: true },
            },
          ]
        : [];
    const host = makeChatHost({
      sessionKey,
      connected: false,
      currentSessionId: undefined,
      requestHandlers: { "chat.startup": { messages, sessionInfo } },
    });
    admitAndSubscribe(host);
    let row: GatewaySessionRow | undefined = {
      key: sessionKey,
      kind: "direct",
      updatedAt: 1,
      hasActiveRun: true,
      activeRunIds: [runId],
    };
    const client = host.client!;
    const coordinator = createConnectionBootstrapCoordinator();
    onTestFinished(() => coordinator.reset());
    coordinator.setForegroundRoute(sessionKey);
    coordinator.setForegroundPane(host, {
      sessionKey,
      client,
      ready: true,
      replyHost: host,
      replyRunId: () => reconnectChatRunId(host, row),
      replyScope: () => ({
        ownerKey: outboxOwnerKey(host),
        sessionId: host.currentSessionId ?? row?.sessionId ?? null,
        rosterSessionId: row?.sessionId,
      }),
    });
    coordinator.prioritizeReconnect(client);
    host.connected = true;
    coordinator.synchronize({ client, connected: true });
    host.transcriptLoadingChanged = () => {
      reconcileRetainedReconnectReply(host);
      coordinator.reconcileReply(host);
    };
    const read = vi.fn(async () => {});
    const background = coordinator.run("models.list", read, { background: true });
    expect(readRetainedReconnectReply(host)?.sessionId).toBeNull();
    row = undefined;
    await loadChatHistory(host, { startup: true, deferBranches: true });
    expect(host.currentSessionId).toBe(sessionInfo.sessionId);
    row = sessionInfo;
    coordinator.reconcileReply(host);
    if (outcome === "matching") {
      expect(read).not.toHaveBeenCalled();
      expect(readRetainedReconnectReply(host)?.runId).toBe(runId);
      coordinator.reset();
    } else if (outcome === "newer summary") {
      expect(host.chatMessages).toHaveLength(2);
      expect(read).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(paint.frames.size).toBeGreaterThan(0));
      paint.step();
      expect(read).not.toHaveBeenCalled();
      paint.step();
      expect(read).toHaveBeenCalledOnce();
    } else {
      expect(read).toHaveBeenCalledOnce();
      expect(readRetainedReconnectReply(host)).toBeUndefined();
    }
    await background;
  },
);

it.each(["legacy", "captured"])(
  "keeps validation behind an already scheduled answer paint for a %s retry",
  async (kind) => {
    const paint = paintFrames();
    const sessionKey = "agent:main:main:thread:$Ab";
    const stored = sessionKey.toLowerCase();
    const sessionId = "physical-session";
    const runId = "restored-run";
    const ack = createDeferred<{ runId: string; status: "ok" }>();
    onTestFinished(() => {
      ack.resolve({ runId, status: "ok" });
    });
    const host = makeChatHost({
      sessionKey,
      connected: false,
      currentSessionId: sessionId,
      chatQueue: [
        queued("restore", "Question", 1, "waiting-reconnect", {
          sendRunId: runId,
          sendAttempts: 1,
          sessionId,
          sessionKey: stored,
          routingSessionKey: kind === "captured" ? sessionKey : undefined,
        }),
      ],
      requestHandlers: {
        "chat.send": () => ack.promise,
        "chat.history": { sessionId, messages: [] },
        "chat.startup": {
          messages: [
            {
              role: "assistant",
              content: "Saved answer",
              stopReason: "stop",
              __openclaw: { id: "answer", seq: 2, runId, runTerminal: true },
            },
          ],
          sessionInfo: {
            sessionId,
            key: sessionKey,
            kind: "direct",
            updatedAt: 2,
            status: "done",
            hasActiveRun: false,
            lastRunId: runId,
            activeLeafEntryId: "answer",
          },
        },
      },
    });
    admitAndSubscribe(host);
    const client = host.client!;
    const coordinator = createConnectionBootstrapCoordinator();
    onTestFinished(() => coordinator.reset());
    coordinator.setForegroundRoute(sessionKey);
    coordinator.setForegroundPane(host, {
      sessionKey,
      client,
      ready: true,
      replyHost: host,
      replyRunId: () => reconnectChatRunId(host),
    });
    coordinator.prioritizeReconnect(client);
    host.connected = true;
    coordinator.synchronize({ client, connected: true });
    expect(ownsPendingReconnectReply(client, host, runId)).toBe(true);
    host.transcriptLoadingChanged = () => {
      reconcileRetainedReconnectReply(host);
      coordinator.reconcileReply(host);
    };
    const delivery = sendQueuedChatMessage(
      host,
      "restore",
      { routingSessionKey: sessionKey },
      stored,
    );
    await vi.waitFor(() => expect(requestCalls(host.request, "chat.send")).toHaveLength(1));
    expect(requestCalls(host.request, "chat.send")[0]![1]).toMatchObject({
      sessionKey: kind === "captured" ? sessionKey : stored,
      idempotencyKey: runId,
      sessionId,
    });
    await loadChatHistory(host, { startup: true, deferBranches: true });
    await vi.waitFor(() => expect(paint.frames.size).toBeGreaterThan(0));
    expect(readRetainedReconnectReply(host)?.paintScheduled).toBe(true);
    ack.resolve({ runId, status: "ok" });
    await delivery;
    await vi.dynamicImportSettled();
    expect(requestCalls(host.request, "chat.history")).toHaveLength(0);
    paint.step();
    expect(requestCalls(host.request, "chat.history")).toHaveLength(0);
    paint.step();
    await vi.waitFor(() => expect(requestCalls(host.request, "chat.history")).toHaveLength(1));
    expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
  },
);

it.each(["matched", "another input", "wrong target", "imported", "no target"] as const)(
  "follows only the committed steer into the run that answered it: %s",
  async (mode) => {
    const paint = paintFrames();
    const sessionKey = "agent:main:commute";
    const sessionId = "physical-session";
    const runId = "active-run";
    const sendId = "steer-send";
    const row: GatewaySessionRow = {
      key: sessionKey,
      kind: "direct",
      sessionId,
      updatedAt: 1,
      hasActiveRun: true,
      activeRunIds: [runId],
    };
    const host = makeChatHost({
      connected: false,
      sessionKey,
      currentSessionId: sessionId,
      chatQueue: [
        queued("steer", "Also check the return train", 1, "waiting-reconnect", {
          sessionKey,
          sessionId,
          sendRunId: sendId,
          sendAttempts: 1,
          queueMode: "steer",
        }),
      ],
      requestHandlers: {
        "chat.startup": () => {
          Object.assign(row, {
            updatedAt: 2,
            status: "done",
            hasActiveRun: false,
            activeRunIds: [],
            lastRunId: runId,
          });
          return {
            sessionInfo: row,
            messages: [
              {
                role: "user",
                content: "Find my train",
                __openclaw: { id: "first", seq: 1, idempotencyKey: "active-run:user" },
              },
              {
                role: "user",
                content: "Also check the return train",
                __openclaw: {
                  id: "steer",
                  seq: 2,
                  idempotencyKey: mode === "another input" ? "another:user" : "steer-send:user",
                  ...(mode === "no target"
                    ? {}
                    : { steerTargetRunId: mode === "wrong target" ? "another-run" : runId }),
                  ...(mode === "imported" ? { importedFrom: "external" } : {}),
                },
              },
              {
                role: "assistant",
                content: "At noon, returning at six.",
                stopReason: "stop",
                __openclaw: { id: "answer", seq: 3, runId, runTerminal: true },
              },
            ],
            inputReceipts: [{ runId: sendId, state: "consumed", consumedByEventId: "steer" }],
          };
        },
      },
    });
    admitAndSubscribe(host);
    const client = host.client!;
    const coordinator = createConnectionBootstrapCoordinator();
    onTestFinished(() => coordinator.reset());
    coordinator.setForegroundRoute(sessionKey);
    coordinator.setForegroundPane(host, {
      sessionKey,
      client,
      ready: true,
      replyHost: host,
      replyRunId: () => reconnectChatRunId(host, row),
      replyScope: () => ({ ownerKey: outboxOwnerKey(host), sessionId }),
    });
    coordinator.prioritizeReconnect(client);
    host.connected = true;
    coordinator.synchronize({ client, connected: true });
    host.transcriptLoadingChanged = () => {
      reconcileRetainedReconnectReply(host);
      coordinator.reconcileReply(host);
    };
    const read = vi.fn(async () => {});
    const wait = coordinator.run("models.list", read, { background: true });
    expect(ownsPendingReconnectReply(client, host, sendId)).toBe(true);
    await loadChatHistory(host, { startup: true, deferBranches: true });
    expect(host.chatQueue).toHaveLength(0);
    expect(
      getChatSessionProjection(host).entries.filter(
        (entry) =>
          entry.identity?.role === "assistant" && host.chatMessages.includes(entry.message),
      ),
    ).toHaveLength(1);
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
    expect(read).not.toHaveBeenCalled();
    if (mode === "matched") {
      await vi.waitFor(() => expect(paint.frames.size).toBeGreaterThan(0));
      paint.step();
      expect(read).not.toHaveBeenCalled();
      paint.step();
      expect(read).toHaveBeenCalledOnce();
    } else {
      expect(paint.frames.size).toBe(0);
      coordinator.reset();
    }
    await wait;
  },
);

it("requires a matching, terminal, current history answer before paint", async () => {
  const paint = paintFrames();
  const h = harness();
  acceptHistory(h.host);
  publishAnswer(h.host, "another-run");
  h.reconcile();
  expect(paint.frames.size).toBe(0);
  publishAnswer(h.host, h.runId, { partial: true });
  h.reconcile();
  expect(paint.frames.size).toBe(0);
  publishAnswer(h.host, h.runId);
  acceptHistory(h.host, "retired-session");
  h.reconcile();
  expect(paint.frames.size).toBe(0);
  expect(h.read).not.toHaveBeenCalled();
  acceptHistory(h.host);
  h.reconcile();
  await vi.waitFor(() => expect(paint.frames.size).toBeGreaterThan(0));
  paint.step();
  expect(h.read).not.toHaveBeenCalled();
  paint.step();
  await h.background;
  expect(h.read).toHaveBeenCalledOnce();
});

it("retains the same selected run across an ordinary reconnect", async () => {
  const paint = paintFrames();
  const h = harness();
  h.host.connected = false;
  h.coordinator.synchronize({ client: h.client, connected: false });
  await h.background;
  expect(h.read).not.toHaveBeenCalled();
  expect(readRetainedReconnectReply(h.host)?.runId).toBe(h.runId);
  h.host.connectionEpoch += 1;
  h.host.connected = true;
  h.coordinator.setForegroundPane(h.host, h.pane);
  h.coordinator.prioritizeReconnect(h.client);
  h.coordinator.synchronize({ client: h.client, connected: true });
  const read = vi.fn(async () => {});
  const background = h.coordinator.run("next-inventory", read, { background: true });
  expect(read).not.toHaveBeenCalled();
  acceptHistory(h.host);
  publishAnswer(h.host, h.runId);
  h.reconcile();
  await vi.waitFor(() => expect(paint.frames.size).toBeGreaterThan(0));
  paint.step();
  expect(read).not.toHaveBeenCalled();
  paint.step();
  await background;
  expect(read).toHaveBeenCalledOnce();
});

it.each([false, true])(
  "retires an expired reply before a later send (reconnected: %s)",
  async (reconnected) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const h = harness();
    let waiting = h.background;
    let read = h.read;
    vi.advanceTimersByTime(10_000);
    if (reconnected) {
      h.host.connected = false;
      h.coordinator.synchronize({ client: h.client, connected: false });
      await waiting;
      expect(read).not.toHaveBeenCalled();
      h.host.connectionEpoch += 1;
      h.host.connected = true;
      h.coordinator.setForegroundPane(h.host, h.pane);
      h.coordinator.prioritizeReconnect(h.client);
      h.coordinator.synchronize({ client: h.client, connected: true });
      read = vi.fn(async () => {});
      waiting = h.coordinator.run("next-inventory", read, { background: true });
    }
    vi.advanceTimersByTime(109_999);
    expect(reconnectChatRunId(h.host)).toBe(h.runId);
    expect(read).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await waiting;
    expect(read).toHaveBeenCalledOnce();
    h.host.chatQueue = [
      queued("later", "Next question", 2, "waiting-reconnect", {
        sendRunId: "later-run",
        sendAttempts: 0,
        sessionId: "physical-session",
      }),
    ];
    expect(reconnectChatRunId(h.host)).toBe("later-run");
    h.coordinator.prioritizeReconnect(h.client, { host: h.host, runId: "later-run" });
    const laterRead = vi.fn(async () => {});
    const later = h.coordinator.run("later-inventory", laterRead, { background: true });
    expect(laterRead).not.toHaveBeenCalled();
    h.coordinator.setForegroundRoute(null);
    await later;
    expect(laterRead).toHaveBeenCalledOnce();
  },
);

it.each([false, true])(
  "hands priority to a newer active turn without losing an old pending paint (old paint: %s)",
  async (oldPaint) => {
    const paint = paintFrames();
    const h = harness();
    if (oldPaint) {
      acceptHistory(h.host);
      publishAnswer(h.host, h.runId);
      h.reconcile();
      await vi.waitFor(() => expect(paint.frames.size).toBeGreaterThan(0));
    }
    h.host.chatRunId = "later-run";
    h.reconcile();
    expect(reconnectChatRunId(h.host)).toBe("later-run");
    expect(ownsPendingReconnectReply(h.client, h.host, "later-run")).toBe(true);
    expect(h.read).not.toHaveBeenCalled();
    if (oldPaint) {
      expect(h.host.chatMessages).toEqual(
        expect.arrayContaining([expect.objectContaining({ content: "A reply" })]),
      );
      paint.step();
      paint.step();
      expect(h.read).not.toHaveBeenCalled();
      expect(ownsPendingReconnectReply(h.client, h.host, "later-run")).toBe(true);
    }
    retainReconnectReply(
      h.host,
      "later-run",
      { sessionKey: h.sessionKey },
      h.sessionKey,
      "physical-session",
    );
    acceptHistory(h.host);
    publishAnswer(h.host, "later-run");
    h.reconcile();
    await vi.waitFor(() => expect(paint.frames.size).toBeGreaterThan(0));
    paint.step();
    expect(h.read).not.toHaveBeenCalled();
    paint.step();
    await h.background;
    expect(h.read).toHaveBeenCalledOnce();
  },
);

it.each(["automatic", "explicit", "reset"] as const)(
  "carries presence waiters across a foreground handoff: %s",
  async (outcome) => {
    const h = harness();
    const requestSnapshot = vi.fn(async () => ({
      reset: true as const,
      version: 1,
      keys: [],
      presence: [],
    }));
    const observer = createGatewayPresenceObserver({
      requestSnapshot,
      publish: vi.fn(),
      onError: vi.fn(),
    });
    observer.synchronize(h.client);
    const first = pendingReconnectReply(h.client);
    expect(first).toBeDefined();
    observer.deferUntil(first);
    h.host.chatRunId = "later-run";
    h.reconcile();
    expect(ownsPendingReconnectReply(h.client, h.host, "later-run")).toBe(true);
    await Promise.resolve();
    expect(requestSnapshot).not.toHaveBeenCalled();
    if (outcome === "reset") {
      h.coordinator.reset();
      expect(await first).toBe(false);
      expect(requestSnapshot).not.toHaveBeenCalled();
      return;
    }
    if (outcome === "explicit") {
      observer.resume();
      expect(requestSnapshot).toHaveBeenCalledOnce();
    }
    h.coordinator.setForegroundRoute(null);
    expect(await first).toBe(true);
    await h.background;
    expect(requestSnapshot).toHaveBeenCalledOnce();
  },
);

const retryValidationScopes = [
  "current",
  "connected",
  "connection",
  "account",
  "physical session",
  "navigation",
  "reset",
] as const;

it.each(retryValidationScopes)(
  "waits for committed reply paint before retry validation: %s",
  async (change) => {
    const paint = paintFrames();
    const h = harness(change === "connected" ? "connected" : "reconnect");
    const sessionId = "physical-session";
    h.host.request.mockImplementation(async () => ({ messages: [], sessionId }));
    acceptHistory(h.host);
    publishAnswer(h.host, h.runId);
    h.reconcile();
    await vi.waitFor(() => expect(paint.frames.size).toBeGreaterThan(0));
    const validation = refreshChatHistoryAfterRetry(
      h.host,
      sessionId,
      h.runId,
      captureOutboxPayloadOwner(h.host, { sessionKey: h.sessionKey }),
    );
    await vi.dynamicImportSettled();
    expect(requestCalls(h.host.request, "chat.history")).toHaveLength(0);
    paint.step();
    expect(requestCalls(h.host.request, "chat.history")).toHaveLength(0);
    if (change === "connection") {
      h.host.connectionEpoch += 1;
    } else if (change === "account") {
      vi.spyOn(h.client, "recoveryScope", "get").mockReturnValue("another-account");
    } else if (change === "physical session") {
      h.host.currentSessionId = "replacement";
    } else if (change === "navigation") {
      h.host.sessionKey = "agent:main:elsewhere";
    } else if (change === "reset") {
      resetChatHistoryProjection(h.host);
    }
    paint.step();
    const current = change === "current" || change === "connected";
    if (!current) {
      h.coordinator.setForegroundRoute(null);
    }
    await validation;
    expect(requestCalls(h.host.request, "chat.history")).toHaveLength(current ? 1 : 0);
  },
);

it.each(["paint", "deadline"] as const)(
  "releases direct and scheduled waiters despite an unsent successor at %s",
  async (boundary) => {
    if (boundary === "deadline") {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
    }
    const paint = paintFrames();
    const h = harness();
    const reply = pendingReconnectReply(h.client);
    expect(reply).toBeDefined();
    h.host.chatQueue = [
      queued("next-item", "Next question", 2, "waiting-reconnect", {
        sendRunId: "queued-run",
        sendAttempts: 0,
        sessionId: "physical-session",
      }),
    ];
    h.reconcile();
    expect(h.read).not.toHaveBeenCalled();
    if (boundary === "deadline") {
      vi.advanceTimersByTime(120_000);
    } else {
      acceptHistory(h.host);
      publishAnswer(h.host, h.runId);
      h.reconcile();
      await vi.waitFor(() => expect(paint.frames.size).toBeGreaterThan(0));
      paint.step();
      expect(h.read).not.toHaveBeenCalled();
      paint.step();
    }
    expect(ownsPendingReconnectReply(h.client, h.host, "queued-run")).toBe(false);
    expect(h.read).toHaveBeenCalledOnce();
    expect(await reply).toBe(true);
    await h.background;
    expect(reconnectChatRunId(h.host)).toBe("queued-run");
    expect(h.host.chatQueue[0]?.sendAttempts).toBe(0);
  },
);

it("releases after the first queued prompt sends and paints without adopting its unsent successor", async () => {
  const paint = paintFrames();
  const runId = "first-run";
  const sessionId = "physical-session";
  const host = makeChatHost({
    currentSessionId: sessionId,
    connected: false,
    requestHandlers: {},
    chatQueue: [
      queued("first", "Question", 1, "waiting-reconnect", {
        sendRunId: runId,
        sendAttempts: 0,
        sessionId,
      }),
      queued("next", "Follow-up", 2, "waiting-reconnect", {
        sendRunId: "next-run",
        sendAttempts: 0,
        sessionId,
      }),
    ],
  });
  admitAndSubscribe(host);
  const client = host.client!;
  const coordinator = createConnectionBootstrapCoordinator();
  onTestFinished(() => coordinator.reset());
  coordinator.setForegroundRoute(host.sessionKey);
  coordinator.setForegroundPane(host, {
    sessionKey: host.sessionKey,
    client,
    ready: true,
    replyHost: host,
    replyRunId: () => reconnectChatRunId(host),
    replyScope: () => ({ ownerKey: outboxOwnerKey(host), sessionId }),
    unattemptedSend: (id) =>
      host.chatQueue.some((item) => item.sendRunId === id && item.sendAttempts === 0),
  });
  coordinator.prioritizeReconnect(client);
  host.connected = true;
  coordinator.synchronize({ client, connected: true });
  const reconcile = () => {
    reconcileRetainedReconnectReply(host);
    coordinator.reconcileReply(host);
  };
  host.transcriptLoadingChanged = reconcile;
  const first = pendingReconnectDispatch(client);
  expect(first?.runId).toBe(runId);
  const read = vi.fn(async () => {});
  const wait = coordinator.run("models.list", read, { background: true });
  host.request.mockImplementation(async (method, _params, options) => {
    if (method === "chat.send") {
      options?.onSent?.("request");
      return { status: "started", runId };
    }
    return {};
  });
  await requestChatSend(host, { message: "Question", runId, sessionId, requireIdle: true });
  await expect(first?.ready).resolves.toBe(true);
  expect(pendingReconnectDispatch(client)).toBeUndefined();
  applyChatPendingInputs(
    host,
    { items: [], total: 0 },
    { receipts: [{ runId, state: "consumed", consumedByEventId: "question" }] },
  );
  expect(host.chatQueue.map((item) => item.id)).toEqual(["next"]);
  acceptHistory(host);
  publishAnswer(host, runId);
  reconcile();
  await vi.waitFor(() => expect(paint.frames.size).toBeGreaterThan(0));
  paint.step();
  expect(read).not.toHaveBeenCalled();
  paint.step();
  expect(ownsPendingReconnectReply(client, host, "next-run")).toBe(false);
  expect(read).toHaveBeenCalledOnce();
  await wait;
  expect(host.chatQueue[0]?.sendAttempts).toBe(0);
  expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
});

it("hands priority to a newer sending turn but not an unattempted queued turn", async () => {
  const h = harness();
  const later = queued("later", "Next question", 2, "waiting-reconnect", {
    sendRunId: "later-run",
    sendAttempts: 0,
    sessionId: "physical-session",
  });
  h.host.chatQueue = [later];
  h.reconcile();
  expect(reconnectChatRunId(h.host)).toBe(h.runId);
  expect(h.read).not.toHaveBeenCalled();
  h.host.chatQueue = [
    {
      ...later,
      queueMode: "steer",
      sendState: "sending",
      sendAttempts: 1,
      sendRequestStartedAtMs: 1,
    },
  ];
  h.reconcile();
  expect(reconnectChatRunId(h.host)).toBe(h.runId);
  h.host.chatQueue = [
    { ...later, sendState: "sending", sendAttempts: 1, sendRequestStartedAtMs: 1 },
  ];
  h.reconcile();
  expect(reconnectChatRunId(h.host)).toBe("later-run");
  expect(ownsPendingReconnectReply(h.client, h.host, "later-run")).toBe(true);
  expect(h.read).not.toHaveBeenCalled();
  h.coordinator.setForegroundRoute(null);
  await h.background;
  expect(h.read).toHaveBeenCalledOnce();
});

it.each(["connected", "reconnect"] as const)("hands off priority at send: %s", async (origin) => {
  const h = harness(origin);
  h.host.chatQueue = [
    queued("later", "Next question", 2, "sending", {
      sendRunId: "later-run",
      sendAttempts: 1,
      sendRequestStartedAtMs: 1,
      sessionId: "physical-session",
    }),
  ];
  h.host.onChatSendDispatched = (client, runId) =>
    h.coordinator.prioritizeReconnect(client, { host: h.host, runId });
  h.host.request.mockImplementation(async (method, _params, options) => {
    if (method === "chat.send") {
      options?.onSent?.("request");
      return { status: "started", runId: "later-run" };
    }
    return {};
  });
  const ack = await requestChatSend(h.host, { runId: "later-run", message: "Next question" });
  expect(ack).toMatchObject({ status: "started", runId: "later-run" });
  expect(ownsPendingReconnectReply(h.client, h.host, "later-run")).toBe(true);
  const roster = vi.fn(async () => {});
  const refresh = h.coordinator.run("sessions.list", roster, { background: "startup" });
  expect(roster).toHaveBeenCalledTimes(origin === "connected" ? 1 : 0);
  expect(h.read).not.toHaveBeenCalled();
  h.coordinator.setForegroundRoute(null);
  await Promise.all([h.background, refresh]);
  expect(roster).toHaveBeenCalledOnce();
  expect(h.read).toHaveBeenCalledOnce();
});

it("transfers an expiring hold to a newer in-flight turn before draining work", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const h = harness();
  vi.advanceTimersByTime(119_999);
  h.host.chatRunId = "later-run";
  vi.advanceTimersByTime(1);
  expect(h.read).not.toHaveBeenCalled();
  expect(ownsPendingReconnectReply(h.client, h.host, "later-run")).toBe(true);
  h.coordinator.setForegroundRoute(null);
  await h.background;
  expect(h.read).toHaveBeenCalledOnce();
});

it.each(["account", "physical session"] as const)(
  "does not hand an old hold into a changed %s",
  async (change) => {
    const h = harness();
    if (change === "account") {
      vi.spyOn(h.client, "recoveryScope", "get").mockReturnValue("another-account");
      syncChatSending(h.host);
    } else {
      h.host.currentSessionId = "another-session";
    }
    h.host.chatRunId = "later-run";
    h.reconcile();
    await h.background;
    expect(h.read).toHaveBeenCalledOnce();
    expect(ownsPendingReconnectReply(h.client, h.host, "later-run")).toBe(false);
  },
);

it.each(["account", "navigation", "physical session"] as const)(
  "retires the hold when the selected %s changes",
  async (change) => {
    const h = harness();
    if (change === "account") {
      vi.spyOn(h.client, "recoveryScope", "get").mockReturnValue("another-account");
      syncChatSending(h.host);
    } else if (change === "navigation") {
      h.host.sessionKey = "agent:main:other";
    } else {
      h.host.currentSessionId = "another-session";
    }
    h.coordinator.reconcileReply(h.host);
    await vi.waitFor(() => expect(h.read).toHaveBeenCalledOnce(), { timeout: 1_000 });
    await h.background;
    expect(h.read).toHaveBeenCalledOnce();
    expect(readRetainedReconnectReply(h.host)).toBeUndefined();
  },
);

it("does not release a replacement turn from an old paint callback", async () => {
  const paint = paintFrames();
  const h = harness();
  acceptHistory(h.host);
  publishAnswer(h.host, h.runId);
  h.reconcile();
  await vi.waitFor(() => expect(readRetainedReconnectReply(h.host)?.paintScheduled).toBe(true));
  await vi.waitFor(() => expect(paint.frames.size).toBeGreaterThan(0));
  clearRetainedReconnectReply(h.host);
  await h.background;
  const nextSession = "agent:main:replacement";
  h.host.sessionKey = nextSession;
  h.host.chatQueue = [
    queued("replacement", "Next question", 3, "waiting-reconnect", {
      sendRunId: "replacement-run",
      sendAttempts: 1,
    }),
  ];
  h.coordinator.setForegroundRoute(nextSession);
  h.coordinator.setForegroundPane(h.host, { ...h.pane, sessionKey: nextSession });
  h.coordinator.prioritizeReconnect(h.client);
  const nextRead = vi.fn(async () => {});
  const background = h.coordinator.run("replacement-inventory", nextRead, { background: true });
  paint.step();
  paint.step();
  expect(nextRead).not.toHaveBeenCalled();
  h.coordinator.reset();
  await background;
  expect(nextRead).not.toHaveBeenCalled();
});

it.each([
  ["reset", false],
  ["reset", true],
  ["branch-switch", false],
  ["branch-switch", true],
] as const)(
  "retires a held reply when a matching %s event changes the selected history (retained: %s)",
  async (reason, retained) => {
    const sessionKey = "agent:main:accepted-inputs";
    const runId = "reset-run";
    const host = makeChatPageHost({
      sessionKey,
      currentSessionId: "physical-session",
      chatQueue: [
        queued("reset", "Question", 1, "waiting-reconnect", {
          sendRunId: runId,
          sendAttempts: 1,
          sessionId: "physical-session",
        }),
      ],
      requestHandlers: { "chat.history": { messages: [], sessionId: "physical-session" } },
    });
    admitHostQueueItems(host);
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    const coordinator = createConnectionBootstrapCoordinator();
    onTestFinished(() => coordinator.reset());
    const client = host.client!;
    coordinator.setForegroundRoute(sessionKey);
    coordinator.setForegroundPane(host, {
      sessionKey,
      client,
      ready: true,
      replyHost: host,
      replyRunId: () => reconnectChatRunId(host),
    });
    coordinator.prioritizeReconnect(client);
    coordinator.synchronize({ client, connected: true });
    const read = vi.fn(async () => {});
    const background = coordinator.run("reset-inventory", read, { background: true });
    if (retained) {
      retainReconnectReply(host, runId, { sessionKey }, sessionKey, "physical-session");
      expect(readRetainedReconnectReply(host)?.runId).toBe(runId);
    } else {
      expect(readRetainedReconnectReply(host)).toBeUndefined();
    }
    expect(read).not.toHaveBeenCalled();
    handlePageGatewayEvent(
      host,
      {
        type: "event",
        event: "sessions.changed",
        payload: { key: sessionKey, sessionId: "physical-session", reason },
      },
      () => false,
    );
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce(), { timeout: 1_000 });
    await background;
    expect(readRetainedReconnectReply(host)).toBeUndefined();
  },
);

it.each(["final", "aborted", "error"] as const)(
  "holds the matching live %s until its outcome is painted",
  async (outcome) => {
    const paint = paintFrames();
    const sessionKey = "agent:main:accepted-inputs";
    const runId = "live-run";
    const host = makeChatPageHost({
      sessionKey,
      currentSessionId: "physical-session",
      chatRunId: runId,
      chatQueue: [
        queued("live", "Question", 1, "sending", {
          sendRunId: runId,
          sendAttempts: 1,
          sessionId: "physical-session",
        }),
      ],
      requestHandlers: { "chat.history": { messages: [], sessionId: "physical-session" } },
    });
    host.renderLifecycle.afterCommit = (effect) => {
      let active = true;
      queueMicrotask(() => {
        if (active) {
          effect(() => {});
        }
      });
      return () => {
        active = false;
      };
    };
    admitHostQueueItems(host);
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    const coordinator = createConnectionBootstrapCoordinator();
    onTestFinished(() => coordinator.reset());
    const client = host.client!;
    coordinator.setForegroundRoute(sessionKey);
    coordinator.setForegroundPane(host, {
      sessionKey,
      client,
      ready: true,
      replyHost: host,
      replyRunId: () => reconnectChatRunId(host),
    });
    coordinator.prioritizeReconnect(client);
    coordinator.synchronize({ client, connected: true });
    const reconcile = () => {
      reconcileRetainedReconnectReply(host);
      coordinator.reconcileReply(host);
    };
    host.transcriptLoadingChanged = reconcile;
    const read = vi.fn(async () => {});
    const background = coordinator.run("live-inventory", read, { background: true });
    expect(host.chatRunId).toBe(runId);
    handleChatLiveEvent(host, {
      type: "event",
      event: "chat",
      payload: {
        sessionKey,
        runId,
        state: outcome,
        seq: 3,
        ...(outcome === "final"
          ? {
              message: {
                role: "assistant",
                content: "Live answer",
                stopReason: "stop",
                __openclaw: { id: "answer", seq: 2, runId },
              },
            }
          : outcome === "error"
            ? { errorMessage: "The run failed" }
            : {}),
      },
    });
    await vi.waitFor(() => expect(host.chatRunId).toBeNull(), { timeout: 1_000 });
    expect(readRetainedReconnectReply(host)?.runId).toBe(runId);
    expect(read).not.toHaveBeenCalled();
    reconcile();
    await vi.waitFor(() => expect(readRetainedReconnectReply(host)?.paintScheduled).toBe(true), {
      timeout: 1_000,
    });
    await vi.waitFor(() => expect(paint.frames.size).toBeGreaterThan(0), { timeout: 1_000 });
    paint.step();
    expect(read).not.toHaveBeenCalled();
    paint.step();
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce(), { timeout: 1_000 });
    await background;
  },
);

function silentHarness(roster?: GatewaySessionRow) {
  const sessionKey = "agent:main:accepted-inputs";
  const runId = "silent-run";
  const host = makeChatPageHost({
    sessionKey,
    currentSessionId: roster ? undefined : "physical-session",
    chatRunId: roster ? null : runId,
    chatQueue: roster
      ? []
      : [
          queued("silent", "Question", 1, "sending", {
            sendRunId: runId,
            sendAttempts: 1,
            sessionId: "physical-session",
          }),
        ],
    requestHandlers: { "chat.history": { messages: [], sessionId: "physical-session" } },
  });
  host.renderLifecycle.afterCommit = (effect) => {
    let active = true;
    queueMicrotask(() => {
      if (active) {
        effect(() => {});
      }
    });
    return () => {
      active = false;
    };
  };
  admitHostQueueItems(host);
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  const coordinator = createConnectionBootstrapCoordinator();
  onTestFinished(() => coordinator.reset());
  const client = host.client!;
  coordinator.setForegroundRoute(sessionKey);
  coordinator.setForegroundPane(host, {
    sessionKey,
    client,
    ready: true,
    replyHost: host,
    replyRunId: () => reconnectChatRunId(host, roster),
    replyScope: () =>
      host.connected && !client.recoveryScopeReady
        ? undefined
        : {
            ownerKey: outboxOwnerKey(host),
            sessionId: host.currentSessionId ?? roster?.sessionId ?? null,
          },
  });
  coordinator.prioritizeReconnect(client);
  coordinator.synchronize({ client, connected: true });
  host.transcriptLoadingChanged = () => {
    reconcileRetainedReconnectReply(host);
    coordinator.reconcileReply(host);
  };
  const read = vi.fn(async () => {});
  const background = coordinator.run("silent-inventory", read, { background: true });
  return { host, client, coordinator, runId, sessionKey, read, background };
}

function silentLifecycleEvent(h: ReturnType<typeof silentHarness>) {
  const data: Record<string, unknown> = {
    phase: "end",
    aborted: false,
    executionSettled: true,
    terminalReply: { disposition: "silent" },
  };
  return {
    type: "event" as const,
    event: "agent",
    payload: {
      runId: h.runId,
      sessionKey: h.sessionKey,
      sessionId: "physical-session",
      stream: "lifecycle",
      seq: 10,
      ts: 1,
      data,
    },
  };
}

function emptyFinal(h: ReturnType<typeof silentHarness>) {
  handleChatLiveEvent(h.host, {
    type: "event",
    event: "chat",
    payload: { sessionKey: h.sessionKey, runId: h.runId, state: "final", seq: 11 },
  });
}

it.each(["physical-session", "other-session", undefined])(
  "handles a silent lifecycle before history hydration using the known roster identity %s",
  async (sessionId) => {
    const paint = paintFrames();
    const row = {
      key: "agent:main:accepted-inputs",
      kind: "direct" as const,
      sessionId,
      updatedAt: 1,
      hasActiveRun: true,
      activeRunIds: ["silent-run"],
    };
    const h = silentHarness(row);
    expect(h.host.currentSessionId).toBeUndefined();
    expect(readRetainedReconnectReply(h.host)?.runId).toBe(h.runId);
    handleChatLiveEvent(h.host, silentLifecycleEvent(h));
    expect(h.read).not.toHaveBeenCalled();
    if (sessionId !== "physical-session") {
      expect(readRetainedReconnectReply(h.host)?.silentTerminalEpoch).toBeUndefined();
      h.coordinator.reset();
      await h.background;
      expect(h.read).not.toHaveBeenCalled();
      return;
    }
    expect(readRetainedReconnectReply(h.host)?.silentTerminalEpoch).toBe(h.host.connectionEpoch);
    row.hasActiveRun = false;
    emptyFinal(h);
    await vi.waitFor(() => expect(paint.frames.size).toBeGreaterThan(0));
    paint.step();
    expect(h.read).not.toHaveBeenCalled();
    paint.step();
    await vi.waitFor(() => expect(h.read).toHaveBeenCalledOnce());
    await h.background;
  },
);

it.each([
  ["cancelled", false],
  ["interrupted", false],
  ["cancelled", true],
  ["interrupted", true],
  ["receipt", true],
  ["receipt", "after deadline"],
] as const)(
  "does not re-adopt a foreground run stopped by %s (stale roster: %s)",
  async (state, stale) => {
    const row = {
      key: "agent:main:accepted-inputs",
      kind: "direct" as const,
      sessionId: "physical-session",
      updatedAt: 1,
      hasActiveRun: true,
      activeRunIds: ["silent-run"],
    };
    const h = silentHarness(row);
    expect(readRetainedReconnectReply(h.host)?.runId).toBe(h.runId);
    expect(h.read).not.toHaveBeenCalled();
    if (state === "receipt") {
      applyChatPendingInputs(
        h.host,
        { items: [], total: 0 },
        { receipts: [{ state: "pending", runId: h.runId, cancelled: true }] },
      );
    } else {
      applyChatPendingInputs(h.host, { items: [{ ...input, runId: h.runId, state }], total: 1 });
    }
    expect(h.read).toHaveBeenCalledOnce();
    await h.background;
    row.hasActiveRun = Boolean(stale);
    h.host.connected = false;
    h.coordinator.synchronize({ client: h.client, connected: false });
    if (stale === "after deadline") {
      vi.useFakeTimers({ toFake: ["Date"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      vi.setSystemTime(Date.now() + 125_000);
    }
    h.coordinator.setForegroundPane(h.host, {
      sessionKey: h.sessionKey,
      client: h.client,
      ready: true,
      replyHost: h.host,
      replyRunId: () => reconnectChatRunId(h.host, row),
    });
    h.coordinator.prioritizeReconnect(h.client);
    h.host.connected = true;
    h.host.connectionEpoch += 1;
    h.coordinator.synchronize({ client: h.client, connected: true });
    expect(ownsPendingReconnectReply(h.client, h.host, h.runId)).toBe(false);
    expect(readRetainedReconnectReply(h.host)).toBeUndefined();
    if (stale) {
      applyChatPendingInputs(h.host, { items: [], total: 0 });
      expect(reconnectChatRunId(h.host, row)).toBeUndefined();
      row.sessionId = "replacement";
      expect(reconnectChatRunId(h.host, row)).toBe(h.runId);
    }
  },
);

it.each(["ready before final", "ready after final", "account", "session", "epoch"] as const)(
  "validates a silent receipt after recovery storage initializes: %s",
  async (mode) => {
    const paint = paintFrames();
    const h = silentHarness();
    const ready = vi.spyOn(h.client, "recoveryScopeReady", "get").mockReturnValue(false);
    handleChatLiveEvent(h.host, silentLifecycleEvent(h));
    if (mode === "ready after final") {
      emptyFinal(h);
      await vi.waitFor(() => expect(h.host.chatRunId).toBeNull());
      paint.step();
      paint.step();
      expect(h.read).not.toHaveBeenCalled();
    }
    if (mode === "account") {
      vi.spyOn(h.client, "recoveryScope", "get").mockReturnValue("different");
    } else if (mode === "session") {
      h.host.currentSessionId = "replacement";
    } else if (mode === "epoch") {
      h.host.connectionEpoch += 1;
    }
    ready.mockReturnValue(true);
    h.host.transcriptLoadingChanged?.();
    if (mode !== "ready after final") {
      emptyFinal(h);
      await vi.dynamicImportSettled();
    }
    if (mode === "ready before final" || mode === "ready after final") {
      await vi.waitFor(() => expect(readRetainedReconnectReply(h.host)?.paintScheduled).toBe(true));
      await vi.waitFor(() => expect(paint.frames.size).toBeGreaterThan(0));
      paint.step();
      expect(h.read).not.toHaveBeenCalled();
      paint.step();
      await vi.waitFor(() => expect(h.read).toHaveBeenCalledOnce());
    } else {
      expect(readRetainedReconnectReply(h.host)?.silentTerminalEpoch).not.toBe(
        h.host.connectionEpoch,
      );
      h.coordinator.reset();
    }
    await h.background;
  },
);

it.each(["absent", "partial", "creating"] as const)(
  "does not let an active cached roster override a committed absent session: %s",
  async (outcome) => {
    const row = {
      key: "agent:main:accepted-inputs",
      kind: "direct" as const,
      sessionId: "old-session",
      updatedAt: 1,
      hasActiveRun: true,
      activeRunIds: ["silent-run"],
    };
    const h = silentHarness(row);
    h.host.currentSessionId = row.sessionId;
    h.host.hasPendingInitialTurn = () => outcome === "creating";
    h.host.request.mockResolvedValue({
      messages: [],
      hasMore: outcome === "partial",
      totalMessages: outcome === "partial" ? 1 : 0,
    });
    expect(readRetainedReconnectReply(h.host)?.runId).toBe(h.runId);
    await loadChatHistory(h.host, { startup: true, deferBranches: true });
    expect(requestCalls(h.host.request, "chat.startup")).toHaveLength(1);
    expect(h.host.currentSessionId).toBeNull();
    h.coordinator.reconcileReply(h.host);
    if (outcome === "absent") {
      expect(h.read).toHaveBeenCalledOnce();
      expect(reconnectChatRunId(h.host, row)).toBeUndefined();
    } else {
      expect(h.read).not.toHaveBeenCalled();
      h.coordinator.reset();
    }
    await h.background;
  },
);

it.each(["matching", "wrong session", "wrong epoch"] as const)(
  "validates a silent lifecycle observed before the first physical identity: %s",
  async (outcome) => {
    const paint = paintFrames();
    const row = {
      key: "agent:main:accepted-inputs",
      kind: "direct" as const,
      updatedAt: 1,
      hasActiveRun: true,
      activeRunIds: ["silent-run"],
    };
    const h = silentHarness(row);
    const sessionId = outcome === "wrong session" ? "another-session" : "physical-session";
    h.host.request.mockResolvedValue({
      messages: [],
      sessionInfo: {
        key: h.sessionKey,
        kind: "direct",
        sessionId,
        updatedAt: 2,
        status: "done",
        hasActiveRun: false,
        lastRunId: h.runId,
      },
    });
    expect(readRetainedReconnectReply(h.host)?.sessionId).toBeNull();
    handleChatLiveEvent(h.host, silentLifecycleEvent(h));
    expect(readRetainedReconnectReply(h.host)?.silentTerminalEpoch).toBeUndefined();
    expect(h.read).not.toHaveBeenCalled();
    if (outcome === "wrong epoch") {
      h.host.connectionEpoch += 1;
    }
    row.hasActiveRun = false;
    await loadChatHistory(h.host, { startup: true, deferBranches: true });
    expect(h.host.currentSessionId).toBe(sessionId);
    emptyFinal(h);
    await vi.dynamicImportSettled();
    if (outcome === "matching") {
      await vi.waitFor(() => expect(readRetainedReconnectReply(h.host)?.paintScheduled).toBe(true));
      await vi.waitFor(() => expect(paint.frames.size).toBeGreaterThan(0));
      paint.step();
      expect(h.read).not.toHaveBeenCalled();
      paint.step();
      await vi.waitFor(() => expect(h.read).toHaveBeenCalledOnce());
    } else {
      paint.step();
      paint.step();
      expect(h.read).not.toHaveBeenCalled();
      h.coordinator.reset();
    }
    await h.background;
  },
);

it.each(["stopped", "different run", "still active", "stale epoch"] as const)(
  "settles only the matching roster-held Stop confirmed by committed history: %s",
  async (outcome) => {
    const paint = paintFrames();
    const row = {
      key: "agent:main:accepted-inputs",
      kind: "direct" as const,
      sessionId: "physical-session",
      updatedAt: 1,
      hasActiveRun: true,
      activeRunIds: ["silent-run"],
    };
    const h = silentHarness(row);
    h.host.currentSessionId = row.sessionId;
    expect(h.host.chatRunId).toBeNull();
    expect(readRetainedReconnectReply(h.host)?.runId).toBe(h.runId);
    h.host.request.mockResolvedValue({
      messages: [],
      sessionInfo: {
        key: h.sessionKey,
        kind: "direct",
        sessionId: row.sessionId,
        updatedAt: 2,
        status: "killed",
        hasActiveRun: outcome === "still active",
        lastRunId: outcome === "different run" ? "another-run" : h.runId,
      },
    });
    row.hasActiveRun = false;
    await loadChatHistory(h.host, { startup: true, deferBranches: true });
    expect(requestCalls(h.host.request, "chat.startup")).toHaveLength(1);
    expect(requestCalls(h.host.request, "chat.send")).toHaveLength(0);
    expect(h.host.chatMessages).toHaveLength(0);
    expect(h.read).not.toHaveBeenCalled();
    if (outcome === "stopped" || outcome === "stale epoch") {
      await vi.waitFor(() => expect(paint.frames.size).toBeGreaterThan(0));
      paint.step();
      expect(h.read).not.toHaveBeenCalled();
      if (outcome === "stale epoch") {
        h.host.connectionEpoch += 1;
      }
      paint.step();
    }
    if (outcome === "stopped") {
      expect(h.read).toHaveBeenCalledOnce();
    } else {
      expect(h.read).not.toHaveBeenCalled();
      h.coordinator.reset();
    }
    await h.background;
  },
);

it.each(["silent", "missing", "different run", "replaced leaf", "reconnected"])(
  "reconciles a lost silent final from committed history only: %s",
  async (outcome) => {
    const paint = paintFrames();
    const h = silentHarness();
    const leaf = "quiet-answer";
    h.host.request.mockResolvedValue({
      messages: [
        {
          role: "user",
          content: "Question",
          __openclaw: { id: "question", seq: 1, idempotencyKey: h.runId },
        },
      ],
      sessionId: "physical-session",
      sessionInfo: {
        key: h.sessionKey,
        kind: "direct",
        sessionId: "physical-session",
        updatedAt: 2,
        status: "done",
        lastRunId: h.runId,
        hasActiveRun: false,
        activeLeafEntryId: leaf,
        ...(outcome === "missing"
          ? {}
          : { silentReplyRunId: outcome === "different run" ? "other" : h.runId }),
      },
    });
    await loadChatHistory(h.host, { deferBranches: true });
    expect(getChatSessionProjection(h.host).runs[h.runId]?.status).toBe("completed");
    expect(requestCalls(h.host.request, "chat.send")).toHaveLength(0);
    expect(h.read).not.toHaveBeenCalled();
    if (outcome === "missing" || outcome === "different run") {
      expect(readRetainedReconnectReply(h.host)?.paintScheduled).toBe(false);
    } else {
      expect(readRetainedReconnectReply(h.host)?.paintScheduled).toBe(true);
      await vi.waitFor(() => expect(paint.frames.size).toBeGreaterThan(0));
    }
    paint.step();
    expect(h.read).not.toHaveBeenCalled();
    if (outcome === "replaced leaf") {
      h.host.chatDisplayedLeafEntryId = "replacement";
    } else if (outcome === "reconnected") {
      h.host.connectionEpoch += 1;
    }
    paint.step();
    if (outcome === "silent") {
      await vi.waitFor(() => expect(h.read).toHaveBeenCalledOnce());
    } else {
      expect(ownsPendingReconnectReply(h.client, h.host, h.runId)).toBe(true);
      expect(h.read).not.toHaveBeenCalled();
      h.coordinator.reset();
    }
    await h.background;
  },
);

it("releases a matching silent terminal only after its completed state is painted", async () => {
  const paint = paintFrames();
  const h = silentHarness();
  handleChatLiveEvent(h.host, silentLifecycleEvent(h));
  expect(h.read).not.toHaveBeenCalled();
  emptyFinal(h);
  await vi.waitFor(() => expect(h.host.chatRunId).toBeNull());
  await vi.waitFor(() => expect(readRetainedReconnectReply(h.host)?.paintScheduled).toBe(true));
  await vi.waitFor(() => expect(paint.frames.size).toBeGreaterThan(0));
  expect(h.read).not.toHaveBeenCalled();
  paint.step();
  expect(h.read).not.toHaveBeenCalled();
  paint.step();
  await vi.waitFor(() => expect(h.read).toHaveBeenCalledOnce());
  await h.background;
});

it.each([
  "wrong run",
  "wrong session",
  "wrong physical session",
  "missing physical session",
  "missing terminal body",
  "empty terminal body",
  "visible terminal body",
  "unfinished lifecycle",
  "unsettled lifecycle",
  "aborted lifecycle",
  "yielded lifecycle",
  "failed lifecycle",
  "tool event",
] as const)("does not treat %s as a silent completion", async (change) => {
  const paint = paintFrames();
  const h = silentHarness();
  const event = silentLifecycleEvent(h);
  switch (change) {
    case "wrong run":
      event.payload.runId = "another-run";
      break;
    case "wrong session":
      event.payload.sessionKey = "agent:main:other";
      break;
    case "wrong physical session":
      event.payload.sessionId = "another-physical-session";
      break;
    case "missing physical session":
      Object.assign(event.payload, { sessionId: undefined });
      break;
    case "missing terminal body":
      delete event.payload.data.terminalReply;
      break;
    case "empty terminal body":
      event.payload.data.terminalReply = { disposition: "empty" };
      break;
    case "visible terminal body":
      event.payload.data.terminalReply = { disposition: "visible", text: "Answer" };
      break;
    case "unfinished lifecycle":
      event.payload.data.phase = "finishing";
      break;
    case "unsettled lifecycle":
      event.payload.data.executionSettled = false;
      break;
    case "aborted lifecycle":
      event.payload.data.aborted = true;
      break;
    case "yielded lifecycle":
      event.payload.data.yielded = true;
      break;
    case "failed lifecycle":
      event.payload.data.status = "error";
      break;
    case "tool event":
      event.event = "session.tool";
      break;
  }
  handleChatLiveEvent(h.host, event);
  emptyFinal(h);
  await vi.waitFor(() => expect(h.host.chatRunId).toBeNull());
  paint.step();
  paint.step();
  expect(h.read).not.toHaveBeenCalled();
  h.coordinator.reset();
  await h.background;
  expect(h.read).not.toHaveBeenCalled();
});

it("does not accept an older silent lifecycle after a newer terminal event", async () => {
  const paint = paintFrames();
  const h = silentHarness();
  const newer = silentLifecycleEvent(h);
  newer.payload.seq = 11;
  newer.payload.data.phase = "error";
  handleChatLiveEvent(h.host, newer);
  handleChatLiveEvent(h.host, silentLifecycleEvent(h));
  emptyFinal(h);
  await vi.waitFor(() => expect(h.host.chatRunId).toBeNull());
  paint.step();
  paint.step();
  expect(h.read).not.toHaveBeenCalled();
  h.coordinator.reset();
  await h.background;
});

it("does not carry a silent receipt across connection generations", async () => {
  const paint = paintFrames();
  const h = silentHarness();
  handleChatLiveEvent(h.host, silentLifecycleEvent(h));
  emptyFinal(h);
  await vi.waitFor(() => expect(readRetainedReconnectReply(h.host)?.paintScheduled).toBe(true));
  await vi.waitFor(() => expect(paint.frames.size).toBeGreaterThan(0));
  h.host.connectionEpoch += 1;
  paint.step();
  paint.step();
  expect(h.read).not.toHaveBeenCalled();
  h.coordinator.reset();
  await h.background;
});

it("reconciles a silent receipt received after the empty final", async () => {
  const paint = paintFrames();
  const h = silentHarness();
  emptyFinal(h);
  await vi.waitFor(() => expect(h.host.chatRunId).toBeNull());
  expect(h.read).not.toHaveBeenCalled();
  handleChatLiveEvent(h.host, silentLifecycleEvent(h));
  await vi.waitFor(() => expect(readRetainedReconnectReply(h.host)?.paintScheduled).toBe(true));
  await vi.waitFor(() => expect(paint.frames.size).toBeGreaterThan(0));
  paint.step();
  expect(h.read).not.toHaveBeenCalled();
  paint.step();
  await h.background;
  expect(h.read).toHaveBeenCalledOnce();
});

it.each([
  ["account", true],
  ["account", false],
  ["client", true],
  ["client", false],
] as const)(
  "does not adopt a silent receipt after the %s changes (retained: %s)",
  async (change, retained) => {
    const h = silentHarness();
    if (retained) {
      retainReconnectReply(
        h.host,
        h.runId,
        { sessionKey: h.sessionKey },
        h.sessionKey,
        "physical-session",
      );
      expect(readRetainedReconnectReply(h.host)?.runId).toBe(h.runId);
    }
    if (change === "account") {
      vi.spyOn(h.client, "recoveryScope", "get").mockReturnValue("another-account");
    } else {
      h.host.client = makeChatHost({ requestHandlers: {} }).client;
    }
    handleChatLiveEvent(h.host, silentLifecycleEvent(h));
    expect(readRetainedReconnectReply(h.host)).toBeUndefined();
    h.coordinator.reset();
    await h.background;
    expect(h.read).not.toHaveBeenCalled();
  },
);

it("does not release a replacement branch from an old silent paint callback", async () => {
  const paint = paintFrames();
  const h = silentHarness();
  handleChatLiveEvent(h.host, silentLifecycleEvent(h));
  emptyFinal(h);
  await vi.waitFor(() => expect(readRetainedReconnectReply(h.host)?.paintScheduled).toBe(true));
  await vi.waitFor(() => expect(paint.frames.size).toBeGreaterThan(0));
  handlePageGatewayEvent(
    h.host,
    {
      type: "event",
      event: "sessions.changed",
      payload: { key: h.sessionKey, sessionId: "physical-session", reason: "branch-switch" },
    },
    () => false,
  );
  await h.background;
  h.host.chatRunId = "replacement-run";
  h.coordinator.setForegroundPane(h.host, {
    sessionKey: h.sessionKey,
    client: h.client,
    ready: true,
    replyHost: h.host,
    replyRunId: () => reconnectChatRunId(h.host),
  });
  h.coordinator.prioritizeReconnect(h.client);
  const read = vi.fn(async () => {});
  const background = h.coordinator.run("replacement-branch", read, { background: true });
  paint.step();
  paint.step();
  expect(read).not.toHaveBeenCalled();
  h.coordinator.reset();
  await background;
});
