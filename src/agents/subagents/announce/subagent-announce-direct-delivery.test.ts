import assert from "node:assert/strict";
import { expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../../../test/helpers/promise.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { createLifecycleTypingManager } from "../../../gateway/lifecycle-typing.js";
import { DEDUPE_MAX, DEDUPE_TTL_MS } from "../../../gateway/server-constants.js";
import { registerGatewayLifecycleRuntime } from "../../../gateway/server-lifecycle-runtime-context.js";
import type { dispatchGatewayMethodInProcess } from "../../../gateway/server-plugin-in-process-dispatch.js";
import { createSyntheticPluginRuntimeClient } from "../../../gateway/server-plugin-runtime-client.js";
import type { sendMessage } from "../../../infra/outbound/message.js";
import { createOwnedTestInstance } from "../../../plugins/plugin-instance.test-support.js";
import { PluginInvocationScope } from "../../../plugins/plugin-invocation-scope.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../../plugins/runtime.js";
import {
  getPluginRegistryForContext,
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "../../../plugins/runtime/gateway-request-scope.js";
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
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import type { AdmittedRunOperatorAuthority } from "../../admitted-run-context.js";
import { createTestOperatorAuthority } from "../../admitted-run-context.test-support.js";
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
} as const;

const sessionKey = "agent:main:requester-settle";
const sourceRunId = "announce-requester-settle";

function setup(
  sourceTool = "subagent_settle",
  requesterKey = sessionKey,
  storePath = "/synthetic/requester-completion/sessions.json",
) {
  const controller = new AbortController();
  let ownedDelivery: ReturnType<typeof deliverSubagentAnnouncement> | undefined;
  const dispatchEntered = createDeferredCore();
  const dispatchDone = createDeferredCore<unknown>();
  const initialEntry: SessionEntry = {
    sessionId: "requester-session",
    lifecycleRevision: "requester-revision",
    updatedAt: 1,
  };
  const state = {
    entry: initialEntry,
    childEntry: undefined as SessionEntry | undefined,
    allowed: true,
    active: false,
  };
  const cfg: OpenClawConfig = { session: { store: storePath } };
  const target = captureSessionTarget({
    storeScope: storePath,
    sessionKey: requesterKey,
    agentId: "main",
    incarnation: initialEntry.sessionId,
  });
  let executionStarted: (() => unknown) | undefined;
  let dispatchedAuthority: AdmittedRunOperatorAuthority | undefined;
  const dispatch = vi.fn(async function <T>(
    ...args: Parameters<typeof dispatchGatewayMethodInProcess>
  ) {
    dispatchedAuthority =
      getPluginRuntimeGatewayRequestScope()?.client?.internal?.operatorRunAuthority;
    executionStarted = args[2]?.onExecutionStarted;
    args[2]?.onAccepted?.({ status: "accepted" });
    dispatchEntered.resolve();
    return (await dispatchDone.promise) as T;
  });
  onTestFinished(async () => {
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
      entry: key === requesterKey ? state.entry : (state.childEntry ?? state.entry),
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
    get dispatchedAuthority() {
      return dispatchedAuthority;
    },
    target,
    cfg,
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
    clearSessionControllerMailbox(input.mailbox, () => {}, "reset");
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
    });
    expect(fixture.send).not.toHaveBeenCalled();
  },
);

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

