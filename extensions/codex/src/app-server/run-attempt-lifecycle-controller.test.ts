import { setImmediate as yieldImmediate } from "node:timers/promises";
import { createPluginReloadTurnFixture } from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { describe, expect, it, vi } from "vitest";
import {
  buildEmptyToolTelemetry,
  createProjector,
  registerCodexEventProjectorTestLifecycle,
} from "./event-projector.test-harness.js";
import { CODEX_OPENCLAW_DIRECT_DYNAMIC_TOOL_NAMESPACE } from "./protocol.js";
import { createCodexAttemptLifecycleController } from "./run-attempt-lifecycle-controller.js";
import {
  createTerminalReleaseHarness,
  dynamicToolResult,
  rawCall,
  scope,
  terminalYieldResult,
} from "./run-attempt-lifecycle-controller.test-harness.js";
import { buildCodexLifecycleTerminalMeta } from "./run-attempt-lifecycle-terminal.js";
import { createCodexAttemptTurnState } from "./run-attempt-turn-state.js";
import { createClientHarness } from "./test-support.js";
import { getCodexAppServerTurnRouter } from "./turn-router.js";

function expectUnreleased(h: ReturnType<typeof createTerminalReleaseHarness>) {
  expect(h.state.completed).toBe(false);
  expect(h.cancel).not.toHaveBeenCalled();
  expect(h.sourceReplies).toEqual([]);
}

const finalReply = (text: string) => ({
  text,
  toolAuthored: true as const,
  sourceReplyFinal: true,
});
describe("passive reload at native response boundaries", () => {
  it.each(
    [
      "delivered",
      "yield",
      "collector",
      "authored-read",
      "authored-async",
      "authored-terminal",
    ].flatMap((kind) => [false, true].map((reverse) => ({ kind, reverse }))),
  )("keeps terminal precedence for $kind, reversed=$reverse", async ({ kind, reverse }) => {
    await using reload = createPluginReloadTurnFixture();
    await using harness = createTerminalReleaseHarness({
      ...reload.callbacks,
      yieldDetected: kind === "yield",
    });
    const authored = kind.startsWith("authored");
    const terminal =
      kind === "yield"
        ? terminalYieldResult(true)
        : dynamicToolResult(kind === "collector" ? "structured_output" : "reply", {
            success: true,
            terminate: true,
            ...(kind === "delivered" ? { finalSourceReplyDelivered: true } : {}),
            ...(authored ? { toolAuthoredSourceReply: finalReply("Final reply.") } : {}),
          });
    const sibling = dynamicToolResult("read", {
      success: true,
      terminate: kind === "authored-terminal",
      asyncStarted: kind === "authored-async",
    });
    const results = reverse ? [terminal, sibling] : [sibling, terminal];
    for (const { call } of results) {
      await harness.notifyRawItem(
        rawCall(call.callId, call.tool, CODEX_OPENCLAW_DIRECT_DYNAMIC_TOOL_NAMESPACE),
      );
      harness.pendingOpenClawDynamicToolCompletionIds.add(call.callId);
    }
    await harness.finishResponse();
    expect(await reload.reserve()).toEqual({ pending: true, retained: 0, calls: 1 });
    for (const [index, result] of results.entries()) {
      harness.pendingOpenClawDynamicToolCompletionIds.delete(result.call.callId);
      harness.controller.recordDynamicToolResult(result);
      harness.controller.scheduleTerminalDynamicToolReleaseCheck();
      await yieldImmediate();
      if (index === 0) {
        expect(reload.continuesAfterAttempt()).toBe(false);
        expect(harness.request).not.toHaveBeenCalled();
      }
    }
    expect(reload.continuesAfterAttempt()).toBe(
      kind === "authored-read" || kind === "authored-async",
    );
    if (kind === "collector") {
      expect(harness.request).not.toHaveBeenCalled();
      expect(harness.state.completed).toBe(false);
    }
    harness.completeTurn();
    await yieldImmediate();
  });
});

describe("buildCodexLifecycleTerminalMeta", () => {
  it("marks sessions_yield as a paused parent continuation", () => {
    expect(
      buildCodexLifecycleTerminalMeta({ aborted: false, timedOut: false, yielded: true }),
    ).toEqual({
      yielded: true,
      livenessState: "paused",
      stopReason: "end_turn",
    });
  });

  it("keeps ordinary successful turns terminal", () => {
    expect(
      buildCodexLifecycleTerminalMeta({
        aborted: false,
        timedOut: false,
        yielded: false,
      }),
    ).toBeUndefined();
  });

  it("keeps cancellation stronger than a stale yield signal", () => {
    expect(
      buildCodexLifecycleTerminalMeta({
        aborted: true,
        timedOut: false,
        yielded: true,
      }),
    ).toEqual({
      aborted: true,
      status: "cancelled",
      stopReason: "stop",
    });
  });
});

