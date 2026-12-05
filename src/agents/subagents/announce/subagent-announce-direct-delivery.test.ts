import assert from "node:assert/strict";
import { expect, it, onTestFinished, vi } from "vitest";
import { GatewayClientRequestError } from "../../../../packages/gateway-client/src/request-error.js";
import { awaitGateBeforeSettlement, withinTest } from "../../../../test/helpers/promise.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { createLifecycleTypingManager } from "../../../gateway/lifecycle-typing.js";
import { registerGatewayLifecycleRuntime } from "../../../gateway/server-lifecycle-runtime-context.js";
import type { dispatchGatewayMethodInProcess } from "../../../gateway/server-plugin-in-process-dispatch.js";
import type { sendMessage } from "../../../infra/outbound/message.js";
import { createOwnedTestInstance } from "../../../plugins/plugin-instance.test-support.js";
import { PluginInvocationScope } from "../../../plugins/plugin-invocation-scope.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../../plugins/runtime.js";
import { getPluginRegistryForContext } from "../../../plugins/runtime/gateway-request-scope.js";
import { withSessionTurn } from "../../../sessions/session-controller.admission.js";
import type { ReplyBackendMessageInjectionV2 } from "../../../sessions/session-controller.contracts.js";
import { captureSessionTarget } from "../../../sessions/session-controller.lifecycle.js";
import {
  adoptSessionControllerSource,
  clearSessionControllerMailbox,
  reserveSessionControllerSource,
  retireSessionControllerInput,
} from "../../../sessions/session-controller.mailbox.js";
import { createReplyOperation } from "../../../sessions/session-controller.operation.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import * as embeddedRuns from "../../embedded-agent-runner/runs.js";
import { createAgentRunRestartAbortError } from "../../run-termination.js";
import { taskCompletionEvents } from "../../subagent-test-fixtures.test-helpers.js";
import { withGatewayToolCallerIdentity } from "../../tools/gateway-caller-context.js";
import { deliverSubagentAnnouncement, testing } from "./subagent-announce-delivery.test-support.js";
import { sendSubagentAnnounceDirectly } from "./subagent-announce-direct-delivery.js";

const sentDeliveryStatus = { status: "sent", resultCount: 1 } as const;
const response = (payloads: unknown[] = [], deliveryStatus?: unknown) => ({
  status: "ok",
  result: { payloads, ...(deliveryStatus ? { deliveryStatus } : {}) },
});
const unconfirmedCommit = {
  transcriptCommit: "unconfirmed",
  errorMessage: "commit outcome unknown",
} as const;
const queued = {
  delivered: false,
  reason: "requester_turn_pending",
  disposition: "session_queued",
} as const;

const sessionKey = "agent:main:requester-settle";
const sourceRunId = "announce-requester-settle";

function setup(sourceTool = "subagent_settle", requesterKey = sessionKey) {
  const controller = new AbortController();
  let ownedDelivery: ReturnType<typeof deliverSubagentAnnouncement> | undefined;
  const dispatchEntered = createDeferredCore();
  const dispatchDone = createDeferredCore<unknown>();
  const initialEntry: SessionEntry = {
    sessionId: "requester-session",
    lifecycleRevision: "requester-revision",
    updatedAt: 1,
  };
  const state = { entry: initialEntry, allowed: true, active: false };
  const storePath = "/synthetic/requester-completion/sessions.json";
  const cfg: OpenClawConfig = { session: { store: storePath } };
  const target = captureSessionTarget({
    storeScope: storePath,
    sessionKey: requesterKey,
    agentId: "main",
    incarnation: initialEntry.sessionId,
  });
  let executionStarted: (() => unknown) | undefined;
  const dispatch = vi.fn(async function <T>(
    ...args: Parameters<typeof dispatchGatewayMethodInProcess>
  ) {
    executionStarted = args[2]?.onExecutionStarted;
    args[2]?.onAccepted?.({ status: "accepted" });
    dispatchEntered.resolve();
    return (await dispatchDone.promise) as T;
  });
  onTestFinished(async () => {
    // Revoke, release, and join before restoring shared dependencies.
    controller.abort();
    dispatchDone.resolve({ status: "error", stopReason: "rpc" });
    await Promise.allSettled(ownedDelivery ? [ownedDelivery] : []);
    testing.setDepsForTest();
  });
  const send = vi.fn<typeof sendMessage>(async () => {
    throw new Error("Unexpected replay");
  });
  testing.setDepsForTest({
    getRuntimeConfig: () => cfg,
    loadRequesterSessionEntry: (key) => ({
      cfg,
      canonicalKey: key,
      agentId: "main",
      storePath,
      entry: state.entry,
    }),
    getRequesterSessionActivity: () => ({
      sessionId: initialEntry.sessionId,
      isActive: state.active,
      target,
    }),
    dispatchGatewayMethodInProcess: dispatch,
    sendMessage: send,
  });
  const params: Parameters<typeof deliverSubagentAnnouncement>[0] = {
    requesterSessionKey: requesterKey,
    requesterAgentId: "main",
    targetRequesterSessionKey: requesterKey,
    triggerMessage: "All children settled",
    directOrigin: { channel: "slack", to: "channel:C123", accountId: "acct-1" },
    sourceTool,
    requesterIsSubagent: false,
    expectsCompletionMessage: sourceTool !== "subagent_settle",
    requireVisibleReply: sourceTool !== "agent_harness_completion",
    directIdempotencyKey: sourceRunId,
    isSourceSessionEffectsAllowed: () => state.allowed,
    signal: controller.signal,
  };
  return {
    target,
    startDelivery: () => (ownedDelivery = deliverSubagentAnnouncement(params)),
    state,
    params,
    controller,
    dispatch,
    dispatchEntered,
    dispatchDone,
    startExecution: () => executionStarted?.(),
    send,
  };
}

