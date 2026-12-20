import { expect, it, onTestFinished } from "vitest";
import type { GatewaySessionRow } from "../../api/types.ts";
import { createConnectionBootstrapCoordinator } from "../../app/connection-bootstrap.ts";
import { outboxOwnerKey } from "../../lib/chat/outbox-owner-registry.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { admitAndSubscribe } from "./chat-outbox-subscription.test-support.ts";
import { applyChatPendingInputs } from "./chat-pending-inputs.ts";
import { reconnectChatRunId } from "./chat-queue-reconnect.ts";
import { readDeliveredQueuedChatSendForRun } from "./chat-queue.ts";
import { readRetainedReconnectReply } from "./chat-reconnect-reply.ts";
import { retireDeliveredQueuedUserTurn } from "./chat-send-support.ts";
import { queued } from "./chat-thread-fixtures.test-support.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

useChatSendBrowserFixture();

it.each([
  "roster known",
  "initially unknown",
  "roster arrives first",
  "idle roster arrives first",
  "different idle run on first identity",
  "new active run on first identity",
] as const)("binds a retained roster run to its physical session: %s", (scenario) => {
  const host = makeChatHost({
    connected: false,
    currentSessionId: undefined,
    requestHandlers: {},
  });
  admitAndSubscribe(host);
  const client = host.client!;
  const row: GatewaySessionRow = {
    key: host.sessionKey,
    kind: "direct",
    sessionId: scenario === "roster known" ? "original" : undefined,
    updatedAt: 1,
    status: "running" as const,
    hasActiveRun: true,
    activeRunIds: ["roster-run"],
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
      sessionId: host.currentSessionId ?? row.sessionId ?? null,
      rosterSessionId: row.sessionId ?? null,
    }),
  });
  coordinator.prioritizeReconnect(client);
  host.connected = true;
  coordinator.synchronize({ client, connected: true });
  expect(reconnectChatRunId(host, row)).toBe("roster-run");
  expect(readRetainedReconnectReply(host)?.sessionId).toBe(
    scenario === "roster known" ? "original" : null,
  );
  if (scenario === "initially unknown") {
    host.currentSessionId = "original";
    expect(readRetainedReconnectReply(host)?.sessionId).toBe("original");
  } else if (scenario === "new active run on first identity") {
    row.sessionId = "replacement";
    row.activeRunIds = ["replacement-run"];
    coordinator.reconcileReply(host);
    expect(reconnectChatRunId(host, row)).toBe("replacement-run");
    expect(readRetainedReconnectReply(host)).toBeUndefined();
  } else if (scenario === "different idle run on first identity") {
    row.sessionId = "replacement";
    row.hasActiveRun = false;
    row.status = "done";
    row.lastRunId = "another-run";
    row.activeRunIds = [];
    coordinator.reconcileReply(host);
    expect(reconnectChatRunId(host, row)).toBeUndefined();
    host.currentSessionId = row.sessionId;
    expect(reconnectChatRunId(host, row)).toBeUndefined();
  } else if (scenario === "idle roster arrives first") {
    row.sessionId = "original";
    row.hasActiveRun = false;
    row.status = "done";
    row.lastRunId = "roster-run";
    row.activeRunIds = [];
    coordinator.reconcileReply(host);
    expect(reconnectChatRunId(host, row)).toBe("roster-run");
    row.sessionId = "replacement";
    row.lastRunId = undefined;
    coordinator.reconcileReply(host);
    expect(reconnectChatRunId(host, row)).toBeUndefined();
  } else if (scenario === "roster arrives first") {
    row.sessionId = "original";
    expect(reconnectChatRunId(host, row)).toBe("roster-run");
    expect(readRetainedReconnectReply(host)?.sessionId).toBe("original");
  }
  host.currentSessionId = "replacement";
  expect(readRetainedReconnectReply(host)).toBeUndefined();
});

it("does not revive a retained run when the roster replaces its physical session", () => {
  const host = makeChatHost({ connected: false, currentSessionId: undefined, requestHandlers: {} });
  admitAndSubscribe(host);
  const client = host.client!;
  const row = {
    key: host.sessionKey,
    kind: "direct" as const,
    sessionId: "original",
    updatedAt: 1,
    status: "running" as const,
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
    replyScope: () => ({ ownerKey: outboxOwnerKey(host), sessionId: row.sessionId }),
  });
  coordinator.prioritizeReconnect(client);
  host.connected = true;
  coordinator.synchronize({ client, connected: true });
  expect(readRetainedReconnectReply(host)?.runId).toBe("old-run");
  row.sessionId = "replacement";
  row.activeRunIds = ["new-run"];
  coordinator.reconcileReply(host);
  expect(reconnectChatRunId(host, row)).toBe("new-run");
  expect(readRetainedReconnectReply(host)).toBeUndefined();
});