describe("nested yield settlement", () => {
  registerCodexEventProjectorTestLifecycle();

  it.each([
    [0, false],
    [0, true],
    [1, false],
    [1, true],
  ] as const)(
    "preserves the accepted yield at position %i beside a failed yield (reversed results: %s)",
    async (accepted, reverse) => {
      const projector = await createProjector();
      const telemetry = buildEmptyToolTelemetry();
      await using harness = createTerminalReleaseHarness({
        projector,
        telemetry,
        yieldDetected: true,
      });
      await harness.notifyRawItem({
        type: "custom_tool_call",
        name: "exec",
        call_id: "cell",
        input: "await Promise.all([tools.sessions_yield({}), tools.sessions_yield({})])",
      });
      await harness.finishResponse();
      const calls = [0, 1].map((index) => ({
        threadId: scope.threadId,
        turnId: scope.turnId,
        tool: "sessions_yield",
        callId: `exec-1111111${index}-2222-4333-8444-555555555555`,
        arguments: {},
      }));
      for (const call of calls) {
        harness.pendingOpenClawDynamicToolCompletionIds.add(call.callId);
        projector.recordDynamicToolCall(call);
      }
      const results = reverse ? calls.toReversed() : calls;
      for (const call of results) {
        const success = call === calls[accepted];
        const response = { success, terminate: success, contentItems: [] };
        projector.recordDynamicToolResult({ ...call, ...response });
        harness.pendingOpenClawDynamicToolCompletionIds.delete(call.callId);
        harness.controller.recordDynamicToolResult({ call, response, durationMs: 1 });
        harness.controller.scheduleTerminalDynamicToolReleaseCheck();
        await yieldImmediate();
      }
      expect(harness.resolveCompletion).toHaveBeenCalledOnce();
      const result = projector.buildResult(telemetry, { yieldDetected: true });
      expect(result.terminal).toMatchObject({ kind: "ok" });
      expect(
        result.messagesSnapshot.filter((message) => message.role === "toolResult"),
      ).toMatchObject([
        ...results.map((call) => ({ toolCallId: call.callId, isError: call !== calls[accepted] })),
        {
          toolCallId: "cell",
          details: { status: "interrupted", reason: "sessions_yield" },
          __openclaw: { toolOutput: { outcome: "unknown" } },
        },
      ]);
    },
  );
});

