import { createAssistantMessageEventStream } from "@openclaw/ai/event-stream";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import {
  captureAgent,
  finishMessageStream,
  makeAssistantMessage,
  makeCall,
  makeTool,
  user,
} from "../../../packages/agent-core/src/agent-loop.test-support.js";
import type { ChatPendingInputsPage } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import {
  createPendingSteerToolControl,
  steerActiveSessionWithOptionalDeliveryWait,
} from "../../agents/embedded-agent-runner/run/attempt-queue-message.js";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import { setSteeringMessageIdentity } from "../../agents/sessions/steering-message-identity.js";
import { createQueueTestRun } from "../../auto-reply/reply/queue.test-helpers.js";
import { scheduleFollowupDrain } from "../../auto-reply/reply/queue/drain.js";
import { enqueueFollowupRun } from "../../auto-reply/reply/queue/enqueue.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  stageSessionPendingInput,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import {
  createReplyOperation,
  captureReplyMessageInjectionTarget,
} from "../../sessions/session-controller.js";
import {
  beginSessionControllerSourceInjection,
  bindSessionControllerSource,
  reserveSessionControllerSource,
  retireSessionControllerInput,
} from "../../sessions/session-controller.mailbox.js";
import { registerRpcSource } from "../../sessions/session-controller.rpc-sources.js";
import {
  beginSessionControllerQueuedSteer,
  beginSessionControllerSteer,
  sendSessionControllerSteerNow,
} from "../../sessions/session-controller.steer.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { onSessionLifecycleEvent } from "../../sessions/session-lifecycle-events.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { roleClient, rolePolicyConfig } from "../session-sharing.test-utils.js";
import { createHistoryReadContext } from "./chat-history.test-helpers.js";
import { chatRpc } from "./chat-rpc-fixture.test-support.js";
import { disposeSessionReadContexts } from "./sessions-read-cache.test-support.js";