it("retains a legacy folded route when a consumed input receipt retires its row", () => {
  const sessionKey = "agent:main:main:thread:$Ab";
  const host = makeChatHost({
    sessionKey,
    currentSessionId: "physical-session",
    connected: false,
    requestHandlers: {},
    chatQueue: [
      queued("restored", "Question", 1, "waiting-reconnect", {
        sessionKey: sessionKey.toLowerCase(),
        sendRunId: "restored-run",
        sendAttempts: 1,
        sessionId: "physical-session",
      }),
    ],
  });
  admitAndSubscribe(host);
  expect(host.chatQueue[0]?.routingSessionKey).toBeUndefined();
  expect(host.chatQueue[0]?.sessionKey).toBe(sessionKey.toLowerCase());
  const client = host.client!;
  const coordinator = createConnectionBootstrapCoordinator();
  onTestFinished(() => coordinator.reset());
  coordinator.setForegroundRoute(sessionKey);
  coordinator.setForegroundPane(host, {
    sessionKey,
    client,
    ready: true,
    replyHost: host,
    replyRunId: () => "restored-run",
  });
  coordinator.prioritizeReconnect(client);
  host.connected = true;
  coordinator.synchronize({ client, connected: true });
  applyChatPendingInputs(
    host,
    { items: [], total: 0 },
    { receipts: [{ runId: "restored-run", state: "consumed", consumedByEventId: "question" }] },
  );
  expect(host.chatQueue).toHaveLength(0);
  expect(readRetainedReconnectReply(host)?.runId).toBe("restored-run");
});

it("does not retain a recorded route from a case-distinct sibling", async () => {
  const source = "agent:main:main:thread:$Ab";
  const visible = "agent:main:main:thread:$ab";
  const host = makeChatHost({
    sessionKey: visible,
    currentSessionId: "physical-session",
    connected: false,
    requestHandlers: {},
    chatQueue: [
      queued("restored", "Question", 1, "waiting-reconnect", {
        sessionKey: source,
        routingSessionKey: source,
        sendRunId: "restored-run",
        sendAttempts: 1,
        sessionId: "physical-session",
      }),
    ],
  });
  admitAndSubscribe(host);
  const stored = listStoredChatOutboxes(host)[0]!;
  const client = host.client!;
  const coordinator = createConnectionBootstrapCoordinator();
  onTestFinished(() => coordinator.reset());
  coordinator.setForegroundRoute(visible);
  coordinator.setForegroundPane(host, {
    sessionKey: visible,
    client,
    ready: true,
    replyHost: host,
    replyRunId: () => "restored-run",
  });
  coordinator.prioritizeReconnect(client);
  host.connected = true;
  coordinator.synchronize({ client, connected: true });
  await retireDeliveredQueuedUserTurn(host, "restored-run", stored, { inputConsumed: true });
  expect(readRetainedReconnectReply(host)).toBeUndefined();
});

it.each(["captured live route", "legacy folded route"] as const)(
  "retains the reply when restored history consumes a %s",
  async (scenario) => {
    const sessionKey = "agent:main:main:thread:$Ab";
    const routingSessionKey = scenario === "captured live route" ? sessionKey : undefined;
    const host = makeChatHost({
      sessionKey,
      currentSessionId: "physical-session",
      connected: false,
      requestHandlers: {},
      chatQueue: [
        queued("restored", "Question", 1, "waiting-reconnect", {
          sessionKey,
          routingSessionKey,
          sendRunId: "restored-run",
          sendAttempts: 1,
          sessionId: "physical-session",
        }),
      ],
    });
    admitAndSubscribe(host);
    const stored = listStoredChatOutboxes(host)[0]!;
    expect(stored.sessionKey).toBe(sessionKey.toLowerCase());
    expect(stored.queue[0]?.routingSessionKey).toBe(routingSessionKey);
    expect(readDeliveredQueuedChatSendForRun(host, "restored-run", stored)).toMatchObject({
      sessionId: "physical-session",
    });
    const client = host.client!;
    const coordinator = createConnectionBootstrapCoordinator();
    onTestFinished(() => coordinator.reset());
    coordinator.setForegroundRoute(sessionKey);
    coordinator.setForegroundPane(host, {
      sessionKey,
      client,
      ready: true,
      replyHost: host,
      replyRunId: () => "restored-run",
      replyScope: () => ({
        ownerKey: outboxOwnerKey(host),
        sessionId: host.currentSessionId ?? null,
      }),
    });
    coordinator.prioritizeReconnect(client);
    host.connected = true;
    coordinator.synchronize({ client, connected: true });
    expect(
      await retireDeliveredQueuedUserTurn(host, "restored-run", stored, { inputConsumed: true }),
    ).toBe("retired");
    expect(readRetainedReconnectReply(host)).toMatchObject({
      runId: "restored-run",
      routingSessionKey,
    });
    host.sessionKey = "agent:main:main:thread:$ab";
    expect(readRetainedReconnectReply(host)).toBeUndefined();
  },
);
