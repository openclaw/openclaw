/* @vitest-environment jsdom */

import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { makeBootRoster } from "../../app/bootstrap.test-support.ts";
import {
  createConnectionBootstrapCoordinator,
  pendingReconnectDispatch,
  pendingReconnectReply,
} from "../../app/connection-bootstrap.ts";
import { outboxOwnerKey } from "../../lib/chat/outbox-owner-registry.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { getChatHistoryLoadState } from "./chat-history-state.ts";
import { makeRequestMock, requestCalls } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { admitHostQueueItems } from "./chat-outbox-recovery.test-support.ts";
import { createTestChatPane, getPaneTestRuntime } from "./chat-pane.test-support.ts";
import { queued } from "./chat-thread-fixtures.test-support.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

useChatSendBrowserFixture();

it.each(["queued", "accepted", "account changed", "physical session changed", "retired"] as const)(
  "does not mistake recovery scope initialization for an account switch: %s",
  async (outcome) => {
    let ready = false;
    let account = "original-account";
    let retired = false;
    const client = createTestGatewayClient(makeRequestMock({}));
    Object.defineProperties(client, {
      recoveryScopeReady: { configurable: true, get: () => ready },
      recoveryScope: { configurable: true, get: () => account },
      offlineRecoveryScope: { configurable: true, get: () => account },
      offlineRecoveryRetired: { configurable: true, get: () => retired },
    });
    const { pane, state } = createTestChatPane({ client });
    state.connected = false;
    state.currentSessionId = "original";
    const runId = "foreground";
    if (outcome === "queued") {
      state.chatQueue = [
        queued("head", "Question", 1, "waiting-reconnect", {
          sendAttempts: 0,
          sendRunId: runId,
          sessionKey: state.sessionKey,
          sessionId: "original",
        }),
      ];
      admitHostQueueItems(state);
      onTestFinished(chatOutboxOwner(state).subscribe(state));
    } else {
      state.chatRunId = runId;
    }
    const capture = vi.spyOn(pane.context.connectionBootstrap, "setForegroundPane");
    pane.active = false;
    pane.presented = false;
    pane.active = true;
    pane.presented = true;
    const bound = capture.mock.calls.findLast(([, value]) => value?.replyHost === state);
    if (!bound?.[1]) {
      throw new Error("Expected a foreground pane");
    }
    const [owner, descriptor] = bound;
    const bootstrap = createConnectionBootstrapCoordinator();
    onTestFinished(() => bootstrap.reset());
    bootstrap.setForegroundRoute(descriptor.sessionKey);
    bootstrap.setForegroundPane(owner, { ...descriptor, ready: true });
    const original = outboxOwnerKey(state);
    if (outcome === "queued") {
      expect(state.chatQueue.map((row) => row.id)).toEqual(["head"]);
    }
    expect(descriptor.replyRunId?.()).toBe(runId);
    bootstrap.prioritizeReconnect(client);
    const first = pendingReconnectReply(client);
    expect(first).toBeDefined();
    const read = vi.fn(async () => {});
    const background = bootstrap.run("models.list", read, { background: true });
    state.connected = true;
    expect(outboxOwnerKey(state) === original).toBe(false);
    expect(descriptor.replyRunId?.()).toBeNull();
    bootstrap.synchronize({ client, connected: true });
    expect(pendingReconnectReply(client)).toBe(first);
    expect(read).not.toHaveBeenCalled();
    if (outcome === "account changed") {
      account = "new-account";
    } else if (outcome === "physical session changed") {
      state.currentSessionId = "replacement";
    } else if (outcome === "retired") {
      retired = true;
    }
    ready = true;
    bootstrap.reconcileReply(owner);
    if (outcome === "queued" || outcome === "accepted") {
      expect(outboxOwnerKey(state) === original).toBe(true);
      expect(pendingReconnectReply(client)).toBe(first);
      expect(read).not.toHaveBeenCalled();
      bootstrap.setForegroundRoute(null);
    }
    expect(pendingReconnectReply(client)).toBeUndefined();
    expect(read).toHaveBeenCalledOnce();
    await background;
  },
);

it.each([false, true])(
  "keeps a startup fallback scoped to its dispatch chain (head already sent: %s)",
  async (headSent) => {
    const startup = createDeferred<ChatHistoryResult>();
    const request = makeRequestMock({
      "chat.startup": startup.promise,
      "agents.list": makeBootRoster(),
      "sessions.subscribe": { subscribed: true },
      "sessions.list": sessionsResult([], 0),
      "sessions.messages.subscribe": (params: { key: string }) => ({ key: params.key }),
      "question.list": { questions: [] },
    });
    const client = createTestGatewayClient(request);
    const { pane, state } = createTestChatPane({ client });
    const owner = getPaneTestRuntime(pane);
    const coordinator = createConnectionBootstrapCoordinator();
    onTestFinished(() => coordinator.reset());
    Object.defineProperty(client, "recoveryScopeReady", { configurable: true, get: () => false });
    pane.connectedClient = null;
    let runId = "first";
    coordinator.setForegroundRoute(state.sessionKey);
    coordinator.setForegroundPane(owner, {
      client,
      sessionKey: state.sessionKey,
      ready: true,
      replyHost: state,
      replyRunId: () => runId,
      replyScope: () => ({ ownerKey: "account", sessionId: "physical" }),
      unattemptedSend: () => true,
    });
    coordinator.prioritizeReconnect(client);
    const first = pendingReconnectDispatch(client)!;
    let firstResult: boolean | undefined;
    void first.ready.then((value) => {
      firstResult = value;
    });
    const snapshot = pane.context.gateway.snapshot;
    pane.applyGatewaySnapshot({
      ...snapshot,
      hello: {
        ...snapshot.hello!,
        auth: {
          role: "operator",
          scopes: ["operator.read", "operator.write"],
          recoveryScope: "current",
        },
      },
    });
    await waitForSolid(() => expect(requestCalls(request, "chat.startup")).toHaveLength(1));
    expect(firstResult).toBeUndefined();
    if (headSent) {
      first.release();
      await waitForSolid(() => expect(firstResult).toBe(true));
    }
    runId = "successor";
    coordinator.reconcileReply(owner);
    const next = pendingReconnectDispatch(client)!;
    expect(next.runId).toBe("successor");
    let nextResult: boolean | undefined;
    void next.ready.then((value) => {
      nextResult = value;
    });
    startup.resolve({ messages: [] });
    await waitForSolid(() => expect(getChatHistoryLoadState(state).phase).toBe("committed"));
    if (headSent) {
      await Promise.resolve();
      expect(nextResult).toBeUndefined();
    } else {
      await waitForSolid(() => {
        expect(nextResult).toBe(true);
        expect(firstResult).toBe(true);
      });
    }
    expect(requestCalls(request, "chat.send")).toHaveLength(0);
  },
);
