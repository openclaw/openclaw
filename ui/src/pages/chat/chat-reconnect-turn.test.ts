import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { createConnectionBootstrapCoordinator } from "../../app/connection-bootstrap.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeChatHost, requestCalls } from "./chat-host.test-support.ts";
import { subscribeChatOutboxQueue } from "./chat-outbox-queue.ts";
import { admitHostQueueItems, idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import { admitAndSubscribe } from "./chat-outbox-subscription.test-support.ts";
import { setChatQueuePaused } from "./chat-queue-pause.ts";
import { reconnectChatRunId } from "./chat-queue-reconnect.ts";
import { removeQueuedMessage } from "./chat-queue.ts";
import { reconcileRetainedReconnectReply } from "./chat-reconnect-reply-render.ts";
import { readRetainedReconnectReply } from "./chat-reconnect-reply.ts";
import { resumeStoredChatOutboxes } from "./chat-send-actions.ts";
import { syncChatSending } from "./chat-send-state.ts";
import { queued } from "./chat-thread-fixtures.test-support.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { beginQueuedMessageEdit, cancelQueuedMessageEdit } from "./queued-message-edit.ts";
import { handleAbortChat, reconcileChatRunLifecycle } from "./run-lifecycle.ts";

useChatSendBrowserFixture();

const pending = () =>
  queued("next", "Next message", 2, "waiting-reconnect", { sendRunId: "run-next" });

const first = "agent:main:main:thread:$Ab";
const second = "agent:main:main:thread:$ab";

it("holds optional reconnect reads until the recovered answer is painted", async () => {
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const id = ++nextFrame;
    frames.set(id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  const paintFrame = () => {
    const pendingFrames = [...frames.values()];
    frames.clear();
    for (const callback of pendingFrames) {
      callback(performance.now());
    }
  };
  const history = createDeferred<ChatHistoryResult>();
  const host = makeChatHost({
    connected: false,
    currentSessionId: "train",
    chatQueue: [{ ...pending(), sendAttempts: 1, sessionId: "train" }],
    requestHandlers: {
      "chat.startup": history.promise,
      "chat.history": history.promise,
      "chat.send": { runId: "run-next", status: "ok" },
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
  onTestFinished(subscribeChatOutboxQueue(host, reconcile));
  const inventory = vi.fn(async () => {});
  const background = coordinator.run("inventory", inventory, { background: true });
  const reading = loadChatHistory(host, { startup: true });
  await resumeStoredChatOutboxes(host);
  expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
  expect(inventory).not.toHaveBeenCalled();
  history.resolve({
    messages: [
      {
        role: "user",
        content: "Next message",
        __openclaw: { id: "input", seq: 1, idempotencyKey: "run-next:user" },
      },
      {
        role: "assistant",
        content: "Recovered answer",
        stopReason: "stop",
        __openclaw: { id: "answer", seq: 2, runId: "run-next", runTerminal: true },
      },
    ],
    sessionInfo: {
      key: host.sessionKey,
      kind: "direct",
      sessionId: "train",
      updatedAt: 2,
      status: "done",
      hasActiveRun: false,
      lastRunId: "run-next",
    },
  });
  await reading;
  expect(host.chatMessages.map(extractText)).toContain("Recovered answer");
  expect(requestCalls(host.request, "chat.history")).toHaveLength(0);
  expect(inventory).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(frames.size).toBeGreaterThan(0));
  paintFrame();
  expect(inventory).not.toHaveBeenCalled();
  paintFrame();
  await background;
  expect(inventory).toHaveBeenCalledOnce();
}, 15_000);

it.each(["id", "sequence", "wrong key", "wrong role", "uncommitted"] as const)(
  "keeps the foreground reply when history alone retires the input: %s",
  async (proof) => {
    const sessionKey = "agent:main:main";
    const sessionId = "train";
    const runId = "run-next";
    const committed = proof === "id" || proof === "sequence";
    const host = makeChatHost({
      connected: false,
      sessionKey,
      currentSessionId: sessionId,
      chatQueue: [{ ...pending(), sendAttempts: 1, sessionId }],
      requestHandlers: {
        "chat.startup": {
          messages: [
            {
              role: proof === "wrong role" ? "assistant" : "user",
              content: "Next message",
              __openclaw: {
                idempotencyKey: proof === "wrong key" ? "another:user" : runId + ":user",
                ...(proof === "sequence"
                  ? { seq: 3 }
                  : proof === "uncommitted"
                    ? {}
                    : { id: "input" }),
              },
            },
          ],
          sessionInfo: { key: sessionKey, sessionId, kind: "direct", updatedAt: 1 },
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
    host.connectionEpoch += 1;
    coordinator.synchronize({ client, connected: true });
    const reconcile = () => coordinator.reconcileReply(host);
    onTestFinished(subscribeChatOutboxQueue(host, reconcile));
    host.transcriptLoadingChanged = reconcile;
    const inventory = vi.fn(async () => {});
    const background = coordinator.run("inventory", inventory, { background: true });
    await loadChatHistory(host, { startup: true, deferBranches: true });
    expect(requestCalls(host.request, "chat.startup")).toHaveLength(1);
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
    expect(host.chatQueue).toHaveLength(committed ? 0 : 1);
    expect(inventory).not.toHaveBeenCalled();
    expect(readRetainedReconnectReply(host)?.runId).toBe(committed ? runId : undefined);
    coordinator.setForegroundRoute(null);
    await background;
    expect(inventory).toHaveBeenCalledOnce();
  },
);

it("keeps the reply hold when a recovered in-flight run consumes the sending row", async () => {
  const sessionKey = "agent:main:main";
  const sessionId = "train";
  const runId = "run-next";
  const history = createDeferred<ChatHistoryResult>();
  const ack = createDeferred<{ status: "in_flight"; runId: string }>();
  const host = makeChatHost({
    connected: false,
    currentSessionId: sessionId,
    sessionKey,
    chatQueue: [{ ...pending(), sendAttempts: 1, sessionId }],
    requestHandlers: {
      "chat.startup": history.promise,
      "chat.history": history.promise,
      "chat.send": () => ack.promise,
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
  host.connectionEpoch += 1;
  coordinator.synchronize({ client, connected: true });
  const reconcile = () => {
    reconcileRetainedReconnectReply(host);
    coordinator.reconcileReply(host);
  };
  host.transcriptLoadingChanged = reconcile;
  onTestFinished(subscribeChatOutboxQueue(host, reconcile));
  const inventory = vi.fn(async () => {});
  const background = coordinator.run("inventory", inventory, { background: true });
  const reading = loadChatHistory(host, { startup: true });
  const replay = resumeStoredChatOutboxes(host);
  const consumed: ChatHistoryResult = {
    messages: [
      {
        role: "user",
        content: "Next message",
        __openclaw: { id: "input", seq: 1, idempotencyKey: runId + ":user" },
      },
    ],
    inFlightRun: { runId, text: "" },
    sessionInfo: {
      key: sessionKey,
      sessionId,
      kind: "direct",
      updatedAt: 2,
      status: "running",
      hasActiveRun: true,
      activeRunIds: [runId],
    },
    inputReceipts: [{ runId, state: "consumed", consumedByEventId: "input" }],
  };
  try {
    await vi.waitFor(() => expect(requestCalls(host.request, "chat.send")).toHaveLength(1));
    history.resolve(consumed);
    await reading;
    expect(host.chatQueue).toHaveLength(0);
    expect(inventory).not.toHaveBeenCalled();
    ack.resolve({ runId, status: "in_flight" });
    await replay;
    expect(reconnectChatRunId(host)).toBe(runId);
    expect(inventory).not.toHaveBeenCalled();
    coordinator.setForegroundRoute(null);
    await background;
    expect(inventory).toHaveBeenCalledOnce();
  } finally {
    history.resolve(consumed);
    ack.resolve({ runId, status: "in_flight" });
    await Promise.all([reading, replay]);
  }
});

it.each(["resume", "account change", "navigation", "discard"] as const)(
  "waits for the pane's outbox after recovery becomes ready: %s",
  async (outcome) => {
    const host = makeChatHost({
      connected: false,
      currentSessionId: "train",
      chatQueue: [pending()],
      requestHandlers: {
        "chat.history": idleChatHistory(),
        "chat.send": { runId: "run-next", status: "started" },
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
      replyRunId: () => reconnectChatRunId(host),
    });
    onTestFinished(subscribeChatOutboxQueue(host, () => coordinator.reconcileReply(host)));
    const ready = vi.spyOn(client, "recoveryScopeReady", "get").mockReturnValue(false);
    coordinator.prioritizeReconnect(client);
    host.connected = true;
    host.connectionEpoch += 1;
    coordinator.synchronize({ client, connected: true });
    const read = vi.fn(async () => {});
    const background = coordinator.run("inventory", read, { background: true });
    syncChatSending(host);
    expect(host.chatQueue).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    if (outcome === "account change") {
      vi.spyOn(client, "recoveryScope", "get").mockReturnValue("other-account");
    }
    ready.mockReturnValue(true);
    coordinator.synchronize({ client, connected: true });
    expect(read).not.toHaveBeenCalled();
    if (outcome === "navigation") {
      coordinator.setForegroundRoute(null);
      expect(read).toHaveBeenCalledOnce();
    }
    syncChatSending(host);
    if (outcome === "account change") {
      expect(host.chatQueue).toEqual([]);
      expect(read).toHaveBeenCalledOnce();
    } else if (outcome === "navigation") {
      coordinator.setForegroundRoute(host.sessionKey);
      expect(coordinator.foregroundReady).toBe(true);
    } else if (outcome === "discard") {
      expect(read).not.toHaveBeenCalled();
      removeQueuedMessage(host, "next");
      expect(host.chatQueue).toEqual([]);
      expect(read).toHaveBeenCalledOnce();
    } else {
      expect(reconnectChatRunId(host)).toBe("run-next");
      await resumeStoredChatOutboxes(host);
      expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
      expect(host.chatRunId).toBe("run-next");
      expect(read).not.toHaveBeenCalled();
      reconcileChatRunLifecycle(host, {
        runId: "run-next",
        outcome: "interrupted",
        sessionStatus: "killed",
        clearLocalRun: true,
      });
      coordinator.reconcileReply(host);
      expect(read).toHaveBeenCalledOnce();
    }
    await background;
  },
);

it("starts the foreground route ahead of an older sendable sibling in the same bucket", async () => {
  const host = makeChatHost({
    sessionKey: first,
    connected: false,
    chatQueue: [
      queued("peer", "Other message", 1, "waiting-reconnect", {
        routingSessionKey: second,
        sendRunId: "run-peer",
        sendAttempts: 0,
      }),
      { ...pending(), routingSessionKey: first, sendAttempts: 0 },
    ],
    requestHandlers: {
      "chat.history": ({ sessionKey }: { sessionKey: string }) => idleChatHistory(sessionKey),
      "chat.send": ({ idempotencyKey }: { idempotencyKey: string }) => ({
        runId: idempotencyKey,
        status: "ok",
        messageSeq: 1,
      }),
    },
  });
  admitAndSubscribe(host);
  expect(listStoredChatOutboxes(host)).toHaveLength(1);
  expect(reconnectChatRunId(host)).toBe("run-next");
  const coordinator = createConnectionBootstrapCoordinator();
  onTestFinished(() => coordinator.reset());
  const client = host.client!;
  coordinator.setForegroundRoute(first);
  coordinator.setForegroundPane(host, {
    client,
    sessionKey: first,
    ready: true,
    replyRunId: () => reconnectChatRunId(host),
    unattemptedSend: (id) => id === "run-next",
  });
  coordinator.prioritizeReconnect(client);
  host.connected = true;
  host.connectionEpoch += 1;
  await resumeStoredChatOutboxes(host);
  expect(requestCalls(host.request, "chat.send").map(([, params]) => params)).toMatchObject([
    { sessionKey: first, idempotencyKey: "run-next" },
    { sessionKey: second, idempotencyKey: "run-peer" },
  ]);
});

it.each(["waiting-idle", "waiting-reconnect"] as const)(
  "keeps the active direct turn ahead of its %s follow-up",
  (sendState) => {
    const host = makeChatHost({ chatQueue: [{ ...pending(), sendState, sendAttempts: 0 }] });
    const row = {
      key: host.sessionKey,
      kind: "direct" as const,
      hasActiveRun: true,
      activeRunIds: ["other-tab"],
    };
    expect(reconnectChatRunId(host, row)).toBe("other-tab");
    expect(reconnectChatRunId(host, { ...row, hasActiveRun: false })).toBe("run-next");
  },
);

it("resumes only the foreground route past a held sibling in the same stored bucket", async () => {
  const host = makeChatHost({
    sessionKey: first,
    connected: false,
    chatQueue: [
      queued("held", "Not ready", 1, "held", { routingSessionKey: second }),
      queued("later", "Behind held", 2, "waiting-reconnect", {
        routingSessionKey: second,
        sendRunId: "blocked",
      }),
      { ...pending(), createdAt: 3, routingSessionKey: first },
    ],
    requestHandlers: {
      "chat.history": idleChatHistory(first),
      "chat.send": { runId: "run-next", status: "started" },
    },
  });
  const owner = admitAndSubscribe(host);
  expect(listStoredChatOutboxes(host)).toHaveLength(1);
  expect(reconnectChatRunId(host)).toBe("run-next");
  host.sessionKey = second;
  owner.syncHost(host);
  expect(reconnectChatRunId(host)).toBeUndefined();
  host.sessionKey = first;
  owner.syncHost(host);
  host.connected = true;
  host.connectionEpoch += 1;
  await resumeStoredChatOutboxes(host);
  expect(requestCalls(host.request, "chat.send").map(([, params]) => params)).toMatchObject([
    { sessionKey: first, idempotencyKey: "run-next" },
  ]);
  expect(listStoredChatOutboxes(host)[0]?.queue.map((item) => item.id)).toEqual(["held", "later"]);
});

it("does not prioritize a sibling or an invalid destination while the pane changes", () => {
  const sibling = { ...pending(), sessionKey: second, routingSessionKey: first };
  const host = makeChatHost({ sessionKey: second, chatQueue: [sibling] });
  expect(reconnectChatRunId(host)).toBeUndefined();
  host.chatQueue = [
    { ...sibling, id: "invalid", routingSessionKey: "agent:other:main", sendState: "held" },
    { ...pending(), sessionKey: second, routingSessionKey: second },
  ];
  expect(reconnectChatRunId(host)).toBe("run-next");
});

it("keeps background reads behind an acknowledged outbox send without blocking Stop", async () => {
  const host = makeChatHost({
    connected: false,
    chatQueue: [pending()],
    requestHandlers: {
      "chat.history": idleChatHistory(),
      "chat.send": { runId: "run-next", status: "started" },
      "sessions.abort": { status: "aborted" },
    },
  });
  admitAndSubscribe(host);
  const coordinator = createConnectionBootstrapCoordinator();
  onTestFinished(() => coordinator.reset());
  const client = host.client!;
  coordinator.setForegroundRoute(host.sessionKey);
  coordinator.setForegroundPane(host, {
    sessionKey: host.sessionKey,
    client,
    ready: true,
    replyRunId: () => reconnectChatRunId(host),
  });
  coordinator.prioritizeReconnect(client);
  host.connected = true;
  host.connectionEpoch += 1;
  coordinator.synchronize({ client, connected: true });
  const read = vi.fn(async () => {});
  const background = coordinator.run("inventory", read, { background: true });
  await resumeStoredChatOutboxes(host);
  expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
  expect(host.chatQueue).toEqual([]);
  expect(host.chatRunId).toBe("run-next");
  coordinator.reconcileReply(host);
  expect(read).not.toHaveBeenCalled();
  await handleAbortChat(host, { scope: "session" });
  expect(requestCalls(host.request, "sessions.abort")).toHaveLength(1);
  reconcileChatRunLifecycle(host, {
    runId: "run-next",
    outcome: "interrupted",
    sessionStatus: "killed",
    clearLocalRun: true,
  });
  coordinator.reconcileReply(host);
  expect(read).toHaveBeenCalledOnce();
  await background;
});

it.each(["held", "executing-command", "waiting-model"] as const)(
  "does not prioritize a successor behind a %s head",
  (state) => {
    const head = queued("head", "Review this", 1, state, {
      sendRunId: "run-head",
    });
    const host = makeChatHost({ chatQueue: [head, pending()] });
    expect(reconnectChatRunId(host)).toBeUndefined();
  },
);

it("skips a failed send but not a failed command, just like the outbox", () => {
  const head = queued("head", "Check this", 1, "failed");
  const host = makeChatHost({ chatQueue: [head, pending()] });
  expect(reconnectChatRunId(host)).toBe("run-next");
  head.localCommandName = "reset";
  expect(reconnectChatRunId(host)).toBeUndefined();
});

it.each(["pause", "edit"] as const)(
  "releases reads during a queue %s without renewing the turn deadline",
  async (action) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const host = makeChatHost({ connected: false, requestHandlers: {}, chatQueue: [pending()] });
    admitAndSubscribe(host);
    const client = host.client!;
    const coordinator = createConnectionBootstrapCoordinator();
    onTestFinished(() => coordinator.reset());
    coordinator.setForegroundRoute(host.sessionKey);
    const reconnect = () => {
      host.connected = false;
      coordinator.synchronize({ client, connected: false });
      coordinator.setForegroundPane(host, {
        sessionKey: host.sessionKey,
        client,
        ready: true,
        replyRunId: () => reconnectChatRunId(host),
      });
      coordinator.prioritizeReconnect(client);
      host.connected = true;
      host.connectionEpoch += 1;
      syncChatSending(host);
      coordinator.synchronize({ client, connected: true });
    };
    const read = vi.fn(async () => {});
    const queue = () => coordinator.run("roster", read, { background: true });
    reconnect();
    const firstRead = queue();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(read).not.toHaveBeenCalled();
    if (action === "pause") {
      setChatQueuePaused(host, true);
    } else {
      expect(beginQueuedMessageEdit(host, "next")).toBe("started");
    }
    coordinator.reconcileReply(host);
    expect(read).toHaveBeenCalledOnce();
    await firstRead;
    if (action === "pause") {
      setChatQueuePaused(host, false);
    } else {
      expect(cancelQueuedMessageEdit(host)).toBe(true);
    }
    expect(host.chatQueue).toMatchObject([
      { id: "next", sendRunId: "run-next", sendState: "waiting-reconnect" },
    ]);
    expect(reconnectChatRunId(host)).toBe("run-next");
    reconnect();
    const resumedRead = queue();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(read).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    await resumedRead;
  },
);

it("follows edit, pause, dispatch and terminal ownership for the selected input", () => {
  const host = makeChatHost({ connected: false, requestHandlers: {}, chatQueue: [pending()] });
  admitHostQueueItems(host);
  expect(reconnectChatRunId(host)).toBe("run-next");
  expect(beginQueuedMessageEdit(host, "next")).toBe("started");
  expect(reconnectChatRunId(host)).toBeUndefined();
  cancelQueuedMessageEdit(host);
  setChatQueuePaused(host, true);
  expect(reconnectChatRunId(host)).toBeUndefined();
  setChatQueuePaused(host, false);
  host.chatRunId = "run-next";
  host.chatQueue = [];
  expect(reconnectChatRunId(host)).toBe("run-next");
  host.chatRunId = null;
  expect(reconnectChatRunId(host)).toBeUndefined();
});

it("does not consult a disconnected queue owner while recovery scope is being resolved", () => {
  const host = makeChatHost({ connected: true, requestHandlers: {}, chatQueue: [pending()] });
  const scope = vi.spyOn(host.client!, "recoveryScopeReady", "get").mockReturnValue(false);
  expect(reconnectChatRunId(host)).toBeNull();
  expect(host.chatQueue).toEqual([pending()]);
  scope.mockRestore();
  expect(reconnectChatRunId(host)).toBe("run-next");
  host.client!.retireOfflineRecoveryScope();
  expect(reconnectChatRunId(host)).toBeUndefined();
});

it.each(["waiting-idle", "waiting-reconnect"] as const)(
  "releases reads when the server reply ahead of a %s follow-up finishes",
  async (sendState) => {
    const host = makeChatHost({
      connected: false,
      requestHandlers: {},
      chatQueue: [{ ...pending(), sendState, sendAttempts: 0 }],
    });
    const client = host.client!;
    const row = {
      key: host.sessionKey,
      kind: "direct" as const,
      activeRunIds: ["server-run"],
      hasActiveRun: true,
    };
    const coordinator = createConnectionBootstrapCoordinator();
    onTestFinished(() => coordinator.reset());
    coordinator.setForegroundRoute(host.sessionKey);
    coordinator.setForegroundPane(host, {
      sessionKey: host.sessionKey,
      client,
      ready: true,
      replyRunId: () => reconnectChatRunId(host, row),
    });
    coordinator.prioritizeReconnect(client);
    coordinator.synchronize({ client, connected: true });
    const read = vi.fn(async () => {});
    const refresh = coordinator.run("roster", read, { background: true });
    expect(read).not.toHaveBeenCalled();
    row.hasActiveRun = false;
    coordinator.reconcileReply(host);
    expect(reconnectChatRunId(host, row)).toBe("run-next");
    expect(read).toHaveBeenCalledOnce();
    await refresh;
  },
);

it.each([
  { sendAttempts: 1 },
  { sendRequestStartedAtMs: 12 },
  { queueMode: "steer" as const },
  { queueMode: "interrupt" as const },
])("does not demote a send that bypasses the idle check: %o", (item) => {
  const host = makeChatHost({ chatQueue: [{ ...pending(), ...item }] });
  expect(
    reconnectChatRunId(host, {
      key: host.sessionKey,
      kind: "direct",
      hasActiveRun: true,
      activeRunIds: ["server-run"],
    }),
  ).toBe("run-next");
});

it("uses an identified direct run from the selected session, not an idle or child run", () => {
  const host = makeChatHost({});
  const row = {
    key: host.sessionKey,
    kind: "direct" as const,
    activeRunIds: ["server-run"],
    hasActiveRun: true,
  };
  expect(reconnectChatRunId(host, row)).toBe("server-run");
  expect(
    reconnectChatRunId(host, { ...row, hasActiveRun: false, hasActiveSubagentRun: true }),
  ).toBeUndefined();
});
