import { assert, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { registerAgentSessionLoopTestLifecycle } from "../../agents/sessions/agent-session-loop-correctness.test-support.js";
import { createQueueTestRun } from "../../auto-reply/reply/queue.test-helpers.js";
import { enqueueFollowupRun } from "../../auto-reply/reply/queue/enqueue.js";
import { controllerSource, controllerTarget } from "../../sessions/controller-core.test-support.js";
import {
  bindSessionControllerSource,
  releaseSessionControllerClaim,
  retireSessionControllerInput,
  tryClaimSessionControllerTask,
} from "../../sessions/session-controller.mailbox.js";
import { captureSessionControllerInterruptBefore } from "../../sessions/session-controller.stop-runtime.js";
import { stopSession } from "../../sessions/session-controller.stop.js";
import { dispatchInboundMessageMock, installGatewayTestHooks } from "../test-helpers.js";
import { useBrowserFollowupFixture } from "./chat-send-pending-inputs.test-support.js";

installGatewayTestHooks();
registerAgentSessionLoopTestLifecycle();
const createFixture = useBrowserFollowupFixture();

it("leaves the active run intact when replacement session settings are stale", async () => {
  await using fixture = await createFixture();
  const active = fixture.activeRun;
  assert(active, "Expected an active fixture run");
  fixture.params.queueMode = "interrupt";
  fixture.params.expectedPermissionMode = "full";

  const respond = await fixture.send();

  expect(respond.mock.calls[0]).toMatchObject({
    0: false,
    2: { code: "INVALID_REQUEST", details: { reason: "session-settings-changed" } },
  });
  expect(active.abortSignal.aborted).toBe(false);
  expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
});

it("interrupts startup without cancelling an older queued follow-up", async () => {
  await using fixture = await createFixture({ active: false });
  const cancelled = vi.fn();
  const { storePath, sessionKey, sessionId } = fixture.scope;
  const target = controllerTarget(storePath, sessionKey, sessionId);
  const queued = controllerSource(target);
  const followup = createQueueTestRun({ prompt: "Keep this follow-up" }, { sessionKey, sessionId });
  bindSessionControllerSource(queued, followup);
  const pending = controllerSource(target, {
    adapter: { cancel: cancelled },
  });
  fixture.params.queueMode = "interrupt";
  fixture.params.deliver = false;
  try {
    expect(
      enqueueFollowupRun(sessionKey, followup, { mode: "followup" }, "none", undefined, false),
    ).toBe(true);
    const respond = await fixture.send();
    expect(queued.abortSignal.aborted).toBe(false);
    expect(queued.phase).toBe("waiting");
    expect(cancelled).toHaveBeenCalledOnce();
    expect(pending.abortSignal.aborted).toBe(true);
    expect(respond.mock.calls[0]).toMatchObject({
      0: true,
      1: { status: "started", interruptedActiveRun: true },
    });
  } finally {
    retireSessionControllerInput(queued);
    retireSessionControllerInput(pending);
  }
});

it("captures earlier claimed admissions without capturing another incarnation or later arrivals", () => {
  const store = "/synthetic/chat-interrupt/sessions.json";
  const key = "agent:main:interrupt-capture";
  const target = controllerTarget(store, key, "current-session");
  const reserve = (incarnation = target.incarnation) =>
    controllerSource(controllerTarget(store, key, incarnation));
  const previous = reserve();
  const claim = tryClaimSessionControllerTask(previous);
  assert(claim);
  const otherIncarnation = reserve("previous-session");
  const incoming = reserve();
  const capture = captureSessionControllerInterruptBefore(incoming);
  assert(capture, "Expected the earlier admission to be captured");
  const successor = reserve();
  try {
    expect(stopSession({ source: "interrupt", capture }).aborted).toBe(true);
    expect(
      [previous, otherIncarnation, incoming, successor].map((input) => input.abortSignal.aborted),
    ).toEqual([true, false, false, false]);
  } finally {
    releaseSessionControllerClaim(claim);
    for (const input of [otherIncarnation, previous, incoming, successor]) {
      retireSessionControllerInput(input);
    }
  }
});

it("acknowledges an interrupt while a finalizing owner refuses cancellation", async () => {
  await using fixture = await createFixture();
  const active = fixture.activeRun;
  assert(active, "Expected an active fixture run");
  const cleanup = createDeferred();
  using _ = { [Symbol.dispose]: cleanup.resolve };
  active.registerExecutionCleanup(() => cleanup.promise);
  const settled = vi.fn();
  void active.ownerSettlement.then(settled);
  const cancel = vi.fn();
  active.attachBackend({ kind: "embedded", cancel });
  active.freezeAbort();
  fixture.params.queueMode = "interrupt";
  const respond = await fixture.send();
  expect(cancel).not.toHaveBeenCalled();
  expect(active.abortSignal.aborted).toBe(false);
  expect(settled).not.toHaveBeenCalled();
  const payload = respond.mock.calls[0]?.[1];
  expect(respond.mock.calls[0]).toMatchObject({ 0: true, 1: { status: "started" } });
  expect(payload).not.toHaveProperty("interruptedActiveRun");
}, 10_000);
