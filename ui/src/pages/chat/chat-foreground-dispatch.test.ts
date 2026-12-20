// @vitest-environment jsdom
import { expect, it, onTestFinished } from "vitest";
import { invalidateChatMetadataForSessionEvent } from "../../lib/chat/chat-metadata-cache.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../../test-helpers/gateway-client.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { requestCalls } from "./chat-host.test-support.ts";
import { createTestChatPane } from "./chat-pane.test-support.ts";
import { requestChatSend } from "./chat-send-request.ts";
import {
  refreshChatMetadata,
  refreshChatModelCatalogOnDemand,
  retireChatMetadataRequests,
} from "./chat-state-refresh.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

useChatSendBrowserFixture();

it.each(["current", "explicit", "different pane", "different run"] as const)(
  "handles automatic session catalog invalidation on a connected send: %s",
  async (mode) => {
    const runId = "rail-run";
    let revision = "before";
    const request = createGatewayRequestMock(async (method, _params, options) => {
      if (method === "chat.send") {
        options?.onSent?.("request");
        return { runId, status: "started" };
      }
      if (method === "models.list") {
        return { models: [], sessionModelRevision: revision };
      }
      return {};
    });
    const client = createTestGatewayClient(request);
    const { pane, state } = createTestChatPane({ client });
    const sessionKey = state.sessionKey;
    const bootstrap = pane.context.connectionBootstrap;
    onTestFinished(() => {
      retireChatMetadataRequests(state);
      bootstrap.reset();
    });
    let turn: string | undefined = mode === "different run" ? "another-run" : runId;
    bootstrap.synchronize({ client, connected: true });
    bootstrap.setForegroundRoute(sessionKey);
    bootstrap.setForegroundPane(pane, {
      sessionKey,
      client,
      ready: true,
      replyHost: mode === "different pane" ? {} : state,
      replyRunId: () => turn,
    });
    const reads = () => requestCalls(request, "models.list");
    await refreshChatMetadata(state, { startup: true });
    expect(reads()).toHaveLength(1);
    await requestChatSend(state, { runId, message: "What time does the train leave?" });
    expect(requestCalls(request, "chat.send")).toHaveLength(1);
    revision = "changed";
    invalidateChatMetadataForSessionEvent(
      client,
      {
        key: sessionKey,
        sessionKey,
        agentId: "main",
        reason: "patch",
        session: { key: sessionKey, sessionModelRevision: revision },
      },
      {},
    );
    if (mode === "current" || mode === "explicit") {
      expect(reads()).toHaveLength(1);
      if (mode === "explicit") {
        await refreshChatModelCatalogOnDemand(state);
        expect(reads()).toHaveLength(2);
      }
      turn = undefined;
      bootstrap.reconcileReply(pane);
    }
    await waitForSolid(() => expect(reads()).toHaveLength(2));
    expect(requestCalls(request, "chat.send")).toHaveLength(1);
  },
);