it.each(["admission", "effects", "yield", "current"] as const)(
  "checks completion ownership at the launch binding commit (%s)",
  async (change) => {
    const sessions = await import("../../../config/sessions/session-accessor.sqlite-entry.js");
    await withOpenClawTestState({ prefix: "completion-commit-" }, async (state) => {
      const scope = {
        agentId: "main",
        sessionKey,
        storePath: state.statePath("agents", "main", "sessions", "sessions.json"),
      };
      const fixture = setup("subagent_announce", sessionKey, scope.storePath);
      fixture.cfg.agents = { defaults: { subagents: { maxLaunchesPerTask: 1 } } };
      const origin = {
        agentId: scope.agentId,
        sessionKey,
        sessionId: fixture.state.entry.sessionId,
        taskId: "root",
      };
      fixture.params.launchOrigin = origin;
      await sessions.replaceSessionEntry(scope, {
        ...fixture.state.entry,
        $subagentTaskLaunches: [{ taskId: origin.taskId, updatedAt: 1, requests: ["spent"] }],
      });
      const read = () => sessions.loadExactSessionEntryReadOnly(scope)?.entry;
      const before = structuredClone(read());
      assert(before);
      const patch = sessions.patchSessionEntryCore;
      using write = vi
        .spyOn(sessions, "patchSessionEntryCore")
        .mockImplementationOnce((target, update, options) =>
          patch(
            target,
            (entry, context) => {
              const next = update(entry, context);
              fixture.state.allowed = change !== "effects";
              current = false;
              return next;
            },
            options,
          ),
        );
      let current = true;
      fixture.params.isSourceSessionAdmissionAllowed = () => current || change !== "admission";
      fixture.params.isCompletionOwnedByRequesterYield = () => !current && change === "yield";
      fixture.dispatchDone.resolve(response([{ text: "Completed" }], sentDeliveryStatus));
      const result = await fixture.startDelivery();
      expect(write).toHaveBeenCalledOnce();
      if (change === "current") {
        expect(result).toMatchObject({ delivered: true, path: "direct" });
        expectNoReplay(fixture);
        expect(read()?.$subagentLaunchTurns).toMatchObject([{ runId: sourceRunId, origin }]);
        expect(read()?.$subagentTaskLaunches).toEqual(before.$subagentTaskLaunches);
      } else {
        expect(result).toMatchObject({
          delivered: false,
          path: "none",
          reason: "source_owner_changed",
        });
        expectNoReplay(fixture, 0);
        expect(read()).toEqual(before);
      }
    });
  },
);

it("delivers a completion at full link capacity without funding its untracked wake", async () => {
  const { loadSessionEntry, replaceSessionEntry } =
    await import("../../../config/sessions/session-accessor.js");
  const { bindContinuationTurn, bindLaunchTurn, reserveTaskLaunch } =
    await import("../spawn/subagent-launch-budget.js");
  await withOpenClawTestState({ prefix: "full-wake-" }, async (state) => {
    const scope = {
      agentId: "main",
      sessionKey,
      storePath: state.statePath("agents", "main", "sessions", "sessions.json"),
    };
    const fixture = setup("subagent_settle", sessionKey, scope.storePath);
    fixture.cfg.agents = { defaults: { subagents: { maxLaunchesPerTask: 1 } } };
    const sessionId = fixture.state.entry.sessionId;
    await replaceSessionEntry(scope, fixture.state.entry);
    const attempt = async (turnId: string) =>
      reserveTaskLaunch({
        ...scope,
        turnId,
        entry: loadSessionEntry(scope),
        requestId: "tool",
        limit: 1,
      });
    const launch = await attempt("initial");
    assert("origin" in launch);
    launch.dispatch();
    const initial = loadSessionEntry(scope);
    assert(initial);
    const links = Array.from({ length: DEDUPE_MAX }, (_, index) => ({
      runId: "stored-" + index,
      origin: launch.origin,
      updatedAt: Date.now(),
    }));
    await replaceSessionEntry(scope, { ...initial, $subagentLaunchTurns: links });
    fixture.params.launchOrigin = launch.origin;
    fixture.dispatchDone.resolve(response([{ text: "Completed" }], sentDeliveryStatus));
    expect(await fixture.startDelivery()).toMatchObject({ delivered: true, path: "direct" });
    expect(fixture.dispatch).toHaveBeenCalledOnce();
    expect(fixture.dispatch.mock.calls[0]?.[1]).toMatchObject({ idempotencyKey: sourceRunId });
    expect(await attempt(sourceRunId)).toEqual({
      error: expect.stringContaining("cannot safely track"),
    });
    const retained = { ...scope, sessionId, runId: "stored-0" };
    await expect(bindContinuationTurn(launch.origin, retained)).resolves.toBe(true);
    await expect(
      bindContinuationTurn({ ...launch.origin, taskId: "other" }, retained),
    ).rejects.toThrow("could not verify");
    await expect(
      bindContinuationTurn(launch.origin, { ...retained, sessionId: "replaced" }),
    ).rejects.toThrow("could not verify");
    await expect(
      bindContinuationTurn({ ...launch.origin, storeId: "wrong-owner" }, retained),
    ).rejects.toThrow("could not verify");
    await expect(
      bindLaunchTurn(launch.origin, { ...retained, runId: "new-child" }),
    ).rejects.toThrow("cannot safely track another task");
    expect(loadSessionEntry(scope)?.$subagentLaunchTurns).toEqual(links);
    expect(loadSessionEntry(scope)?.$subagentTaskLaunches).toEqual(initial.$subagentTaskLaunches);
    using clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(Date.now() + DEDUPE_TTL_MS + 1);
    await bindLaunchTurn(launch.origin, { ...retained, runId: "after-window" });
    expect(loadSessionEntry(scope)?.$subagentLaunchTurns).toHaveLength(32);
    expect(await attempt(sourceRunId)).toEqual({
      error: expect.stringContaining("cannot safely track this continuation"),
    });
  });
});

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

