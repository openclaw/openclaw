import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import type { dispatchInboundMessage } from "../../auto-reply/dispatch.js";
import type { executeAgentTurn } from "../../auto-reply/reply/agent-runner-execution.js";
import { REPLY_RUN_QUEUED_BEHIND_STUCK_RUN_TEXT } from "../../auto-reply/reply/dispatch-from-config.payloads.js";
import { withFullRuntimeReplyConfig } from "../../auto-reply/reply/get-reply-fast-path.js";
import { clearSessionQueues } from "../../auto-reply/reply/queue/cleanup.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import { onSessionLifecycleEvent } from "../../sessions/session-lifecycle-events.js";
import { dispatchInboundMessageMock, installGatewayTestHooks } from "../test-helpers.js";
import { historyPayload, historyRpc } from "./chat-history-fixture.test-support.js";
import { loadRealChatDispatch } from "./chat-send-authority.test-support.js";
import { useBrowserFollowupFixture } from "./chat-send-pending-inputs.test-support.js";
import { initializeSessionReadContext } from "./sessions-read-cache.test-support.js";

installGatewayTestHooks();
const createFixture = useBrowserFollowupFixture();
const runtime = vi.hoisted(() => ({ execute: vi.fn<typeof executeAgentTurn>() }));
vi.mock("../../auto-reply/reply/agent-runner-execution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../auto-reply/reply/agent-runner-execution.js")>()),
  executeAgentTurn: runtime.execute,
}));

type Fixture = Awaited<ReturnType<typeof createFixture>>;
type DispatchParams = Parameters<typeof dispatchInboundMessage>[0];

type QueueMode = "steer" | "followup";

function queueConfig({ context }: Fixture, mode: QueueMode) {
  const config = withFullRuntimeReplyConfig(context.getRuntimeConfig());
  config.messages = {
    ...config.messages,
    queue: {
      mode,
      allowCollaborativeSteering: false,
      debounceMsByChannel: { webchat: 0 },
    },
  };
  context.getRuntimeConfig = () => config;
  setRuntimeConfigSnapshot(config, config);
  return config;
}

function chatText(fixture: Fixture) {
  return vi
    .mocked(fixture.context.broadcast)
    .mock.calls.filter(([event]) => event === "chat")
    .map(([, payload]) => JSON.stringify(payload))
    .join(" ");
}

async function readQueuedPage({ client, context, params, scope }: Fixture) {
  await initializeSessionReadContext(context);
  const request = historyRpc(context, scope.sessionKey);
  const { pendingInputs } = historyPayload(await request("chat.history", {}, { client }));
  expect(pendingInputs).toMatchObject({
    items: [{ runId: params.idempotencyKey, state: "queued", queued: true }],
  });
  return pendingInputs;
}

async function sendBehindActiveRun(
  sessionKey: string,
  { stuck, mode = "steer" }: { stuck: boolean; mode?: QueueMode },
  signal: AbortSignal,
) {
  const fixture = await createFixture({ sessionKey, preserveContent: true });
  const operation = expectDefined(fixture.activeRun, "earlier reply operation");
  operation.setPhase("running");
  if (stuck) {
    vi.spyOn(operation.watchdog, "isCleanupExhausted").mockReturnValue(true);
  }
  const config = queueConfig(fixture, mode);
  fixture.params.idempotencyKey = `${sessionKey}-input`;
  fixture.params.message = "Are you still there?";
  const dispatchActual = await loadRealChatDispatch();
  const dispatched = createDeferred();
  runtime.execute.mockReset();
  dispatchInboundMessageMock.mockImplementation(async (raw: unknown) =>
    dispatchActual({ ...(raw as DispatchParams), cfg: config }).finally(() => dispatched.resolve()),
  );
  const events: string[] = [];
  const stopEvents = onSessionLifecycleEvent((event) => {
    events.push(event.reason);
  });
  await fixture.send();
  await withinTest(dispatched.promise, signal);
  const cleanup = () => {
    stopEvents();
    operation.complete();
    clearSessionQueues(
      [fixture.scope.sessionKey],
      "reset",
      captureSessionTarget({
        storeScope: fixture.scope.storePath,
        sessionKey: fixture.scope.sessionKey,
        incarnation: fixture.scope.sessionId,
        agentId: fixture.scope.agentId,
      }),
    );
  };
  return { fixture, cleanup, events, operation };
}

it.for(["steer", "followup"] as const)(
  "marks the queued row and sends no answer delta behind a run whose cleanup is exhausted (%s mode)",
  async (mode, { signal }) => {
    const { fixture, cleanup, events, operation } = await sendBehindActiveRun(
      `agent:main:dashboard:stuck-run-notice-${mode}`,
      { stuck: true, mode },
      signal,
    );
    try {
      await vi.waitFor(() => expect(events).toContain("agent.input.queue-status"), {
        timeout: 5_000,
      });
      expect(await readQueuedPage(fixture)).toHaveProperty("items.0.stuck", true);
      vi.mocked(operation.watchdog.isCleanupExhausted).mockReturnValue(false);
      expect(await readQueuedPage(fixture)).not.toHaveProperty("items.0.stuck");
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(chatText(fixture)).not.toContain(
        JSON.stringify(REPLY_RUN_QUEUED_BEHIND_STUCK_RUN_TEXT).slice(1, -1),
      );
      expect(runtime.execute).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  },
);

it("queues quietly behind a healthy run", async ({ signal }) => {
  const { fixture, cleanup, events } = await sendBehindActiveRun(
    "agent:main:dashboard:healthy-run-no-notice",
    { stuck: false },
    signal,
  );
  try {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(chatText(fixture)).not.toContain("is stuck and could not be stopped");
    expect(await readQueuedPage(fixture)).not.toHaveProperty("items.0.stuck");
    expect(events).not.toContain("agent.input.queue-status");
    expect(runtime.execute).not.toHaveBeenCalled();
  } finally {
    cleanup();
  }
});