async function fixture(
  interruptible: boolean,
  signal: AbortSignal,
  fallback: boolean,
  modelRequest = false,
  afterTool = false,
) {
  const cfg = rolePolicyConfig();
  setRuntimeConfigSnapshot(cfg);
  const client = roleClient("write", "steer-owner");
  const scope = {
    agentId: "main",
    sessionKey: "agent:main:steer-now",
    sessionId: "steer-now-session",
    storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
  };
  await upsertSessionEntryCore(scope, {
    sessionId: scope.sessionId,
    updatedAt: 1,
    createdActor: {
      type: "human",
      source: "profile",
      id: expectDefined(client.authenticatedUserProfile, "profile").profileId,
    },
  });
  const context = await createHistoryReadContext({ getRuntimeConfig: () => cfg });
  const entered = createDeferred<AbortSignal>();
  const released = createDeferred();
  const cleanup = createDeferred();
  const { agent, requests } = captureAgent(
    modelRequest
      ? []
      : [
          {
            ...makeTool("held_tool"),
            interruptible: interruptible ? true : undefined,
            execute: async (_id, _args, toolSignal) => {
              const current = expectDefined(toolSignal, "tool cancellation");
              current.addEventListener("abort", () => released.resolve(), { once: true });
              entered.resolve(current);
              await withinTest(released.promise, signal);
              await withinTest(cleanup.promise, signal);
              return { content: [{ type: "text", text: "settled" }], details: {} };
            },
          },
        ],
    modelRequest
      ? {
          streamFn: () => {
            const stream = createAssistantMessageEventStream();
            entered.resolve(new AbortController().signal);
            void released.promise.then(() =>
              finishMessageStream(stream, makeAssistantMessage([{ type: "text", text: "done" }])),
            );
            return stream;
          },
        }
      : {},
    [[makeCall("held_tool")], [{ type: "text", text: "done" }]],
  );
  const run = agent.prompt("Start synthetic work.");
  const toolSignal = await withinTest(entered.promise, signal);
  const target = captureSessionTarget({
    ...scope,
    storeScope: scope.storePath,
    incarnation: scope.sessionId,
  });
  const operation = createReplyOperation({ ...scope, target, resetTriggered: false });
  operation.setPhase("running");
  const cancel = vi.fn();
  const interruption = vi.spyOn(agent, "interruptTools");
  const steeringClosed = new AbortController();
  const activeSession = {
    agent,
    steer: async (
      text: string,
      _images: unknown,
      _recorder: unknown,
      _media: unknown,
      _order: unknown,
      identity?: string,
      _canInject?: unknown,
      _context?: unknown,
      _prepare?: unknown,
      _onAccepted?: unknown,
      timing?: "after-tool",
    ) => {
      const queued = user(text);
      setSteeringMessageIdentity(queued, identity);
      agent.admitSteeringMessage(queued, timing)();
    },
    subscribe: (
      listener: Parameters<
        Parameters<typeof steerActiveSessionWithOptionalDeliveryWait>[0]["subscribe"]
      >[0],
    ) =>
      agent.subscribe((event) => {
        if (event.type !== "agent_end") {
          listener(event);
        }
      }),
  };
  operation.attachBackend({
    kind: "embedded",
    runId: "active-steer-run",
    cancel,
    messageInjectionV2: {
      version: 2,
      isAvailable: () => true,
      queueMessage: async (text, options, assertCurrent) => {
        assertCurrent();
        return steerActiveSessionWithOptionalDeliveryWait(
          activeSession,
          text,
          options,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { closedSignal: steeringClosed.signal, withdrawnMail: [] },
        );
      },
      steerNow: createPendingSteerToolControl(activeSession, () => !operation.result),
    },
  });
  const runId = "pending-steer";
  const receipt = expectDefined(
    await stageSessionPendingInput(scope, {
      runId,
      message: {
        role: "user",
        content: "Use the correction.",
        timestamp: 1,
        idempotencyKey: `${runId}:user`,
      },
      requestFingerprint: "c".repeat(64),
      assertCurrent() {},
    }),
    "pending receipt",
  );
  const input = reserveSessionControllerSource(scope.sessionKey, {
    target,
    protocolRunId: runId,
    policy: { mode: "steer" },
  });
  registerRpcSource(runId, { input, adapter: { kind: "chat-send" } });
  if (fallback) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  }
  const steerTarget = expectDefined(captureReplyMessageInjectionTarget(operation), "active target");
  const prepareRetry = vi.fn(async () => {});
  const start = async (
    assertCurrent?: () => void,
  ): ReturnType<typeof beginSessionControllerSteer> => {
    if (assertCurrent) {
      await prepareRetry();
    }
    return beginSessionControllerSteer({
      input,
      target: steerTarget,
      retry: start,
      retryWithdrawnSteer: assertCurrent !== undefined,
      text: "Use the correction.",
      options: {
        waitForTranscriptCommit: true,
        steeringTiming: afterTool ? "after-tool" : undefined,
        deliveryTimeoutMs: fallback ? 120_000 : undefined,
        assertCurrent,
      },
    });
  };
  const attempt = expectDefined(await start(), "steering attempt");
  expect(await attempt.acceptance).toBe(true);
  if (afterTool) {
    input.steer = { timing: "after-tool", retry: async () => undefined };
  }
  const dispatch = vi.fn(async (followup: ReturnType<typeof createQueueTestRun>) => {
    await agent.prompt(user(followup.prompt));
  });
  const adopted = vi.fn();
  const abandoned = vi.fn();
  if (fallback) {
    try {
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await attempt.outcome).toMatchObject({
        status: "rejected",
        reason: "injection_unavailable",
      });
    } finally {
      vi.useRealTimers();
    }
    const followup = createQueueTestRun({
      prompt: "Use the correction.",
      turnAdoptionLifecycle: { onAdopted: adopted, onAbandoned: abandoned },
    });
    followup.run = { ...followup.run, ...scope };
    bindSessionControllerSource(input, followup);
    expect(
      enqueueFollowupRun(
        scope.sessionKey,
        followup,
        { mode: "followup", debounceMs: 0 },
        "none",
        dispatch,
        false,
      ),
    ).toBe(true);
  }
  return {
    agent,
    requests,
    toolSignal,
    steeringClosed,
    interruption,
    cancel,
    operation,
    attempt,
    client,
    released,
    cleanup,
    dispatch,
    adopted,
    abandoned,
    input,
    prepareRetry,
    async finishRun() {
      await withinTest(run, signal);
      if (fallback) {
        operation.complete();
        scheduleFollowupDrain(scope.sessionKey, dispatch, input.mailbox.owner);
        await withinTest(input.settlement.promise, signal);
      }
    },
    page: async () => {
      const [ok, result] = await chatRpc(context, client, "chat.history", {
        sessionKey: scope.sessionKey,
        agentId: scope.agentId,
      });
      expect(ok).toBe(true);
      return (result as { pendingInputs: ChatPendingInputsPage }).pendingInputs;
    },
    send: (caller = client, params: Record<string, unknown> = {}) =>
      chatRpc(context, caller, "chat.steerNow", {
        agentId: scope.agentId,
        sessionKey: scope.sessionKey,
        sessionId: scope.sessionId,
        runId,
        ...params,
      }),
    async [Symbol.asyncDispose]() {
      released.resolve();
      cleanup.resolve();
      await run;
      await attempt.outcome;
      operation.complete();
      retireSessionControllerInput(input);
      receipt.finish("cancelled", "failed");
      await receipt.settled?.();
      await disposeSessionReadContexts();
    },
  };
}