function steering(
  fixture: ReturnType<typeof setup>,
  inject: ReplyBackendMessageInjectionV2["queueMessage"],
  phase: "running" | "preflight_compacting" = "running",
  runId?: string,
) {
  const { target } = fixture;
  const operation = createReplyOperation({
    sessionKey,
    sessionId: fixture.state.entry.sessionId,
    resetTriggered: false,
    target,
  });
  operation.setPhase(phase);
  const queueMessage = vi.fn(inject);
  operation.attachBackend({
    kind: "embedded",
    runId,
    cancel() {},
    supportsTranscriptCommitWait: true,
    messageInjectionV2: { version: 2, isAvailable: () => true, queueMessage },
  });
  const input = reserveSessionControllerSource(sessionKey, {
    target,
    policy: { mode: "followup" },
  });
  onTestFinished(() => {
    operation.complete();
    retireSessionControllerInput(input);
    clearSessionControllerMailbox(input.mailbox, () => {});
  });
  fixture.state.active = true;
  return { queueMessage, input, operation };
}

it.each(["rpc", "restart"])(
  "settles a private completion interrupted by %s",
  async (stopReason) => {
    const fixture = setup("subagent_announce");
    fixture.params.completionTarget = "parent";
    const delivery = fixture.startDelivery();
    await fixture.dispatchEntered.promise;
    fixture.dispatchDone.resolve({ status: "timeout", stopReason });
    expect(await delivery).toMatchObject({
      delivered: false,
      disposition: stopReason === "restart" ? "retryable" : "intentional_non_delivery",
    });
    expect(fixture.send).not.toHaveBeenCalled();
  },
);

it("delivers the one-shot ACP helper result with its exact child revision", async ({ signal }) => {
  const fixture = setup("subagent_announce");
  const childSessionKey = "agent:main:acp:helper";
  fixture.params.sourceSessionKey = childSessionKey;
  fixture.params.oneShotSourceRevision = "helper-revision";
  fixture.params.internalEvents = taskCompletionEvents({
    childSessionKey,
    childSessionId: "helper-session-id",
  });
  const delivery = fixture.startDelivery();
  await withinTest(
    awaitGateBeforeSettlement(fixture.dispatchEntered.promise, delivery, "Missed helper delivery"),
    signal,
  );
  const dispatchedHandoff = fixture.dispatch.mock.calls[0]?.[2]?.delegatedToolPolicyHandoff;
  fixture.dispatchDone.resolve(response([{ text: "Helper completed" }], sentDeliveryStatus));
  expect(await withinTest(delivery, signal)).toMatchObject({ delivered: true, path: "direct" });
  expect(dispatchedHandoff).toMatchObject({
    sourceSessionKey: childSessionKey,
    sourceSessionId: "helper-session-id",
    oneShotSourceRevision: "helper-revision",
    targetSessionKey: sessionKey,
    targetSessionId: fixture.state.entry.sessionId,
    idempotencyKey: sourceRunId,
  });
  expectNoReplay(fixture);
});

