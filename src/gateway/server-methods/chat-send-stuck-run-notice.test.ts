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
import { dispatchInboundMessageMock, installGatewayTestHooks } from "../test-helpers.js";
import { loadRealChatDispatch } from "./chat-send-authority.test-support.js";
import { useBrowserFollowupFixture } from "./chat-send-pending-inputs.test-support.js";

installGatewayTestHooks();
const createFixture = useBrowserFollowupFixture();
const runtime = vi.hoisted(() => ({ execute: vi.fn<typeof executeAgentTurn>() }));
vi.mock("../../auto-reply/reply/agent-runner-execution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../auto-reply/reply/agent-runner-execution.js")>()),
  executeAgentTurn: runtime.execute,
}));

type Fixture = Awaited<ReturnType<typeof createFixture>>;
type DispatchParams = Parameters<typeof dispatchInboundMessage>[0];

function steeringConfig({ context }: Fixture) {
  const config = withFullRuntimeReplyConfig(context.getRuntimeConfig());
  config.messages = {
    ...config.messages,
    queue: {
      mode: "steer",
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

async function sendBehindActiveRun(sessionKey: string, stuck: boolean, signal: AbortSignal) {
  const fixture = await createFixture({ sessionKey, preserveContent: true });
  const operation = expectDefined(fixture.activeRun, "earlier reply operation");
  operation.setPhase("running");
  if (stuck) {
    // The reply watchdog stopped this operation and no forced cleanup is left to retire it.
    // session-controller.watchdog.test.ts drives that state through the real watchdog.
    vi.spyOn(operation.watchdog, "isCleanupExhausted").mockReturnValue(true);
  }
  const config = steeringConfig(fixture);
  fixture.params.idempotencyKey = `${sessionKey}-input`;
  fixture.params.message = "Are you still there?";
  const dispatchActual = await loadRealChatDispatch();
  const dispatched = createDeferred();
  runtime.execute.mockReset();
  dispatchInboundMessageMock.mockImplementation(async (raw: unknown) =>
    dispatchActual({ ...(raw as DispatchParams), cfg: config }).finally(() => dispatched.resolve()),
  );
  await fixture.send();
  await withinTest(dispatched.promise, signal);
  const cleanup = () => {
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
  return { fixture, cleanup };
}

it("tells the sender when their message is queued behind a run whose cleanup is exhausted", async ({
  signal,
}) => {
  const { fixture, cleanup } = await sendBehindActiveRun(
    "agent:main:dashboard:stuck-run-notice",
    true,
    signal,
  );
  try {
    // Queue notices publish after dispatch settles.
    await vi.waitFor(
      () =>
        expect(chatText(fixture)).toContain(
          JSON.stringify(REPLY_RUN_QUEUED_BEHIND_STUCK_RUN_TEXT).slice(1, -1),
        ),
      { timeout: 5_000 },
    );
    // The message stays queued and does not run while the earlier run is held.
    expect(runtime.execute).not.toHaveBeenCalled();
  } finally {
    cleanup();
  }
});

it("queues quietly behind a healthy run", async ({ signal }) => {
  const { fixture, cleanup } = await sendBehindActiveRun(
    "agent:main:dashboard:healthy-run-no-notice",
    false,
    signal,
  );
  try {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(chatText(fixture)).not.toContain("is stuck and could not be stopped");
    expect(runtime.execute).not.toHaveBeenCalled();
  } finally {
    cleanup();
  }
});
