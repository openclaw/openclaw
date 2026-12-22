import { expect, it, onTestFinished, vi } from "vitest";
import { createConnectionBootstrapCoordinator } from "../../app/connection-bootstrap.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { makeChatHost, requestCalls } from "./chat-host.test-support.ts";
import { subscribeChatOutboxQueue } from "./chat-outbox-queue.ts";
import { admitHostQueueItems, idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import { admitAndSubscribe } from "./chat-outbox-subscription.test-support.ts";
import { setChatQueuePaused } from "./chat-queue-pause.ts";
import { reconnectChatRunId } from "./chat-queue-reconnect.ts";
import { removeQueuedMessage } from "./chat-queue.ts";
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