async function steerFromQueue(
  f: Awaited<ReturnType<typeof fixture>>,
  timing: "after-tool" | undefined,
) {
  f.input.steer = {
    timing,
    retry: (target, assertCurrent) =>
      beginSessionControllerQueuedSteer({
        input: f.input,
        target,
        text: "Use the correction.",
        options: { waitForTranscriptCommit: true, steeringTiming: timing, assertCurrent },
      }),
  };
  expect(await f.send(f.client, { retryQueued: true })).toEqual([true, { status: "accepted" }]);
}

it.for([
  { interruptible: true, saved: false },
  { interruptible: false, saved: false },
  { interruptible: true, saved: true },
  { interruptible: false, saved: true },
])(
  "offers explicit Send now with an after-tool input ($interruptible, saved Steer=$saved)",
  async ({ interruptible, saved }, { signal }) => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      await using f = await fixture(interruptible, signal, saved, false, true);
      if (saved) {
        f.input.steerNow = undefined;
        await steerFromQueue(f, "after-tool");
      }
      expect(f.toolSignal.aborted).toBe(false);
      expect(f.requests).toHaveLength(1);
      expect((await f.page()).items[0]?.steerNow).toEqual({
        status: interruptible ? "available" : "blocked",
        tools: ["held_tool"],
      });
      const sends = await Promise.all([f.send(), f.send()]);
      for (const result of sends) {
        expect(result).toEqual([
          true,
          { status: interruptible ? "interrupted" : "blocked", tools: ["held_tool"] },
        ]);
      }
      expect(f.toolSignal.aborted).toBe(interruptible);
      if (!interruptible) {
        f.released.resolve();
      }
      f.cleanup.resolve();
      await f.finishRun();
      await f.attempt.outcome;
      expect(
        f.agent.state.messages.filter(
          (message) => message.role === "user" && message.content === "Use the correction.",
        ),
      ).toHaveLength(1);
      expect(f.cancel).not.toHaveBeenCalled();
    });
  },
);

it("waits for an interruptible tool to finish with saved Steer", async ({ signal }) => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    await using f = await fixture(true, signal, true, false, true);
    await steerFromQueue(f, "after-tool");
    expect((await f.page()).items[0]?.steerNow?.status).toBe("available");
    expect(f.toolSignal.aborted).toBe(false);
    expect(f.requests).toHaveLength(1);
    f.released.resolve();
    f.cleanup.resolve();
    await f.finishRun();
    await f.attempt.outcome;
    expect(f.interruption).not.toHaveBeenCalled();
    expect(f.requests.at(-1)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "toolResult",
          content: [{ type: "text", text: "settled" }],
        }),
        expect.objectContaining({ role: "user", content: "Use the correction." }),
      ]),
    );
    expect(f.requests).toHaveLength(2);
    expect(
      f.agent.state.messages.filter(
        (message) => message.role === "user" && message.content === "Use the correction.",
      ),
    ).toHaveLength(1);
  });
});

