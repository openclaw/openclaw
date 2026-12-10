import { vi } from "vitest";
import { makeBootRoster } from "../../app/bootstrap.test-support.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { makeRequestMock } from "./chat-host.test-support.ts";
import { createTestChatPane, type TestChatPane } from "./chat-pane.test-support.ts";
import * as chatThread from "./components/chat-thread-interactions.ts";

export function createReconnectRequest(
  startup: ChatHistoryResult | Promise<ChatHistoryResult>,
  handlers: Parameters<typeof makeRequestMock>[0] = {},
) {
  return makeRequestMock({
    "chat.startup": startup,
    "agents.list": makeBootRoster(),
    "chat.metadata": { commands: [] },
    "models.list": { models: [] },
    "models.authStatus": { ts: 1, providers: [] },
    "sessions.branches.list": { branches: [] },
    "sessions.subscribe": { subscribed: true },
    "sessions.list": sessionsResult([], 0),
    "sessions.messages.subscribe": (params: { key: string }) => ({ key: params.key }),
    "question.list": { questions: [] },
    "sessions.companion.state": { exchanges: [] },
    ...handlers,
  });
}

export function reconnectPane(
  startup: ChatHistoryResult | Promise<ChatHistoryResult>,
  handlers?: Parameters<typeof makeRequestMock>[0],
) {
  const request = createReconnectRequest(startup, handlers);
  const client = createTestGatewayClient(request);
  return { request, client, ...createTestChatPane({ client }) };
}

export function disconnect(pane: TestChatPane) {
  pane.applyGatewaySnapshot({
    ...pane.context.gateway.snapshot,
    phase: "reconnecting",
    hello: null,
  });
}

export function cleanupConnectionLifecycle() {
  vi.useRealTimers();
  vi.restoreAllMocks();
  chatThread.resetThreadPresentation();
  window.localStorage.removeItem("openclaw:skip-rewind-confirm");
  document.documentElement.removeAttribute("data-openclaw-remote-ingress");
}
