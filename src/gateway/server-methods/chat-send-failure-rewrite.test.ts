import { expect, it, vi } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import { markAgentRunFailureReplyPayload } from "../../auto-reply/reply/agent-runner-failure-reply.js";
import { getRuntimeConfig } from "../../config/config.js";
import { loadSessionEntry } from "../../config/sessions/session-accessor.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { heartbeatNotifications } from "../../infra/heartbeat-events.js";
import { initializeGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-helpers.js";
import { getSessionControllerOperation } from "../../sessions/session-controller.js";
import { startGatewayEventSubscriptions } from "../server-runtime-subscriptions.js";
import { createSubscriptionTestFixture } from "../server-runtime-subscriptions.test-support.js";
import { createTestProjection } from "../session-row-projection.read-fixture.test-support.js";
import {
  dispatchInboundMessageMock,
  gatewayReplyMock,
  installGatewayTestHooks,
} from "../test-helpers.js";
import { useBrowserFollowupFixture } from "./chat-send-pending-inputs.test-support.js";

installGatewayTestHooks();
const createFixture = useBrowserFollowupFixture();

it.for([
  { status: "failed", terminal: { fallbackExhaustedFailure: true } },
  {
    status: "timeout",
    terminal: { fallbackExhaustedFailure: true, stopReason: "timeout", timeoutPhase: "provider" },
  },
] as const)(
  "saves a plugin's rewritten notice on the session row after a $status run",
  async ({ status, terminal }, { signal }) => {
    const notice = "I couldn't finish this reply. Please try again later.";
    const fixture = await createFixture({ active: false });
    const runId = `rewritten-${status}`;
    fixture.params.idempotencyKey = runId;
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        {
          hookName: "reply_payload_sending",
          handler: () => ({ payload: { isError: true, text: notice } }),
        },
      ]),
    );
    using projection = await createTestProjection({ cfg: getRuntimeConfig(), modelCatalog: [] });
    const subscriptionParams = createSubscriptionTestFixture().createParams();
    const subscriptions = startGatewayEventSubscriptions({
      ...subscriptionParams,
      getSessionRowProjection: () => projection,
      broadcast: fixture.context.broadcast,
      broadcastToConnIds: fixture.context.broadcastToConnIds,
      nodeSendToSession: fixture.context.nodeSendToSession,
      chatRunState: fixture.context.chatRunState,
      agentRunSeq: fixture.context.agentRunSeq,
      toolEventRecipients: fixture.context.chatRunState.toolEventRecipients,
    });
    vi.mocked(fixture.context.addChatRun).mockImplementation((id, entry) => {
      fixture.context.chatRunState.registry.add(id, entry);
    });
    dispatchInboundMessageMock.mockReset();
    gatewayReplyMock.mockImplementation(async (_ctx, options) => {
      options?.onAgentRunStart?.(runId);
      emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start" } });
      getSessionControllerOperation(fixture.scope.sessionKey)!.freezeAbort();
      emitAgentEvent({
        runId,
        stream: "lifecycle",
        data: {
          phase: "error",
          error: "All models failed (2)",
          errorNotice: "The request took too long.",
          ...terminal,
        },
      });
      return markAgentRunFailureReplyPayload({ text: "The request took too long." });
    });
    try {
      await fixture.send();
      await withinTest(
        vi.waitFor(
          () =>
            expect(loadSessionEntry(fixture.scope)).toMatchObject({ status, lastRunError: notice }),
          { timeout: 15_000 },
        ),
        signal,
      );
    } finally {
      await fixture.cleanup();
      heartbeatNotifications.onEvent = () => {};
      subscriptions.transcriptUnsub();
      subscriptions.lifecycleUnsub();
      await subscriptions.agentUnsub();
      await subscriptionParams.scheduler.stop();
    }
  },
);