function expectNoReplay(fixture: ReturnType<typeof setup>, dispatches = 1) {
  expect(fixture.dispatch).toHaveBeenCalledTimes(dispatches);
  expect(fixture.send).not.toHaveBeenCalled();
}

it.each(["resumed", "preparing", "idle"] as const)(
  "delivers a restart-terminated child's result to the %s requester session",
  async (state) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const fixture = setup("subagent_announce");
    const dispatch = fixture.dispatch.getMockImplementation()!;
    fixture.dispatch.mockImplementation(async function <T>(
      ...args: Parameters<typeof dispatchGatewayMethodInProcess>
    ) {
      const input = args[2]?.controllerInput;
      assert(input);
      adoptSessionControllerSource(input, {
        protocolRunId: fixture.params.directIdempotencyKey,
        target: fixture.target,
        policy: input.policy,
        adapter: {},
      });
      return (await withSessionTurn(
        {
          sessionKey,
          sessionId: fixture.state.entry.sessionId,
          target: fixture.target,
          controllerInput: input,
        },
        () => dispatch(...args),
      )) as T;
    });
    const original = steering(
      fixture,
      async () => assert.fail("Retired requester received input"),
      "running",
      "pre-restart",
    );
    const child = createReplyOperation({
      sessionKey: "agent:worker:subagent:interrupted-child",
      sessionId: "child-session",
      resetTriggered: false,
    });
    original.operation.abortForRestart();
    child.abortForRestart();
    original.operation.complete();
    child.complete();
    retireSessionControllerInput(original.input);
    fixture.params.sourceSessionKey = "agent:worker:subagent:interrupted-child";
    fixture.params.internalEvents = taskCompletionEvents({
      childSessionKey: fixture.params.sourceSessionKey,
      status: "error",
      statusLabel: "failed: Gateway stopped",
      result: "(no output)",
      noVisibleResult: true,
    });
    const received: string[] = [];
    const childTerminal = createDeferredCore();
    const resumed =
      state !== "idle"
        ? steering(
            fixture,
            async (_text, options) => {
              options?.onQueueAccepted?.(true);
              received.push(options?.currentInboundContext?.text ?? "");
              childTerminal.resolve();
            },
            state === "preparing" ? "preflight_compacting" : "running",
            "restart-recovery",
          )
        : undefined;
    const parentContinuation = childTerminal.promise.then(() => "child failure handled");
    const input =
      resumed?.input ??
      reserveSessionControllerSource(sessionKey, {
        target: fixture.target,
        policy: { mode: "followup" },
      });
    fixture.params.controllerInput = input;
    fixture.dispatchDone.resolve(
      response([{ text: "Child interruption handled" }], sentDeliveryStatus),
    );
    try {
      const delivery = fixture.startDelivery();
      let settled: Awaited<typeof delivery> | undefined;
      void delivery.then((result) => {
        settled = result;
      });
      if (state === "preparing") {
        setTimeout(() => resumed!.operation.setPhase("running"), 10);
      }
      await vi.advanceTimersByTimeAsync(10);
      expect(settled).toMatchObject({ delivered: true, path: resumed ? "steered" : "direct" });
      expect(original.queueMessage).not.toHaveBeenCalled();
      if (resumed) {
        expect(received).toHaveLength(1);
        expect(received[0]).toContain("Gateway stopped");
        await expect(parentContinuation).resolves.toBe("child failure handled");
        resumed.operation.complete();
        expect(resumed.operation.result).toMatchObject({ kind: "completed" });
        expect(fixture.dispatch).not.toHaveBeenCalled();
      } else {
        expect(fixture.dispatch).toHaveBeenCalledOnce();
        expect(fixture.dispatch.mock.calls[0]?.[1]).toMatchObject({ sessionKey });
      }
    } finally {
      resumed?.operation.complete();
      retireSessionControllerInput(input);
    }
  },
);