describe("Codex terminal dynamic-tool release", () => {
  it.each(["before", "after"] as const)(
    "keeps a steered turn alive when consumption is %s the earlier final reply",
    async (receipt) => {
      await using h = createTerminalReleaseHarness();
      const delivery = h.steeringQueue.queue("Answer the second question", { debounceMs: 0 });
      const outcome = delivery.then(
        () => "consumed",
        (error: unknown) => error,
      );
      await yieldImmediate();
      const clientId = "openclaw:turn-1:steer:1";
      if (receipt === "before") {
        expect(h.steeringQueue.confirmConsumed(clientId)).toBe(true);
      }
      h.controller.recordDynamicToolResult(
        dynamicToolResult("first-answer", {
          success: true,
          terminate: true,
          finalSourceReplyDelivered: true,
        }),
      );
      await yieldImmediate();
      expect(h.state.completed).toBe(false);
      expect(h.request.mock.calls.some(([method]) => method === "turn/interrupt")).toBe(false);
      if (receipt === "after") {
        expect(h.steeringQueue.confirmConsumed(clientId)).toBe(true);
      }
      await expect(outcome).resolves.toBe("consumed");
      h.controller.scheduleTerminalDynamicToolReleaseCheck();
      await yieldImmediate();
      expect(h.state.completed).toBe(false);
      expect(h.cancel).not.toHaveBeenCalled();
    },
  );

  it("keeps native yield cleanup alive after its subscription route is released", async () => {
    const physical = createClientHarness({
      onWrite: (line, send) => {
        const request = JSON.parse(line) as { id: number; method: string };
        if (request.method === "turn/interrupt") {
          send({ id: request.id, result: {} });
        }
      },
    });
    const completeNative = (threadId: string, id: string, status: string) =>
      physical.send({
        method: "turn/completed",
        params: { threadId, turn: { id, status, items: [] } },
      });
    const router = getCodexAppServerTurnRouter(physical.client);
    const route = router.reserveThread({ threadId: "thread-1", onNotification: vi.fn() });
    const peerRoute = router.reserveThread({ threadId: "thread-peer", onNotification: vi.fn() });
    const resources = {
      prompt: {
        context: {
          attemptTools: { toolState: { yieldDetected: true } },
          runtime: {
            connection: {
              params: { timeoutMs: 60_000 },
              options: {},
              attemptStartedAt: Date.now(),
              attemptStartedAtMonotonicMs: performance.now(),
              runAbortController: new AbortController(),
              fastModeAutoProgressState: {},
            },
          },
        },
      },
      state: { client: physical.client, thread: { threadId: "thread-1" }, turnRoute: route },
      projectorRef: {},
      startupTimeoutMs: 1_000,
    };
    const runtime = createCodexAttemptTurnState(resources as never);
    runtime.steeringQueueRef.current = {
      cancel: vi.fn(),
      sealAdmission: vi.fn(),
      drainBeforeCancel: vi.fn(),
    } as never;
    const interrupt = vi.spyOn(runtime, "interruptTurn");
    const controller = createCodexAttemptLifecycleController(resources as never, runtime, () =>
      Promise.resolve(),
    );
    try {
      route.armTurn();
      await route.bindTurn("turn-1");
      controller.recordDynamicToolResult(terminalYieldResult(true));
      await runtime.completion;
      expect(runtime.state.completed).toBe(true);
      expect(interrupt).toHaveBeenCalledOnce();
      const nativeCleanup = interrupt.mock.results[0]?.value;
      const settled = vi.fn();
      void runtime.state.abortCleanup.then(settled, settled);

      route.release();
      await yieldImmediate();
      expect(settled).not.toHaveBeenCalled();
      expect(physical.stdinDestroyed).toBe(false);
      expect(peerRoute.signal.aborted).toBe(false);
      completeNative("thread-peer", "peer-turn", "completed");
      completeNative("thread-1", "previous-turn", "interrupted");
      await yieldImmediate();
      expect(settled).not.toHaveBeenCalled();
      expect(runtime.state.nativeCancellationConfirmed).toBe(false);
      completeNative("thread-1", "turn-1", "interrupted");
      await expect(nativeCleanup).resolves.toBe(true);
      await runtime.state.abortCleanup;
      expect(settled).toHaveBeenCalledOnce();
      expect(runtime.state.nativeCancellationConfirmed).toBe(true);
      expect(physical.stdinDestroyed).toBe(false);
      expect(peerRoute.signal.aborted).toBe(false);
    } finally {
      runtime.deadlines.dispose();
      physical.client.close();
    }
  });

  it("completes a successful yield before native interrupt completion", async () => {
    const harness = createTerminalReleaseHarness();
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const monotonic = vi.spyOn(performance, "now").mockReturnValue(1_000);
    try {
      harness.controller.recordDynamicToolResult(terminalYieldResult(true));
      await yieldImmediate();

      expect(harness.cancel).toHaveBeenCalled();
      expect(harness.request).toHaveBeenCalledWith(
        "turn/interrupt",
        { threadId: "thread-1", turnId: "turn-1" },
        expect.objectContaining({ timeoutMs: 5_000 }),
      );
      expect(harness.order.indexOf("cancel")).toBeLessThan(harness.order.indexOf("turn/interrupt"));
      expect(harness.state.completed).toBe(true);
      expect(harness.resolveCompletion).toHaveBeenCalledOnce();

      harness.completeTurn();
      harness.controller.recordDynamicToolResult(terminalYieldResult(true));
      await yieldImmediate();

      expect(harness.request).toHaveBeenCalledOnce();
      expect(harness.resolveCompletion).toHaveBeenCalledOnce();
    } finally {
      harness.completeTurn();
      await yieldImmediate();
      monotonic.mockRestore();
      clock.mockRestore();
    }
  });

  it.each(["request", "native-item", "tool-response"] as const)(
    "waits for a pending %s before releasing a terminal tool batch",
    async (pending) => {
      vi.useFakeTimers({ toFake: ["setImmediate", "clearImmediate"] });
      const harness = createTerminalReleaseHarness();
      harness.state.activeAppServerTurnRequests = pending === "request" ? 1 : 0;
      if (pending === "native-item") {
        harness.activeTurnItemIds.add("native-item");
      } else if (pending === "tool-response") {
        harness.pendingOpenClawDynamicToolCompletionIds.add("tool-response");
      }
      try {
        harness.controller.recordDynamicToolResult(terminalYieldResult(true));
        await vi.runOnlyPendingTimersAsync();
        expect(harness.request).not.toHaveBeenCalled();
        expect(harness.state.completed).toBe(false);
        expect(harness.sealAdmission).toHaveBeenCalledTimes(pending === "native-item" ? 1 : 0);
        expect(harness.cancel).not.toHaveBeenCalled();

        harness.state.activeAppServerTurnRequests = 0;
        harness.activeTurnItemIds.clear();
        harness.pendingOpenClawDynamicToolCompletionIds.clear();
        harness.controller.scheduleTerminalDynamicToolReleaseCheck();
        await vi.runOnlyPendingTimersAsync();
        expect(harness.request).toHaveBeenCalledOnce();
        expect(harness.state.completed).toBe(true);
        expect(harness.resolveCompletion).toHaveBeenCalledOnce();
      } finally {
        harness.completeTurn();
        await vi.runOnlyPendingTimersAsync();
        vi.useRealTimers();
      }
    },
  );

  it.each(["reply", "sibling"] as const)(
    "completes a delivered final reply after a failed sibling when %s settles first",
    async (first) => {
      await using harness = createTerminalReleaseHarness();
      await harness.observeResponse(["reply", "sibling"]);
      harness.pendingOpenClawDynamicToolCompletionIds.add("reply");
      harness.pendingOpenClawDynamicToolCompletionIds.add("sibling");
      const results = {
        reply: dynamicToolResult("reply", {
          success: false,
          terminate: true,
          finalSourceReplyDelivered: true,
        }),
        sibling: dynamicToolResult("sibling", { success: false }),
      };
      for (const name of [first, first === "reply" ? "sibling" : "reply"] as const) {
        harness.pendingOpenClawDynamicToolCompletionIds.delete(name);
        harness.controller.recordDynamicToolResult(results[name]);
        harness.controller.scheduleTerminalDynamicToolReleaseCheck();
        await yieldImmediate();
        expect(harness.state.completed).toBe(
          harness.pendingOpenClawDynamicToolCompletionIds.size === 0,
        );
      }
      expect(harness.request).toHaveBeenCalledWith(
        "turn/interrupt",
        { threadId: "thread-1", turnId: "turn-1" },
        expect.anything(),
      );
      expect(harness.resolveCompletion).toHaveBeenCalledOnce();
      expect(harness.sourceReplies).toEqual([]);
    },
  );

  it.each(["yield", "read"] as const)(
    "ends an accepted yield after a sibling read when %s finishes first",
    async (first) => {
      await using harness = createTerminalReleaseHarness({ yieldDetected: true });
      const results = {
        yield: terminalYieldResult(true),
        read: dynamicToolResult("read", { success: true }),
      };
      await harness.observeResponse([results.yield.call.callId, results.read.call.callId]);
      for (const result of Object.values(results)) {
        harness.pendingOpenClawDynamicToolCompletionIds.add(result.call.callId);
      }
      for (const name of [first, first === "yield" ? "read" : "yield"] as const) {
        const result = results[name];
        harness.pendingOpenClawDynamicToolCompletionIds.delete(result.call.callId);
        harness.controller.recordDynamicToolResult(result);
        harness.controller.scheduleTerminalDynamicToolReleaseCheck();
        await yieldImmediate();
        expect(harness.state.completed).toBe(name !== first);
      }
      expect(harness.request).toHaveBeenCalledWith(
        "turn/interrupt",
        { threadId: "thread-1", turnId: "turn-1" },
        expect.anything(),
      );
      expect(harness.request).toHaveBeenCalledOnce();
    },
  );

  it.each([[["structured_output"]], [["structured_output", "read"]]] as const)(
    "leaves the turn running after a recorded structured_output in %j",
    async (callIds) => {
      await using harness = createTerminalReleaseHarness();
      await harness.observeResponse([...callIds]);
      for (const callId of callIds) {
        harness.controller.recordDynamicToolResult(
          dynamicToolResult(callId, {
            success: true,
            ...(callId === "structured_output" ? { terminate: true } : {}),
          }),
        );
        harness.controller.scheduleTerminalDynamicToolReleaseCheck();
        await yieldImmediate();
      }

      expect(harness.request).not.toHaveBeenCalled();
      expect(harness.state.completed).toBe(false);
    },
  );

  it("keeps steering open when the yield result fails", async () => {
    const harness = createTerminalReleaseHarness();

    harness.controller.recordDynamicToolResult(terminalYieldResult(false));
    harness.controller.scheduleTerminalDynamicToolReleaseCheck();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

    expect(harness.cancel).not.toHaveBeenCalled();
    expect(harness.request).not.toHaveBeenCalled();
    expect(harness.state.completed).toBe(false);
    expect(harness.resolveCompletion).not.toHaveBeenCalled();
  });
});

