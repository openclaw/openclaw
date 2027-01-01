import {
  createPluginRuntimeMock,
  createTestRegistry,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/channel-test-helpers";
import { setReplyPayloadMetadata } from "openclaw/plugin-sdk/reply-payload-testing";
import { createReplyDispatcher } from "openclaw/plugin-sdk/reply-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveA2aChannelAccount } from "./accounts.js";
import { a2aChannelPlugin } from "./channel.js";
import { dispatchA2aInbound } from "./inbound.js";
import { A2aTaskStore } from "./task-store.js";
import { createTerminalStoreFixture } from "./task-store.test-support.js";

type InboundParams = Parameters<typeof dispatchA2aInbound>[0];
type InboundTurn = Parameters<InboundParams["channelRuntime"]["inbound"]["dispatch"]>[0];
function dispatched(turn: InboundTurn, deferred?: "steer" | "followup") {
  return {
    admission: { kind: "dispatch" as const },
    dispatched: true,
    ctxPayload: turn.ctxPayload,
    routeSessionKey: turn.route.sessionKey,
    dispatchResult: {
      ...createA2aDispatchResult(),
      ...(deferred ? { deferredToActiveRun: deferred } : {}),
    },
  };
}

function createA2aDispatchResult() {
  return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
}

const stores: A2aTaskStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) {
    await store.stop();
  }
  setActivePluginRegistry(createTestRegistry());
});

const registerChannel = () =>
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: "a2a", plugin: a2aChannelPlugin, source: "test" }]),
  );

function createA2aInboundFixture(peerName = "hermes") {
  const runtime = createPluginRuntimeMock();
  const store = new A2aTaskStore(createTerminalStoreFixture());
  stores.push(store);
  const task = store.create("ctx-inbound", peerName, "incoming-message");
  store.start(task.id);
  const account = resolveA2aChannelAccount({
    cfg: { channels: { a2a: { peers: { hermes: { token: "test-token" } } } } },
  });
  const params = {
    account,
    config: {},
    channelRuntime: runtime.channel,
    store,
    taskId: task.id,
    contextId: task.contextId,
    messageId: "incoming-message",
    peerName,
    text: "hello from an external agent",
  };
  return {
    store,
    task,
    params,
    dispatch: vi.mocked(runtime.channel.inbound.dispatch),
    reply: vi.mocked(runtime.channel.reply.dispatchReplyWithBufferedBlockDispatcher),
    run: (overrides: Partial<InboundParams> = {}) =>
      dispatchA2aInbound({ ...params, ...overrides }),
  };
}

let fixture: ReturnType<typeof createA2aInboundFixture>;
beforeEach(() => {
  fixture = createA2aInboundFixture();
});