it.for(["subagent_settle", "subagent_announce"] as const)(
  "passes only retained requester identity into %s agent admission",
  async (sourceTool, { signal }) => {
    const fixture = setup(sourceTool);
    const requesterOrigin = { sessionKey, messageProvider: "discord", senderId: "owner-fixture" };
    const assertCurrent = vi.fn();
    const delivery = withGatewayToolCallerIdentity(
      {
        agentId: "main",
        sessionKey,
        requesterOrigin,
        personalToolIdentityScoped: true,
        personalToolSelection: { requesterOrigin, assertCurrent },
        fullPermission: true,
        sessionEventToolsAllow: ["openclaw"],
      },
      fixture.startDelivery,
    );
    await withinTest(
      awaitGateBeforeSettlement(
        fixture.dispatchEntered.promise,
        delivery,
        "retained requester dispatch not reached",
      ),
      signal,
    );
    expect(fixture.dispatch.mock.calls[0]?.[2]?.agentToolCaller).toEqual({
      agentId: "main",
      sessionKey,
      requesterOrigin,
      assertCurrent,
    });
    fixture.dispatchDone.resolve(response([{ text: "Completed" }], sentDeliveryStatus));
    await withinTest(delivery, signal);
  },
);

it("delivers a text fallback on the current generation after its producer releases", async ({
  signal,
}) => {
  const fixture = setup("subagent_announce");
  fixture.params.directOrigin = { channel: "discord", to: "dm:U123" };
  fixture.params.sourceSessionKey = "agent:worker:subagent:child";
  fixture.params.internalEvents = taskCompletionEvents({ childSessionId: "child-session-id" });
  const predecessor = createOwnedTestInstance("announce-predecessor");
  const successor = createOwnedTestInstance("announce-successor");
  const shared = createOwnedTestInstance("announce-shared");
  const currentRegistry = successor.owner!.registry!;
  const invocations = new PluginInvocationScope(
    predecessor.owner!.registry!,
    [predecessor, shared],
    { retained: true },
  );
  const oldCallback = invocations.wrap(predecessor.wrap(() => "previous"));
  const sharedCallback = shared.wrap(() => "shared");
  fixture.send.mockImplementation(async () => {
    expect(getPluginRegistryForContext()).toBe(currentRegistry);
    expect(sharedCallback()).toBe("shared");
    return {
      channel: "discord",
      to: "dm:U123",
      via: "direct",
      mediaUrl: null,
      result: { messageId: "completion-message" },
    };
  });
  const original = captureActivePluginRegistrySnapshot();
  let delivery: ReturnType<typeof fixture.startDelivery> | undefined;
  try {
    setActivePluginRegistry(currentRegistry);
    delivery = invocations.run(() => fixture.startDelivery());
    await withinTest(
      awaitGateBeforeSettlement(
        fixture.dispatchEntered.promise,
        delivery,
        "Missed requester dispatch",
      ),
      signal,
    );
    invocations.release();
    expect(() => oldCallback()).toThrow("Plugin announce-predecessor consumer is closed");
    fixture.dispatchDone.resolve(response([{ text: "unsent parent completion" }]));
    const result = await withinTest(delivery, signal);
    expect(fixture.send).toHaveBeenCalledOnce();
    await expect(fixture.send.mock.results[0]!.value).resolves.toMatchObject({
      result: { messageId: "completion-message" },
    });
    expect(result).toMatchObject({ delivered: true, path: "direct" });
    expect(fixture.dispatch).toHaveBeenCalledOnce();
    expect(fixture.dispatch.mock.calls[0]?.[1]).toMatchObject({ idempotencyKey: sourceRunId });
    expect(fixture.send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ idempotencyKey: `${sourceRunId}:text-direct` }),
    );
  } finally {
    invocations.release();
    fixture.dispatchDone.resolve(response());
    await Promise.allSettled(delivery ? [delivery] : []);
    restoreActivePluginRegistrySnapshot(original);
  }
});

it.each([false, true])("preserves a committed direct completion (restart=%s)", async (restart) => {
  const fixture = setup("agent_harness_completion");
  const expected = { delivered: true, path: "direct" };
  const { queueMessage, input } = steering(fixture, vi.fn());
  fixture.dispatchDone.resolve({
    ...response([{ text: "Completed directly" }], sentDeliveryStatus),
    ...(restart ? { status: "timeout", stopReason: "restart" } : {}),
  });
  const result = await deliverSubagentAnnouncement({
    ...fixture.params,
    controllerInput: input,
    requireDirectDelivery: true,
  });
  expect(result).toMatchObject(expected);
  expect(result.phases).toEqual([
    {
      phase: "direct-primary",
      ...expected,
      deliveredAt: undefined,
      enqueuedAt: undefined,
      error: undefined,
    },
  ]);
  expect(queueMessage).not.toHaveBeenCalled();
  const options = fixture.dispatch.mock.calls[0]?.[2];
  expect(options).toMatchObject({ controllerInput: input, replyExpectation: "optional" });
});