const authored = (callId: string) =>
  dynamicToolResult(callId, {
    success: true,
    terminate: true,
    toolAuthoredSourceReply: finalReply(callId),
  });

async function settleBatch(
  order: Array<"reply" | "note">,
  reply: { toolAuthored: boolean; siblingSuccess?: boolean; siblingAsync?: boolean },
) {
  const harness = createTerminalReleaseHarness();
  const results = {
    reply: dynamicToolResult("call-reply", {
      success: true,
      terminate: true,
      ...(reply.toolAuthored
        ? {
            toolAuthoredSourceReply: finalReply("Order created."),
          }
        : {}),
    }),
    note: dynamicToolResult("call-note", {
      success: reply.siblingSuccess ?? true,
      asyncStarted: reply.siblingAsync,
    }),
  };
  await harness.observeResponse(["call-reply", "call-note"]);
  harness.pendingOpenClawDynamicToolCompletionIds.add("call-reply");
  harness.pendingOpenClawDynamicToolCompletionIds.add("call-note");
  const releasedAfter: string[] = [];
  for (const name of order) {
    harness.pendingOpenClawDynamicToolCompletionIds.delete(results[name].call.callId);
    harness.controller.recordDynamicToolResult(results[name] as never);
    harness.controller.scheduleTerminalDynamicToolReleaseCheck();
    await yieldImmediate();
    releasedAfter.push(`${name}:${harness.state.completed ? "released" : "open"}`);
  }
  return { harness, releasedAfter };
}