it.for([false, true])(
  "interrupts tools once and delivers one input after fallback=%s",
  async (fallback, { signal }) => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      await using f = await fixture(true, signal, fallback);
      expect((await f.page()).items[0]?.steerNow).toEqual({
        status: "available",
        tools: ["held_tool"],
      });
      const sends = await Promise.all([f.send(), f.send()]);
      for (const result of sends) {
        expect(result).toEqual([true, { status: "interrupted", tools: ["held_tool"] }]);
      }
      expect(f.toolSignal.aborted).toBe(true);
      expect(f.agent.state.messages.some((message) => message.role === "toolResult")).toBe(false);
      expect(await f.send()).toEqual([true, { status: "interrupted", tools: ["held_tool"] }]);
      expect(f.interruption).toHaveBeenCalledOnce();
      expect(f.prepareRetry).toHaveBeenCalledTimes(fallback ? 1 : 0);
      f.cleanup.resolve();
      await f.finishRun();
      await f.attempt.outcome;
      expect(f.requests.at(-1)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: "toolResult",
            isError: true,
            content: [
              { type: "text", text: "settled" },
              { type: "text", text: "Interrupted by a new message." },
            ],
            details: { status: "interrupted", reason: "user_steer", partialResult: {} },
          }),
          expect.objectContaining({ role: "user", content: "Use the correction." }),
        ]),
      );
      expect(f.agent.state.messages.at(-1)).toMatchObject({
        role: "assistant",
        content: [{ type: "text", text: "done" }],
      });
      expect(f.operation.abortSignal.aborted).toBe(false);
      expect(f.cancel).not.toHaveBeenCalled();
      expect(
        f.agent.state.messages.filter(
          (message) => message.role === "user" && message.content === "Use the correction.",
        ),
      ).toHaveLength(1);
      expect(f.requests).toHaveLength(2);
      expect(f.dispatch).not.toHaveBeenCalled();
      expect(f.adopted).toHaveBeenCalledTimes(fallback ? 1 : 0);
      expect(f.abandoned).not.toHaveBeenCalled();
      expect(await f.send()).toEqual([true, { status: "settled", tools: [] }]);
      expect((await f.page()).items[0]?.steerNow).toBeUndefined();
    });
  },
);

it("shows a steer accepted during a model request until the next model turn takes it", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    await using f = await fixture(false, signal, false, true);
    expect((await f.page()).items[0]?.steerNow).toEqual({ status: "blocked", tools: [] });
    f.released.resolve();
    await f.finishRun();
    expect(await f.attempt.outcome).toMatchObject({ status: "accepted" });
    expect(f.requests.at(-1)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "user", content: "Use the correction." }),
      ]),
    );
    expect((await f.page()).items[0]?.steerNow).toBeUndefined();
  });
});

it("rechecks the requesting writer after preparing a fallback retry", async ({ signal }) => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    await using f = await fixture(true, signal, true);
    const preparingGate = createEnteredGate();
    f.prepareRetry.mockImplementation(preparingGate.wait);
    let current = true;
    const sending = sendSessionControllerSteerNow(f.input, () => {
      if (!current) {
        throw new Error("Writer authority changed");
      }
    });
    const rejected = expect(sending).rejects.toThrow("Writer authority changed");
    await withinTest(preparingGate.entered, signal);
    current = false;
    preparingGate.release();
    await rejected;
    expect(f.interruption).not.toHaveBeenCalled();
    expect((await f.page()).items[0]).toMatchObject({ state: "queued", queued: true });
  });
});