it("keeps the same completion input when timeout recovery ends without a backend", async ({
  signal,
}) => {
  const fixture = setup("subagent_announce");
  const recoveryEntered = createDeferredCore();
  const releaseRecovery = createDeferredCore();
  const recovery = withSessionTurn(
    { target: fixture.target, sessionKey, sessionId: fixture.state.entry.sessionId },
    async (operation) => {
      assert(operation, "Missing timeout recovery operation");
      operation.setPhase("preflight_compacting");
      recoveryEntered.resolve();
      await releaseRecovery.promise;
    },
  );
  const abandonment = vi
    .spyOn(embeddedRuns, "resolveEmbeddedRunAbandonment")
    .mockReturnValue("recovering_timeout");
  fixture.state.active = true;
  let input: ReturnType<typeof reserveSessionControllerSource> | undefined;
  let delivery: ReturnType<typeof fixture.startDelivery> | undefined;
  try {
    await withinTest(recoveryEntered.promise, signal);
    input = reserveSessionControllerSource(sessionKey, {
      target: fixture.target,
      policy: { mode: "followup" },
    });
    const parentClaim = input.mailbox.claim;
    fixture.params.controllerInput = input;
    delivery = fixture.startDelivery();
    expect(input.mailbox.claim).toBe(parentClaim);
    expect(input.phase).not.toBe("consumed");
    releaseRecovery.resolve();
    await recovery;
    await withinTest(
      awaitGateBeforeSettlement(
        fixture.dispatchEntered.promise,
        delivery,
        "Completion lost its controller input",
      ),
      signal,
    );
    expect(fixture.dispatch.mock.calls[0]?.[2]?.controllerInput).toBe(input);
    expect(input.phase).not.toBe("consumed");
    fixture.dispatchDone.resolve(response([{ text: "Recovered completion" }], sentDeliveryStatus));
    await expect(delivery).resolves.toMatchObject({ delivered: true, path: "direct" });
    expectNoReplay(fixture);
  } finally {
    releaseRecovery.resolve();
    fixture.dispatchDone.resolve(response());
    if (input) {
      retireSessionControllerInput(input);
    }
    await Promise.allSettled([recovery, delivery, input?.settlement.promise]);
    abandonment.mockRestore();
  }
});

it("hands off a child result while its cron requester holds the turn without a backend", async ({
  signal,
}) => {
  const cronSessionKey = "agent:main:cron:job:run:run-1";
  const fixture = setup("subagent_announce", cronSessionKey);
  const entered = createDeferredCore();
  const release = createDeferredCore();
  const parent = withSessionTurn(
    {
      target: fixture.target,
      sessionKey: cronSessionKey,
      sessionId: fixture.state.entry.sessionId,
    },
    async (operation) => {
      assert(operation);
      operation.setPhase("preflight_compacting");
      entered.resolve();
      await release.promise;
    },
  );
  let input: ReturnType<typeof reserveSessionControllerSource> | undefined;
  let delivery: ReturnType<typeof fixture.startDelivery> | undefined;
  try {
    await withinTest(entered.promise, signal);
    input = reserveSessionControllerSource(cronSessionKey, {
      target: fixture.target,
      policy: { mode: "followup" },
    });
    fixture.params.controllerInput = input;
    delivery = fixture.startDelivery();
    expect(await withinTest(delivery, signal)).toMatchObject({
      delivered: false,
      reason: "completion_handoff_pending",
    });
    expectNoReplay(fixture, 0);
  } finally {
    release.resolve();
    if (input) {
      retireSessionControllerInput(input);
    }
    await Promise.allSettled([parent, delivery, input?.settlement.promise]);
  }
});

it("reports no attempted completion phase when cancelled before dispatch", async () => {
  const fixture = setup();
  fixture.controller.abort();
  await expect(fixture.startDelivery()).resolves.toMatchObject({
    delivered: false,
    path: "none",
    reason: "requester_aborted",
    disposition: "retryable",
  });
  expectNoReplay(fixture, 0);
});