describe("Codex batch release after a tool-authored final reply", () => {
  it.each([
    { first: "reply", status: "failed", exitCode: 1 },
    { first: "native", status: "failed", exitCode: 1 },
    { first: "reply", status: "completed", exitCode: 0 },
    { first: "native", status: "completed", exitCode: 0 },
  ])(
    "continues after an unhandled native $status sibling when $first completes first",
    async ({ first, status, exitCode }) => {
      const harness = createTerminalReleaseHarness();
      await harness.observeResponse(["native", "reply"]);
      harness.pendingOpenClawDynamicToolCompletionIds.add("reply");
      await harness.notifyNativeItem("item/started", "inProgress");
      const completeReply = () => {
        harness.pendingOpenClawDynamicToolCompletionIds.delete("reply");
        harness.controller.recordDynamicToolResult(
          dynamicToolResult("reply", {
            success: true,
            terminate: true,
            toolAuthoredSourceReply: finalReply("Premature reply."),
          }),
        );
      };
      if (first === "reply") {
        completeReply();
        await yieldImmediate();
      }
      await harness.notifyNativeItem("item/completed", status, exitCode);
      await yieldImmediate();
      if (first === "native") {
        completeReply();
        await yieldImmediate();
      }
      expect(harness.state.completed).toBe(false);
      expect(harness.request).not.toHaveBeenCalled();
      expect(harness.sourceReplies).toEqual([]);
      try {
        await harness.observeResponse(["later"]);
        harness.controller.recordDynamicToolResult(
          dynamicToolResult("later", {
            success: true,
            terminate: true,
            toolAuthoredSourceReply: finalReply("Later reply."),
          }),
        );
        await yieldImmediate();
        expect(harness.state.completed).toBe(true);
        expect(harness.sourceReplies.map((reply) => reply.text)).toEqual(["Later reply."]);
      } finally {
        harness.completeTurn();
        await yieldImmediate();
      }
    },
  );

  it.each([
    {
      label: "a later authored batch after native-only work",
      toolAuthored: true,
      sameBatch: false,
    },
    { label: "an ordinary terminal tool beside native work", toolAuthored: false, sameBatch: true },
  ])("preserves $label", async ({ toolAuthored, sameBatch }) => {
    await using harness = createTerminalReleaseHarness();
    await harness.observeResponse(sameBatch ? ["native", "reply"] : ["native"]);
    if (sameBatch) {
      harness.pendingOpenClawDynamicToolCompletionIds.add("reply");
    }
    await harness.notifyNativeItem("item/started", "inProgress");
    await harness.notifyNativeItem("item/completed", "failed", 1);
    await yieldImmediate();
    harness.pendingOpenClawDynamicToolCompletionIds.delete("reply");
    if (!sameBatch) {
      await harness.observeResponse(["reply"]);
    }
    harness.controller.recordDynamicToolResult(
      dynamicToolResult("reply", {
        success: true,
        terminate: true,
        ...(toolAuthored
          ? {
              toolAuthoredSourceReply: finalReply("Final reply."),
            }
          : {}),
      }),
    );
    await yieldImmediate();
    expect(harness.state.completed).toBe(true);
    expect(harness.sourceReplies.map((reply) => reply.text)).toEqual(
      toolAuthored ? ["Final reply."] : [],
    );
  });

  it("commits all final replies together after every sibling settles", async () => {
    const harness = createTerminalReleaseHarness();
    await harness.observeResponse(["first", "second"]);
    harness.pendingOpenClawDynamicToolCompletionIds.add("second");
    try {
      harness.controller.recordDynamicToolResult(
        dynamicToolResult("first", {
          success: true,
          terminate: true,
          toolAuthoredSourceReply: finalReply("First reply."),
        }),
      );
      await yieldImmediate();
      expect(harness.sourceReplies).toEqual([]);
      expect(harness.request).not.toHaveBeenCalled();
      harness.pendingOpenClawDynamicToolCompletionIds.delete("second");
      harness.controller.recordDynamicToolResult(
        dynamicToolResult("second", {
          success: true,
          terminate: true,
          toolAuthoredSourceReply: finalReply("Second reply."),
        }),
      );
      await yieldImmediate();
      expect(harness.sourceReplies.map((reply) => reply.text)).toEqual([
        "First reply.",
        "Second reply.",
      ]);
      expect(harness.resolveCompletion).toHaveBeenCalledOnce();
    } finally {
      harness.completeTurn();
      await yieldImmediate();
    }
  });
  it.each([{ order: ["reply", "note"] as const }, { order: ["note", "reply"] as const }])(
    "preserves ordinary terminal tools' async handoff semantics, completing $order",
    async ({ order }) => {
      const { harness } = await settleBatch([...order], {
        toolAuthored: false,
        siblingAsync: true,
      });
      await using _ = harness;
      expect(harness.state.completed).toBe(true);
      expect(harness.resolveCompletion).toHaveBeenCalledOnce();
      expect(harness.sourceReplies).toEqual([]);
    },
  );

  it("discards a mixed batch's candidates before a later final batch", async () => {
    const { harness } = await settleBatch(["reply", "note"], {
      toolAuthored: true,
      siblingAsync: true,
    });
    await using _ = harness;
    expect(harness.sourceReplies).toEqual([]);
    expect(harness.state.completed).toBe(false);
    await harness.observeResponse(["later"]);
    harness.controller.recordDynamicToolResult(
      dynamicToolResult("later", {
        success: true,
        terminate: true,
        toolAuthoredSourceReply: finalReply("Later reply."),
      }),
    );
    await yieldImmediate();
    expect(harness.sourceReplies.map((reply) => reply.text)).toEqual(["Later reply."]);
    expect(harness.resolveCompletion).toHaveBeenCalledOnce();
  });

  it.each([
    { order: ["reply", "note"] as const, expected: ["reply:open", "note:open"] },
    { order: ["note", "reply"] as const, expected: ["note:open", "reply:open"] },
  ])(
    "keeps the turn open for an unhandled sibling, completing $order",
    async ({ order, expected }) => {
      const { harness, releasedAfter } = await settleBatch([...order], { toolAuthored: true });
      try {
        expect(releasedAfter).toEqual(expected);
        expect(harness.request).not.toHaveBeenCalled();
        expect(harness.resolveCompletion).not.toHaveBeenCalled();
        expect(harness.sourceReplies).toEqual([]);
      } finally {
        harness.completeTurn();
        await yieldImmediate();
      }
    },
  );

  it.each([{ order: ["reply", "note"] as const }, { order: ["note", "reply"] as const }])(
    "does not hide a failed sibling, completing $order",
    async ({ order }) => {
      const { harness, releasedAfter } = await settleBatch([...order], {
        toolAuthored: true,
        siblingSuccess: false,
      });
      expect(releasedAfter.every((entry) => entry.endsWith(":open"))).toBe(true);
      expect(harness.request).not.toHaveBeenCalled();
      expect(harness.resolveCompletion).not.toHaveBeenCalled();
    },
  );

  it.each([{ order: ["reply", "note"] as const }, { order: ["note", "reply"] as const }])(
    "keeps an ordinary terminal tool's batch open after a non-terminal sibling, completing $order",
    async ({ order }) => {
      const { harness, releasedAfter } = await settleBatch([...order], { toolAuthored: false });

      expect(releasedAfter.every((entry) => entry.endsWith(":open"))).toBe(true);
      expect(harness.request).not.toHaveBeenCalled();
      expect(harness.sourceReplies).toEqual([]);
      expect(harness.state.currentTurnHadNonTerminalDynamicToolResult).toBe(false);
    },
  );
});