it("keeps fallback tool and writer checks and cannot interrupt a replacement backend", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    await using f = await fixture(false, signal, true);
    expect((await f.page()).items[0]?.steerNow).toEqual({
      status: "blocked",
      tools: ["held_tool"],
    });
    for (const role of ["view", "none"] as const) {
      expect((await f.send(roleClient(role, `steer-${role}`)))[0]).toBe(false);
    }
    const readOnly = { ...f.client, connect: { ...f.client.connect, scopes: ["operator.read"] } };
    expect(await f.send(readOnly)).toMatchObject([false, undefined, { code: "FORBIDDEN" }]);
    expect(await f.send(f.client, { sessionId: "replaced" })).toEqual([
      true,
      { status: "blocked", tools: ["held_tool"] },
    ]);
    expect((await f.send(f.client, { sessionKey: "agent:main:foreign" }))[0]).toBe(false);
    expect(f.interruption).not.toHaveBeenCalled();
    expect(await f.send()).toEqual([true, { status: "blocked", tools: ["held_tool"] }]);
    const ownSessionWriter = {
      ...f.client,
      connect: {
        ...f.client.connect,
        scopes: ["operator.sessions.read", "operator.sessions.write"],
      },
    };
    expect(await f.send(ownSessionWriter)).toEqual([
      true,
      { status: "blocked", tools: ["held_tool"] },
    ]);
    const otherWriter = roleClient("write", "steer-other-writer");
    otherWriter.connect.scopes = ["operator.sessions.read", "operator.sessions.write"];
    expect(await f.send(otherWriter)).toMatchObject([false, undefined, { code: "FORBIDDEN" }]);
    expect(f.toolSignal.aborted).toBe(false);
    expect(f.cancel).not.toHaveBeenCalled();
    f.operation.attachBackend({
      kind: "embedded",
      runId: "replacement",
      cancel() {},
      messageInjectionV2: {
        version: 2,
        isAvailable: () => true,
        queueMessage: async () => {},
        steerNow: {
          read: () => ({ status: "available", tools: ["replacement"] }),
          send: () => {
            throw new Error("Must not interrupt a replacement backend");
          },
        },
      },
    });
    expect(await f.send()).toEqual([true, { status: "settled", tools: [] }]);
  });
});

it.for([false, true])("tracks a withdrawn steer (promoted=%s)", async (promoted, { signal }) => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    await using f = await fixture(false, signal, true, true);
    await steerFromQueue(f, promoted ? "after-tool" : undefined);
    const pending = expectDefined(f.input.injection, "native input still pending").settled;
    f.steeringClosed.abort();
    expect(await withinTest(pending, signal)).toBe(false);
    const page = await f.page();
    expect(page.items[0]?.queued).toBe(promoted ? undefined : true);
    expect(page.items[0]).toMatchObject({
      state: "queued",
      steerOutcome: { status: "queued", reason: "target_ended" },
    });
    const sendNow = beginSessionControllerSourceInjection(f.input, { retryWithdrawnSteer: true });
    expect(await f.send(f.client, { retryQueued: true })).toEqual([
      true,
      { status: "queued", reason: "busy" },
    ]);
    sendNow.finish(false);
    expect(f.requests).toHaveLength(1);
    expect(f.dispatch).not.toHaveBeenCalled();
  });
});

it("announces a queued message as steering before the running tool lets it in", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    await using f = await fixture(false, signal, true, true);
    const toolBoundary = createEnteredGate();
    const retry = vi.fn(async () => {
      await toolBoundary.wait();
      return { status: "rejected" as const, reason: "target_ended" as const };
    });
    f.input.steer = { timing: "after-tool", retry };
    expect((await f.page()).items[0]?.queued).toBe(true);
    const announced = vi.fn();
    const stop = onSessionLifecycleEvent((event) => announced(event.reason));
    const sends = [
      f.send(f.client, { retryQueued: true }),
      f.send(f.client, { retryQueued: true }),
    ];
    try {
      await withinTest(toolBoundary.entered, signal);
      expect(announced.mock.calls).toEqual([["agent.input.steering"]]);
      const item = (await f.page()).items[0];
      expect(item).toMatchObject({ state: "queued", steerNow: { status: "blocked", tools: [] } });
      expect(item?.queued).toBeUndefined();
    } finally {
      stop();
      toolBoundary.release();
    }
    const refused = [true, { status: "queued", reason: "target_ended" }];
    expect(await Promise.all(sends)).toEqual([refused, refused]);
    expect(retry).toHaveBeenCalledOnce();
  });
});