it.each([
  { outcome: "accepted", change: "admission" },
  { outcome: "indeterminate", change: "admission" },
  { outcome: "accepted", change: "effects" },
  { outcome: "indeterminate", change: "effects" },
  { outcome: "accepted", change: "yield" },
  { outcome: "indeterminate", change: "yield" },
  { outcome: "accepted", change: "before admission" },
] as const)("steering $outcome after $change", async ({ outcome, change }) => {
  const fixture = setup("subagent_announce");
  let admission = change !== "before admission";
  let yielded = false;
  const { queueMessage, input } = steering(fixture, async (_text, options, assertCurrent) => {
    assertCurrent();
    options?.onQueueAccepted?.(true);
    admission = false;
    fixture.state.allowed = change !== "effects";
    yielded = change === "yield";
    return outcome === "indeterminate" ? unconfirmedCommit : undefined;
  });
  const result = await sendSubagentAnnounceDirectly({
    ...fixture.params,
    controllerInput: input,
    isSourceSessionAdmissionAllowed: () => admission,
    isCompletionOwnedByRequesterYield: () => yielded,
  });
  if (change === "before admission") {
    expect(result).toMatchObject({ delivered: false, reason: "completion_handoff_pending" });
    expect(queueMessage).not.toHaveBeenCalled();
  } else {
    expect(queueMessage).toHaveBeenCalledOnce();
    // A committed steer is the delivery; only an unconfirmed commit still depends on its owner.
    expect(result).toMatchObject(
      outcome === "accepted"
        ? { delivered: true, path: "steered" }
        : change === "admission"
          ? {
              delivered: false,
              path: "steered",
              disposition: "ambiguous",
              error: "commit outcome unknown",
            }
          : { delivered: false, reason: "source_owner_changed" },
    );
  }
  expectNoReplay(fixture, 0);
});