describe("Codex authored model response boundary", () => {
  it.each([
    { first: "reply", closed: false },
    { first: "terminal", closed: false },
    { first: "reply", closed: true },
    { first: "terminal", closed: true },
  ] as const)(
    "retains the authored reply beside a terminal sibling ($first first, closed=$closed)",
    async ({ first, closed }) => {
      await using h = createTerminalReleaseHarness();
      const results = {
        reply: authored("reply"),
        terminal: dynamicToolResult("terminal", { success: true, terminate: true }),
      };
      for (const callId of ["reply", "terminal"]) {
        await h.notifyRawItem(
          rawCall(callId, callId, CODEX_OPENCLAW_DIRECT_DYNAMIC_TOOL_NAMESPACE),
        );
      }
      if (closed) {
        await h.finishResponse();
      }
      h.controller.recordDynamicToolResult(results[first]);
      await yieldImmediate();
      expectUnreleased(h);

      h.controller.recordDynamicToolResult(results[first === "reply" ? "terminal" : "reply"]);
      await yieldImmediate();
      if (!closed) {
        expectUnreleased(h);
        await h.finishResponse();
        await yieldImmediate();
      }
      expect(h.sourceReplies.map((reply) => reply.text)).toEqual(["reply"]);
      expect(h.resolveCompletion).toHaveBeenCalledOnce();
      expect(h.request).toHaveBeenCalledOnce();
    },
  );

  it.each(["before", "after"] as const)(
    "waits for an unregistered authored sibling when response closes %s the ordinary result",
    async (close) => {
      await using h = createTerminalReleaseHarness();
      const replyCall = rawCall("reply", "reply", CODEX_OPENCLAW_DIRECT_DYNAMIC_TOOL_NAMESPACE);
      await h.notifyRawCall("terminal");
      if (close === "before") {
        await h.notifyRawItem(replyCall);
        await h.finishResponse();
      }
      h.controller.recordDynamicToolResult(
        dynamicToolResult("terminal", { success: true, terminate: true }),
      );
      await yieldImmediate();
      expect(h.state.completed).toBe(false);
      expect(h.cancel).not.toHaveBeenCalled();
      if (close === "after") {
        await h.notifyRawItem(replyCall);
        await h.finishResponse();
        await yieldImmediate();
      }
      expectUnreleased(h);
      h.pendingOpenClawDynamicToolCompletionIds.add("reply");
      h.controller.scheduleTerminalDynamicToolReleaseCheck();
      await yieldImmediate();
      expect(h.state.completed).toBe(false);
      h.pendingOpenClawDynamicToolCompletionIds.delete("reply");
      h.controller.recordDynamicToolResult(authored("reply"));
      await yieldImmediate();
      expect(h.sourceReplies.map((reply) => reply.text)).toEqual(["reply"]);
      expect(h.resolveCompletion).toHaveBeenCalledOnce();
      expect(h.request).toHaveBeenCalledOnce();
    },
  );

  it.each(["native", "failed", "async"] as const)(
    "does not let a terminal sibling discard an authored reply with a %s sibling",
    async (sibling) => {
      await using h = createTerminalReleaseHarness();
      await h.observeResponse(["reply", "terminal", "sibling"]);
      h.controller.recordDynamicToolResult(authored("reply"));
      if (sibling !== "native") {
        h.controller.recordDynamicToolResult(
          dynamicToolResult("sibling", {
            success: sibling === "async",
            asyncStarted: sibling === "async",
          }),
        );
      }
      h.controller.recordDynamicToolResult(
        dynamicToolResult("terminal", { success: true, terminate: true }),
      );
      await yieldImmediate();
      expectUnreleased(h);
      expect(h.request).not.toHaveBeenCalled();
    },
  );

  it.each(["before", "after"] as const)(
    "waits for response close when authored result completes %s it",
    async (order) => {
      const h = createTerminalReleaseHarness();
      await h.notifyRawCall("reply");
      if (order === "after") {
        await h.finishResponse();
      }
      h.controller.recordDynamicToolResult(authored("reply"));
      await yieldImmediate();
      if (order === "before") {
        expect(h.state.completed).toBe(false);
        expect(h.cancel).not.toHaveBeenCalled();
        expect(h.sourceReplies).toEqual([]);
        await h.finishResponse();
        await yieldImmediate();
      }
      try {
        expect(h.sourceReplies.map((reply) => reply.text)).toEqual(["reply"]);
        expect(h.resolveCompletion).toHaveBeenCalledOnce();
      } finally {
        h.completeTurn();
        await yieldImmediate();
      }
    },
  );

  it.each(["native-first", "reply-first"] as const)(
    "retains streamed siblings despite idle gaps: %s",
    async (order) => {
      await using h = createTerminalReleaseHarness();
      if (order === "native-first") {
        await h.notifyRawCall("native", "shell");
        await h.notifyNativeItem("item/started", "inProgress");
        await h.notifyNativeItem("item/completed", "failed", 1);
        await yieldImmediate();
      }
      await h.notifyRawCall("reply");
      h.controller.recordDynamicToolResult(authored("reply"));
      await yieldImmediate();
      expect(h.state.completed).toBe(false);
      if (order === "reply-first") {
        await h.notifyRawCall("native", "shell");
      }
      await h.finishResponse();
      if (order === "reply-first") {
        await h.notifyNativeItem("item/started", "inProgress");
        await h.notifyNativeItem("item/completed", "failed", 1);
      }
      await yieldImmediate();
      expect(h.state.completed).toBe(false);
      expect(h.sourceReplies).toEqual([]);
      await h.notifyRawItem({ type: "function_call_output", call_id: "native", output: "failed" });
      await h.notifyRawCall("later");
      await h.finishResponse();
      h.controller.recordDynamicToolResult(authored("later"));
      await yieldImmediate();
      expect(h.sourceReplies.map((reply) => reply.text)).toEqual(["later"]);
      expect(h.resolveCompletion).toHaveBeenCalledOnce();
    },
  );

  it.each([true, false])(
    "accounts for a dynamic sibling registered after response close: success=%s",
    async (success) => {
      await using h = createTerminalReleaseHarness();
      await h.notifyRawCall("reply");
      await h.notifyRawCall("delayed");
      await h.finishResponse();
      h.controller.recordDynamicToolResult(authored("reply"));
      await yieldImmediate();
      expect(h.state.completed).toBe(false);
      await h.notifyRawItem({ type: "function_call_output", call_id: "reply", output: "done" });
      h.controller.recordDynamicToolResult(
        success ? authored("delayed") : dynamicToolResult("delayed", { success: false }),
      );
      await yieldImmediate();
      expect(h.state.completed).toBe(success);
      expect(h.sourceReplies.map((reply) => reply.text)).toEqual(
        success ? ["reply", "delayed"] : [],
      );
    },
  );

  it("observes model membership before queued notification projection", async () => {
    await using h = createTerminalReleaseHarness();
    h.receive({
      method: "rawResponseItem/completed",
      params: { ...scope, item: rawCall("reply") },
    });
    h.controller.recordDynamicToolResult(authored("reply"));
    await yieldImmediate();
    expect(h.state.completed).toBe(false);
    h.receive({
      method: "rawResponse/completed",
      params: { ...scope, responseId: "receipt-only" },
    });
    await yieldImmediate();
    expect(h.state.completed).toBe(true);
    expect(h.sourceReplies.map((reply) => reply.text)).toEqual(["reply"]);
  });

  it("never admits a nested result using its Code Mode outer raw call", async () => {
    const h = createTerminalReleaseHarness();
    await h.notifyRawCall("program", "exec");
    await h.finishResponse();
    h.controller.recordDynamicToolResult(authored("nested"));
    await yieldImmediate();
    expect(h.state.completed).toBe(false);
    expect(h.sourceReplies).toEqual([]);
    expect(h.cancel).not.toHaveBeenCalled();
  });

  describe("a final send inside a Code Mode script", () => {
    const sent = () =>
      dynamicToolResult("exec-send", {
        success: true,
        terminate: true,
        finalSourceReplyDelivered: true,
      });
    const startScript = async (h: ReturnType<typeof createTerminalReleaseHarness>) => {
      await h.notifyRawItem({
        type: "custom_tool_call",
        call_id: "script",
        name: "exec",
        input: "",
      });
      await h.finishResponse();
      h.controller.recordDynamicToolResult(sent());
      await yieldImmediate();
    };
    const scriptOutput = {
      type: "custom_tool_call_output",
      call_id: "script",
      output: "message-id-42",
    };

    it("ends the turn once the script's output is stored", async () => {
      await using h = createTerminalReleaseHarness();
      await startScript(h);
      expect(h.state.completed).toBe(false);
      expect(h.request).not.toHaveBeenCalled();
      await h.notifyRawItem(scriptOutput);
      await yieldImmediate();
      expect(h.state.completed).toBe(true);
      expect(h.request).toHaveBeenCalledWith(
        "turn/interrupt",
        expect.anything(),
        expect.anything(),
      );
    });

    it("ends the turn when the next model response starts in the same batch", async () => {
      await using h = createTerminalReleaseHarness();
      await startScript(h);
      h.receive({
        method: "rawResponseItem/completed",
        params: { ...scope, item: scriptOutput },
      });
      h.receive({
        method: "rawResponseItem/completed",
        params: { ...scope, item: rawCall("later") },
      });
      await yieldImmediate();
      expect(h.state.completed).toBe(true);
    });

    it("ends the turn after a second when the script doesn't return", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        await using h = createTerminalReleaseHarness();
        await startScript(h);
        vi.advanceTimersByTime(999);
        await yieldImmediate();
        expect(h.state.completed).toBe(false);
        vi.advanceTimersByTime(1);
        await yieldImmediate();
        expect(h.state.completed).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