describe("A2A channel inbound dispatch", () => {
  it("rejects peer slash commands before dispatch even with a command allowlist", async () => {
    await fixture.run({
      text: "  / custom-command",
      config: { commands: { allowFrom: { "*": ["*"] } } },
    });

    expect(fixture.task.status).toMatchObject({
      state: "TASK_STATE_REJECTED",
      message: { parts: [{ text: expect.stringContaining("only users") }] },
    });
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it("ignores non-final replies and supplemental notices before completing with the answer", async () => {
    registerChannel();
    fixture.reply.mockImplementation(async (turn) => {
      expect(turn.ctx).toMatchObject({
        BodyForAgent: fixture.params.text,
        CommandAuthorized: false,
        CommandInterpretationSuppressed: true,
        ConversationLabel: "hermes: ctx-inbound",
      });
      const dispatcher = createReplyDispatcher(turn.dispatcherOptions);
      dispatcher.sendBlockReply({ text: "preview" });
      dispatcher.sendFinalReply({ text: "fallback notice", isFallbackNotice: true });
      dispatcher.sendFinalReply({ text: "thinking level clamped", isStatusNotice: true });
      dispatcher.sendFinalReply(
        setReplyPayloadMetadata({ text: "Gateway restarting" }, { hostNotice: true }),
      );
      await dispatcher.waitForIdle();
      expect(fixture.task.status.state).toBe("TASK_STATE_WORKING");
      dispatcher.sendFinalReply({ text: "agent answer" });
      dispatcher.markComplete();
      await dispatcher.waitForIdle();
      return { queuedFinal: true, counts: dispatcher.getQueuedCounts() };
    });

    await fixture.run();
    expect(fixture.task).toMatchObject({
      contextId: "ctx-inbound",
      status: { state: "TASK_STATE_COMPLETED" },
      artifacts: [{ parts: [{ text: "agent answer" }] }],
    });
  });

  it.each([
    ["failed", false, "Agent run failed"],
    ["failed", true, "Agent run failed"],
    ["aborted", false, "Agent run aborted"],
    ["aborted", true, "Agent run aborted"],
  ] as const)(
    "records a prompt-free task failure for %s outcome without sending an error message (queued: %s)",
    async (outcome, queued, expectedMessage) => {
      registerChannel();
      fixture.reply.mockImplementation(async (turn) => {
        if (queued) {
          return { ...createA2aDispatchResult(), deferredToActiveRun: "followup" };
        }
        turn.replyOptions?.onAgentRunTerminalOutcome?.(outcome);
        await fixture.store.wait(fixture.task, 0);
        const dispatcher = createReplyDispatcher(turn.dispatcherOptions);
        dispatcher.sendFinalReply({ text: "private prompt in provider error", isError: true });
        dispatcher.markComplete();
        await dispatcher.waitForIdle();
        return createA2aDispatchResult();
      });
      await fixture.run();
      if (queued) {
        expect(fixture.task.status.state).toBe("TASK_STATE_WORKING");
        const turn = fixture.dispatch.mock.calls[0]![0];
        turn.replyOptions?.onAgentRunTerminalOutcome?.(outcome);
        await fixture.store.wait(fixture.task, 0);
      }
      expect(fixture.task.status).toMatchObject({
        state: "TASK_STATE_FAILED",
        message: { parts: [{ text: expectedMessage }] },
      });
      expect(fixture.task.artifacts).toEqual([]);
    },
  );

  it.each([
    ["aborted", "Agent run aborted"],
    ["failed", "Agent run failed"],
  ] as const)(
    "settles host and steered tasks from recorded dispatchResult %s outcome without callback",
    async (outcome, expectedMessage) => {
      const complete = vi.spyOn(fixture.store, "complete");
      const run = Promise.withResolvers<void>();
      const steered = fixture.store.create(fixture.task.contextId, "hermes", "steered");
      fixture.store.start(steered.id);
      fixture.dispatch
        .mockImplementationOnce(async (turn) => {
          await run.promise;
          const result = dispatched(turn);
          Object.assign(result.dispatchResult, {
            [Symbol.for("openclaw.agentRunTerminalOutcome")]: outcome,
          });
          return result;
        })
        .mockImplementationOnce(async (turn) => dispatched(turn, "steer"));
      const host = fixture.run();
      await vi.waitFor(() => expect(fixture.dispatch).toHaveBeenCalledTimes(1));
      await fixture.run({ taskId: steered.id, messageId: "steered" });
      run.resolve();
      await host;
      expect(complete).not.toHaveBeenCalled();
      for (const task of [fixture.task, steered]) {
        expect(task.status).toMatchObject({
          state: "TASK_STATE_FAILED",
          message: { parts: [{ text: expectedMessage }] },
        });
        expect(task.artifacts).toEqual([]);
      }
    },
  );

  it.each([
    ["before completion", undefined, "TASK_STATE_FAILED", "Agent run aborted"],
    ["after completion", "completed", "TASK_STATE_COMPLETED", "Agent completed without reply text"],
  ] as const)(
    "handles params.signal abort %s without overriding completed runs",
    async (_label, outcome, expectedState, expectedMessage) => {
      const controller = new AbortController();
      fixture.dispatch.mockImplementationOnce(async (turn) => {
        if (outcome) {
          turn.replyOptions?.onAgentRunTerminalOutcome?.(outcome);
        }
        controller.abort();
        return dispatched(turn);
      });
      await fixture.run({ signal: controller.signal });
      expect(fixture.task.status).toMatchObject({
        state: expectedState,
        message: { parts: [{ text: expectedMessage }] },
      });
      expect(fixture.task.artifacts).toEqual([]);
    },
  );

  it("enforces outcome precedence, ignores late finals, and awaits abort persistence", async () => {
    const complete = vi.spyOn(fixture.store, "complete");
    const persist = Promise.withResolvers<void>();
    const originalFail = fixture.store.fail.bind(fixture.store);
    const fail = vi.spyOn(fixture.store, "fail").mockImplementation(async (taskId, error) => {
      await persist.promise;
      return await originalFail(taskId, error);
    });
    const run = Promise.withResolvers<void>();
    const steered = fixture.store.create(fixture.task.contextId, "hermes", "steered");
    fixture.store.start(steered.id);
    fixture.dispatch
      .mockImplementationOnce(async (turn) => {
        await run.promise;
        turn.replyOptions?.onAgentRunTerminalOutcome?.("completed");
        turn.replyOptions?.onAgentRunTerminalOutcome?.("aborted");
        await turn.delivery.deliver({ text: "late final after abort" }, { kind: "final" });
        return dispatched(turn);
      })
      .mockImplementationOnce(async (turn) => dispatched(turn, "steer"));
    const host = fixture.run();
    const settled = vi.fn();
    void host.then(settled);
    await vi.waitFor(() => expect(fixture.dispatch).toHaveBeenCalledTimes(1));
    await fixture.run({ taskId: steered.id, messageId: "steered" });
    run.resolve();
    await vi.waitFor(() => expect(fail).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    persist.resolve();
    await host;
    expect(complete).not.toHaveBeenCalled();
    for (const task of [fixture.task, steered]) {
      expect(task.status).toMatchObject({
        state: "TASK_STATE_FAILED",
        message: { parts: [{ text: "Agent run aborted" }] },
      });
      expect(task.artifacts).toEqual([]);
    }
  });

  it("lets only the retained batch write the task after a direct dispatch failure", async () => {
    const fail = vi.spyOn(fixture.store, "fail");
    const complete = vi.spyOn(fixture.store, "complete");
    const error = new Error("Direct finalization failed");
    fixture.dispatch.mockImplementation(async (turn) => {
      turn.replyOptions?.onQueuedFollowupReplyBatch?.onYielded?.("original");
      turn.replyOptions?.onAgentRunTerminalOutcome?.("failed");
      turn.delivery.onError?.(error, { kind: "final" });
      await turn.delivery.deliver({ text: "Predecessor status" }, { kind: "final" });
      throw error;
    });
    await fixture.run();
    expect(fail).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(fixture.task.status.state).toBe("TASK_STATE_WORKING");
    const [turn] = fixture.dispatch.mock.calls[0]!;
    await turn.replyOptions?.onQueuedFollowupReplyBatch?.({
      kind: "queued-followup",
      runId: "successor",
      originatingChannel: "a2a",
      payloads: [{ text: "Resumed answer" }],
      completion: { kind: "completed" },
    });
    expect(complete).toHaveBeenCalledExactlyOnceWith(fixture.task.id, "Resumed answer");
    expect(fixture.task.status.state).toBe("TASK_STATE_COMPLETED");
  });

  it.each(["hermes", "crew"])(
    "correlates interleaved same-context replies from %s",
    async (peerName) => {
      fixture.params.account.config.peers!.crew = { token: "second-token" };
      const second = fixture.store.create(fixture.task.contextId, peerName, "second");
      fixture.store.start(second.id);
      fixture.dispatch.mockImplementation(async (turn) => dispatched(turn, "followup"));
      const config = { session: { dmScope: "per-channel-peer" as const } };
      await Promise.all([
        fixture.run({ config }),
        fixture.run({ config, taskId: second.id, messageId: "second", peerName }),
      ]);
      const turnFor = (messageId: string) =>
        fixture.dispatch.mock.calls.find(([turn]) => turn.ctxPayload.MessageSid === messageId)?.[0];
      const firstTurn = turnFor(fixture.params.messageId);
      const secondTurn = turnFor("second");
      expect(fixture.dispatch).toHaveBeenCalledTimes(2);
      expect(firstTurn!.route.sessionKey === secondTurn!.route.sessionKey).toBe(
        peerName === "hermes",
      );
      expect([firstTurn!.ctxPayload.From, secondTurn!.ctxPayload.From]).toEqual([
        "a2a:hermes",
        `a2a:${peerName}`,
      ]);
      await secondTurn!.delivery.deliver({ text: "second reply" }, { kind: "final" });
      await firstTurn!.delivery.deliver({ text: "first reply" }, { kind: "final" });
      expect(fixture.task.artifacts[0]?.parts).toEqual([{ text: "first reply" }]);
      expect(fixture.store.get(second.id, peerName)?.artifacts[0]?.parts).toEqual([
        { text: "second reply" },
      ]);
    },
  );

  it.each([
    [
      "answer",
      { kind: "completed" as const },
      [
        { text: "queued answer" },
        { text: "host notice", isStatusNotice: true },
        setReplyPayloadMetadata({ text: "metadata-only notice" }, { hostNotice: true }),
        { text: "reasoning", isReasoning: true },
        { text: "private provider error", isError: true },
        { text: "second paragraph" },
      ],
      "TASK_STATE_COMPLETED",
      "queued answer\n\nsecond paragraph",
    ],
    ["silence", { kind: "completed" as const }, [], "TASK_STATE_COMPLETED", undefined],
    [
      "failure",
      { kind: "failed" as const, error: "private provider details" },
      [],
      "TASK_STATE_FAILED",
      undefined,
    ],
    ["abort", { kind: "aborted" as const }, [], "TASK_STATE_FAILED", undefined],
  ])(
    "settles a queued %s only on its task and never reopens it",
    async (_label, completion, payloads, state, text) => {
      fixture.dispatch.mockImplementation(async (turn) => dispatched(turn, "followup"));
      await fixture.run();
      const other = fixture.store.create(fixture.task.contextId, "hermes", "next-task");
      fixture.store.start(other.id);
      const turn = fixture.dispatch.mock.calls[0]![0];
      const deliver = turn.replyOptions?.onQueuedFollowupReplyBatch;
      expect(deliver).toBeDefined();
      const batch = {
        kind: "queued-followup" as const,
        runId: "queued-run",
        originatingChannel: "a2a",
        payloads,
      };
      await deliver?.({ ...batch, completion: { kind: "progress" } });
      expect(fixture.task.status.state).toBe("TASK_STATE_WORKING");
      await deliver?.({ ...batch, completion });
      expect(fixture.task.status.state).toBe(state);
      expect(fixture.task.artifacts).toEqual(
        text ? [{ artifactId: expect.any(String), parts: [{ text }] }] : [],
      );
      await deliver?.({
        ...batch,
        payloads: [{ text: "late answer" }],
        completion: { kind: "completed" },
      });
      expect(fixture.task.status.state).toBe(state);
      expect(fixture.task.artifacts).toEqual(
        text ? [{ artifactId: expect.any(String), parts: [{ text }] }] : [],
      );
      expect(other.status.state).toBe("TASK_STATE_WORKING");
    },
  );

  it.each([
    ["completes", "completed", "TASK_STATE_COMPLETED", undefined],
    ["fails", "failed", "TASK_STATE_FAILED", "Agent run failed"],
    ["is cancelled", undefined, "TASK_STATE_FAILED", "Agent run aborted"],
  ] as const)(
    "settles a message steered into the active run when that run %s",
    async (_l, outcome, state, status) => {
      const run = Promise.withResolvers<void>();
      const steered = fixture.store.create(fixture.task.contextId, "hermes", "steered");
      fixture.store.start(steered.id);
      fixture.dispatch
        .mockImplementationOnce(async (turn) => {
          await run.promise;
          if (outcome) {
            turn.replyOptions?.onAgentRunTerminalOutcome?.(outcome);
          }
          return dispatched(turn);
        })
        .mockImplementationOnce(async (turn) => dispatched(turn, "steer"));
      const host = fixture.run();
      await vi.waitFor(() => expect(fixture.dispatch).toHaveBeenCalledTimes(1));
      const hostTurn = fixture.dispatch.mock.calls[0]![0];
      await hostTurn.delivery.deliver({ text: "ONE" }, { kind: "final" });
      await fixture.run({ taskId: steered.id, messageId: "steered" });
      expect(steered.status.state).toBe("TASK_STATE_WORKING");
      await hostTurn.delivery.deliver({ text: "TWO" }, { kind: "final" });
      run.resolve();
      await host;
      expect(steered.status.state).toBe(state);
      if (outcome === "completed") {
        expect(steered.artifacts).toEqual([
          { artifactId: expect.any(String), parts: [{ text: "TWO" }] },
        ]);
      } else {
        expect(steered.artifacts).toEqual([]);
        expect(steered.status).toMatchObject({ message: { parts: [{ text: status }] } });
      }
    },
  );

  it("settles a message steered into a queued followup's run with that run's batch", async () => {
    const steered = fixture.store.create(fixture.task.contextId, "hermes", "steered");
    fixture.store.start(steered.id);
    fixture.dispatch
      .mockImplementationOnce(async (turn) => dispatched(turn, "followup"))
      .mockImplementationOnce(async (turn) => dispatched(turn, "steer"));
    await fixture.run();
    const queuedTurn = fixture.dispatch.mock.calls[0]![0];
    queuedTurn.replyOptions?.onPreparedAgentRunStart?.({
      runId: "queued-run",
      transcriptStart: null,
    });
    await fixture.run({ taskId: steered.id, messageId: "steered" });
    expect(steered.status.state).toBe("TASK_STATE_WORKING");
    await queuedTurn.replyOptions?.onQueuedFollowupReplyBatch?.({
      kind: "queued-followup",
      runId: "queued-run",
      originatingChannel: "a2a",
      payloads: [{ text: "ONE" }, { text: "TWO" }],
      completion: { kind: "completed" },
    });
    expect(fixture.task.status.state).toBe("TASK_STATE_COMPLETED");
    expect(steered.status.state).toBe("TASK_STATE_COMPLETED");
    expect(steered.artifacts).toEqual([
      { artifactId: expect.any(String), parts: [{ text: "ONE\n\nTWO" }] },
    ]);
  });

  it("propagates dispatch failure to the HTTP owner", async () => {
    const failure = new Error("provider unavailable");
    fixture.dispatch.mockRejectedValue(failure);
    await expect(fixture.run()).rejects.toBe(failure);
  });

  it("routes a stable peer binding before account fallback while preserving exact context overrides", async () => {
    const exactTask = fixture.store.create("ctx-exact", "hermes", "exact-message");
    fixture.store.start(exactTask.id);
    fixture.dispatch.mockImplementation(async (turn) => dispatched(turn));
    const bindings = [
      ["a2a_context", "hermes:ctx-exact"],
      ["a2a_restricted", "hermes"],
      ["main", undefined],
    ] as const;
    const config = {
      agents: { entries: { main: {}, a2a_restricted: {}, a2a_context: {} } },
      bindings: bindings.map(([agentId, peerId]) => ({
        type: "route" as const,
        agentId,
        match: {
          channel: "a2a",
          accountId: "default",
          ...(peerId ? { peer: { kind: "direct" as const, id: peerId } } : {}),
        },
      })),
    };

    await fixture.run({ config });
    await fixture.run({
      config,
      taskId: exactTask.id,
      contextId: exactTask.contextId,
      messageId: "exact-message",
    });

    const dispatches = fixture.dispatch.mock.calls;
    expect(dispatches.map(([{ route }]) => [route.agentId, route.sessionKey])).toEqual([
      ["a2a_restricted", "agent:a2a_restricted:a2a:default:direct:hermes:ctx-inbound"],
      ["a2a_context", "agent:a2a_context:a2a:default:direct:hermes:ctx-exact"],
    ]);
    expect(fixture.task.status.state).toBe("TASK_STATE_COMPLETED");
    expect(fixture.task.artifacts).toEqual([]);
  });

  it("rejects a sender missing from the configured peer allowlist before dispatch", async () => {
    fixture = createA2aInboundFixture("unknown-peer");

    await fixture.run();

    expect(fixture.task.status.state).toBe("TASK_STATE_REJECTED");
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    ["declines", { kind: "drop" as const, reason: "policy-blocked" }, "TASK_STATE_REJECTED"],
    ["accepts without running", { kind: "dispatch" as const }, "TASK_STATE_FAILED"],
  ])("settles tasks the runtime %s", async (_label, admission, state) => {
    fixture.dispatch.mockResolvedValue({ admission, dispatched: false });
    await fixture.run();
    expect(fixture.task.status.state).toBe(state);
  });
});
