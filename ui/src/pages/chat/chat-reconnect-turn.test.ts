import { expect, it, onTestFinished, vi } from "vitest";
import { createConnectionBootstrapCoordinator } from "../../app/connection-bootstrap.ts";
import { makeChatHost, requestCalls } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { admitHostQueueItems, idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import { setChatQueuePaused } from "./chat-queue-pause.ts";
import { reconnectChatRunId } from "./chat-queue-reconnect.ts";
import { resumeStoredChatOutboxes } from "./chat-send-actions.ts";
import { queued } from "./chat-thread-fixtures.test-support.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { beginQueuedMessageEdit, cancelQueuedMessageEdit } from "./queued-message-edit.ts";
import { handleAbortChat, reconcileChatRunLifecycle } from "./run-lifecycle.ts";

useChatSendBrowserFixture();

const pending = () =>
  queued("next", "Next message", 2, "waiting-reconnect", { sendRunId: "run-next" });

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
  admitHostQueueItems(host);
  onTestFinished(chatOutboxOwner(host).subscribe(host));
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