it("queues participant completion as a capped new turn instead of steering an active owner", async () => {
  const fixture = setup("subagent_announce");
  const ceiling = {
    kind: "send" as const,
    profileId: "participant",
    sessionKey,
    tools: ["read"],
    source: {
      agentId: "main",
      sessionId: "requester-session",
      lifecycleRevision: "requester-revision",
      creatorProfileId: "creator",
      root: "/synthetic/root",
    },
  };
  const operatorAuthority = createTestOperatorAuthority({
    canonicalIdentity: null,
    profileId: ceiling.profileId,
    scopes: ["operator.write"],
    participationCeiling: { ...ceiling, permission: "guarded" },
  });
  await withPluginRuntimeGatewayRequestScope(
    {
      client: createSyntheticPluginRuntimeClient({
        operatorRunAuthority: operatorAuthority,
        scopes: ["operator.write"],
      }),
      isWebchatConnect: () => false,
    },
    async () => {
      const { queueMessage, input } = steering(fixture, async () => {});
      fixture.dispatchDone.resolve(response([{ text: "Private participant result" }]));
      await deliverSubagentAnnouncement({
        ...fixture.params,
        controllerInput: input,
        sourceSessionKey: "agent:main:subagent:participant-child",
      });
      expect(queueMessage).not.toHaveBeenCalled();
    },
  );
  expect(fixture.dispatch).toHaveBeenCalledTimes(1);
  expect(fixture.dispatchedAuthority).toBe(operatorAuthority);
  expect(fixture.dispatch.mock.calls[0]![1]).toMatchObject({ deliver: false });
});

it("reports no attempted completion phase when cancelled before dispatch", async () => {
  const fixture = setup();
  fixture.controller.abort();
  await expect(fixture.startDelivery()).resolves.toMatchObject({
    delivered: false,
    path: "none",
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
    expect(result).toMatchObject(
      outcome === "accepted"
        ? { delivered: true, path: "steered" }
        : change === "admission"
          ? {
              delivered: false,
              path: "steered",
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
it("reports queue custody for a pending settle response without replay", async () => {
  const fixture = setup();
  fixture.dispatchDone.resolve({ status: "accepted", runId: "pending-requester" });
  expect(await fixture.startDelivery()).toMatchObject({ ...queued, path: "queued" });
  expectNoReplay(fixture);
});