it.each([
  "completed",
  "cancelled",
  "authority revoked",
  "private",
  "child",
  "session-only",
] as const)("scopes resumed parent activity to its live visible run (%s)", async (ending) => {
  await import("../../agent-scope-config.js");
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  const sendTyping = vi.fn(async () => {});
  const clearTyping = vi.fn(async () => {});
  const typing = createLifecycleTypingManager({
    getConfig: () => ({}),
    isAvailable: () => true,
    resolveAdapter: async () => ({ sendTypingGuarded: sendTyping, clearTyping }),
  });
  const unused = async () => {
    throw new Error("unexpected lifecycle dispatch");
  };
  const unregister = registerGatewayLifecycleRuntime({
    dispatchSessionMethod: unused,
    dispatchAgent: unused,
    waitForAgent: unused,
    sendNotice: unused,
    startTyping: (params) => typing.start(params),
  });
  const fixture = setup();
  fixture.params.directOrigin = {
    channel: "telegram",
    to: "123",
    accountId: "work",
    threadId: "42",
  };
  const visible = ending !== "private" && ending !== "child" && ending !== "session-only";
  if (ending === "private") {
    fixture.params.completionTarget = "parent";
  }
  if (ending === "child") {
    fixture.params.requesterIsSubagent = true;
  }
  if (ending === "session-only") {
    fixture.params.directOrigin = undefined;
  }
  onTestFinished(() => {
    typing.close();
    unregister();
    vi.useRealTimers();
  });
  const delivery = fixture.startDelivery();
  await fixture.dispatchEntered.promise;
  await vi.advanceTimersByTimeAsync(0);
  expect(sendTyping).not.toHaveBeenCalled();
  fixture.startExecution();
  await vi.advanceTimersByTimeAsync(0);
  if (!visible) {
    expect(sendTyping).not.toHaveBeenCalled();
    fixture.dispatchDone.resolve(response());
    await delivery;
    expect(clearTyping).not.toHaveBeenCalled();
    return;
  }
  expect(sendTyping).toHaveBeenCalledWith(
    expect.objectContaining({ to: "123", accountId: "work", threadId: "42" }),
  );
  await vi.advanceTimersByTimeAsync(65_000);
  expect(sendTyping.mock.calls.length).toBeGreaterThan(10);
  if (ending === "cancelled") {
    fixture.controller.abort();
  }
  if (ending === "authority revoked") {
    fixture.state.allowed = false;
  }
  if (ending !== "completed") {
    await vi.advanceTimersByTimeAsync(3_000);
    expect(clearTyping).toHaveBeenCalledOnce();
  }
  fixture.dispatchDone.resolve(response([{ text: "Done" }], sentDeliveryStatus));
  await delivery;
  await vi.advanceTimersByTimeAsync(0);
  const count = sendTyping.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(sendTyping).toHaveBeenCalledTimes(count);
  expect(clearTyping).toHaveBeenCalledOnce();
});
it.each([
  ["pending settle response", { status: "accepted", runId: "pending-requester" }, queued],
  [
    "cancelled requester turn",
    { status: "timeout", stopReason: "rpc", replaySafe: true },
    { disposition: "retryable", reason: "requester_aborted" },
  ],
  [
    "restart interruption after an unconfirmed send",
    Object.assign(createAgentRunRestartAbortError(), { sentBeforeError: true }),
    { disposition: "ambiguous", reason: "requester_aborted" },
  ],
  [
    "thrown restart interruption",
    createAgentRunRestartAbortError(),
    { disposition: "retryable", reason: "requester_aborted" },
  ],
  [
    "restart-interrupted requester turn",
    { status: "timeout", stopReason: "restart" },
    { disposition: "retryable", reason: "requester_aborted" },
  ],
  [
    "cancelled requester with unknown effects",
    { status: "timeout", stopReason: "rpc" },
    { disposition: "permanent_failure", reason: "requester_aborted" },
  ],
  [
    "effectful tool before cancellation",
    {
      status: "timeout",
      result: { payloads: [], meta: { aborted: true, toolSummary: { calls: 1, tools: ["exec"] } } },
    },
    { disposition: "permanent_failure", reason: "requester_aborted" },
  ],
  [
    "committed progress before cancellation",
    {
      status: "timeout",
      result: {
        payloads: [],
        meta: { aborted: true },
        messagingToolSentTargets: [
          {
            tool: "message",
            provider: "slack",
            accountId: "acct-1",
            to: "channel:C123",
            text: "Progress already sent",
            sourceReplyFinal: false,
          },
        ],
      },
    },
    { disposition: "permanent_failure", reason: "requester_aborted" },
  ],
  [
    "saved-state conflict with intentional suppression",
    {
      status: "ok",
      result: {
        payloads: [],
        meta: { error: { kind: "incomplete_turn", code: "item_conflict" } },
        deliveryStatus: {
          status: "suppressed",
          reason: "cancelled_by_message_sending_hook",
          resultCount: 0,
        },
      },
    },
    { disposition: "intentional_non_delivery", reason: "delivery_suppressed", terminal: true },
  ],
  [
    "partial send failure",
    Object.assign(new Error("send incomplete"), { sentBeforeError: true }),
    { disposition: "ambiguous" },
  ],
  [
    "archived requester",
    'Session "agent:main:requester-settle" is archived. Restore it before starting new work.',
    { disposition: "permanent_failure" },
  ],
  [
    "pending workspace",
    'Session "agent:main:requester-settle" workspace is not ready. Wait for setup to finish or retry in chat.',
    { disposition: "retryable" },
  ],
] as const)("reports the direct outcome for %s without replay", async (_name, input, expected) => {
  const fixture = setup(typeof input === "string" ? "image_generate" : "subagent_settle");
  const resultInput =
    typeof input === "string"
      ? new GatewayClientRequestError({
          code: "INVALID_REQUEST",
          message: input,
          // The Gateway marks transient work-start blocks, such as a pending workspace, retryable.
          retryable: expected.disposition === "retryable",
        })
      : input;
  const onDeliveryError = vi.fn();
  fixture.params.onDeliveryError = onDeliveryError;
  if (resultInput instanceof Error) {
    fixture.dispatchDone.reject(resultInput);
  } else {
    fixture.dispatchDone.resolve(resultInput);
  }
  const result = await fixture.startDelivery();
  const { disposition, ...fields } = expected;
  expect(result).toMatchObject({ delivered: false, path: "direct", ...fields });
  expect(result.disposition).toBe(disposition);
  expect(onDeliveryError.mock.calls).toEqual(resultInput instanceof Error ? [[resultInput]] : []);
  expect(result).toMatchObject(resultInput instanceof Error ? { error: resultInput.message } : {});
  expectNoReplay(fixture);
});
