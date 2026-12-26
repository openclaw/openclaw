import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../../test/helpers/promise.js";
import { getReplyPayloadMetadata } from "../../../auto-reply/reply-payload.js";
import { onAgentEventForRun } from "../../../infra/agent-events.js";
import { AgentRunTerminalOutcomeError } from "../../agent-run-terminal-error.js";
import { createAgentCleanupScope } from "../../run-cleanup-timeout.js";
import { createAgentRunRestartAbortError } from "../../run-termination.js";
import type {
  AgentSessionEvent,
  AgentSessionEventListener,
} from "../../sessions/agent-session-types.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import { recordEmbeddedToolReceipt } from "../tool-send-receipts.js";
import { RUN_LIVENESS_JOIN_TIMEOUT_MS } from "./abortable.js";
import { useContextEngineAttemptHarness } from "./attempt-context-engine.test-support.js";
import { createDefaultEmbeddedSession } from "./attempt-spawn-workspace.test-support.js";
import { buildEmbeddedRunPayloads } from "./payloads.js";
import { resolveEmbeddedRunAttemptTerminalOutcome } from "./terminal-outcome.js";
const { hoisted, runAttempt } = useContextEngineAttemptHarness("agent:main:triage:cleanup");

it.each(["projection", "construction"])("joins cleanup after %s fails", async (stage) => {
  const cleanupFails = stage === "construction";
  const preparationError = new Error("tool preparation failed");
  const held = createDeferred();
  const started = createDeferred();
  const cleanupScope = createAgentCleanupScope();
  let toolSignal: AbortSignal | undefined;
  const cleanup = vi.fn(async (_reason: string) => {
    started.resolve();
    await held.promise;
    if (cleanupFails) {
      throw new Error("registered resource teardown failed");
    }
  });
  hoisted.createOpenClawCodingToolsMock.mockImplementation((options) => {
    toolSignal = options?.abortSignal;
    expectDefined(options?.registerRunCleanup, "cleanup registrar")(cleanup);
    if (stage === "construction") {
      throw preparationError;
    }
    return [
      {
        get name(): string {
          throw preparationError;
        },
      },
    ];
  });
  const attempt = cleanupScope.run(() =>
    runAttempt({
      sessionKey: "agent:main:triage:failed-tool-preparation",
      attemptOverrides: {
        oneShotCliRun: true,
        disableTools: false,
      },
    }),
  );
  const settled = vi.fn();
  const result = attempt.catch(() => {}).finally(settled);
  try {
    expect(
      await Promise.race([
        started.promise.then(() => "cleanup-started"),
        result.then(() => "settled"),
      ]),
    ).toBe("cleanup-started");
    expect(settled).not.toHaveBeenCalled();
    expect(toolSignal?.aborted).toBe(true);
    expect(cleanup).toHaveBeenCalledExactlyOnceWith("error");
    held.resolve();
    await expect(attempt).rejects.toBe(preparationError);
    expect(cleanupScope.outcome).toBe(cleanupFails ? "uncertain" : "closed");
    expect(hoisted.createAgentSessionMock).not.toHaveBeenCalled();
  } finally {
    held.resolve();
    await result;
  }
});

it("bounds registered one-shot cleanup after a completed turn", async () => {
  const held = createDeferred();
  const started = createDeferred();
  const cleanupScope = createAgentCleanupScope();
  hoisted.createOpenClawCodingToolsMock.mockImplementation((options) => {
    const register = expectDefined(options?.registerRunCleanup, "cleanup");
    register(async () => {
      started.resolve();
      await held.promise;
    });
    return [];
  });
  const attempt = cleanupScope.run(() =>
    runAttempt({
      sessionPrompt: async () => {
        vi.useFakeTimers();
      },
      attemptOverrides: { oneShotCliRun: true, disableTools: false },
    }),
  );
  try {
    await started.promise;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(cleanupScope.outcome).toBe("uncertain");
    expect((await attempt).terminal).toEqual({ kind: "ok" });
  } finally {
    held.resolve();
    await attempt;
    vi.useRealTimers();
  }
});

it("preserves a run-budget timeout when abort blocks prompt submission", async () => {
  const pendingEvents = createDeferred();
  const baseSubscribe = expectDefined(
    hoisted.subscribeEmbeddedAgentSessionMock.getMockImplementation(),
    "embedded subscription mock",
  );
  hoisted.subscribeEmbeddedAgentSessionMock.mockImplementation((params) => ({
    ...baseSubscribe(params),
    waitForPendingEvents: async () => await pendingEvents.promise,
  }));

  const result = await runAttempt({
    sessionKey: "agent:main:telegram:direct:timeout",
    sessionPrompt: async () => {},
    attemptOverrides: {
      timeoutMs: 20,
      onAttemptTimeout: () => pendingEvents.resolve(),
    },
  });

  expect(result.terminal).toMatchObject({ kind: "timeout" });
});

const approvalCases = [
  ["abort", "aborted"],
  ["abort before end", "aborted"],
  ["restart", "aborted"],
  ["restart before end", "aborted"],
  ["awaited agent_end", "ok"],
  ["nested before agent_end", "ok"],
  ["deadline", "failed"],
  ["deadline after answer", "failed"],
  ["budget deadline", "timeout"],
  ["budget grace", "timeout"],
  ["queued at budget expiry", "timeout"],
  ["nested budget deadline", "timeout"],
  ["nested budget grace", "timeout"],
] as const;

function approvalSession(
  mode: (typeof approvalCases)[number][0],
  getSubscription: () => ReturnType<
    typeof import("../../embedded-agent-subscribe.js").subscribeEmbeddedAgentSession
  >,
) {
  const listeners = new Set<AgentSessionEventListener>();
  const aborted = createDeferred();
  const emit = (event: AgentSessionEvent) => {
    for (const receive of listeners) {
      receive(event);
    }
  };
  const session = createDefaultEmbeddedSession();
  session.prompt = async (_prompt, options) => {
    options?.preflightResult?.(true);
    const { sessionManager } = session;
    const sibling = { toolName: "message", toolCallId: "settled-reply" };
    const tool = { toolName: "exec", toolCallId: "approval-1" };
    const unavailable = mode === "budget deadline";
    const details = unavailable
      ? { status: "approval-unavailable", reason: "no-approval-route" }
      : {
          status: "approval-pending",
          host: "gateway",
          command: "echo fixture",
          approvalId: "12345678-1234-4234-a234-123456789012",
          approvalSlug: "12345678",
        };
    if (mode.startsWith("nested")) {
      const nested = getSubscription().runToolLifecycle({
        ...tool,
        args: {},
        parentToolCallId: "outer",
        execute: async () => ({ content: [], details }),
      });
      if (mode === "nested before agent_end") {
        await nested;
      } else {
        await aborted.promise;
      }
      for (const receive of listeners) {
        await receive({ type: "agent_end", messages: [], willRetry: false });
      }
      await nested;
      return;
    }
    if (mode === "deadline after answer") {
      const message = makeAgentAssistantMessage({
        content: [{ type: "text", text: "Already answered." }],
      });
      emit({ type: "message_start", message });
      emit({ type: "message_end", message });
    }
    if (mode === "queued at budget expiry") {
      const first = { toolName: "read", toolCallId: "first" };
      emit({ type: "tool_execution_start", ...first, args: {} });
      emit({ type: "tool_execution_end", ...first, isError: false, result: { content: [] } });
    }
    if (mode === "abort before end") {
      emit({
        type: "tool_execution_start",
        ...sibling,
        args: { action: "send", message: "settled", final: true },
      });
    }
    emit({ type: "tool_execution_start", ...tool, args: {} });
    emit({ type: "tool_execution_end", ...tool, isError: unavailable, result: { details } });
    if (mode === "restart before end") {
      await aborted.promise;
      return;
    }
    if (mode === "deadline" || mode === "deadline after answer") {
      throw new Error("Prompt failed before agent_end");
    }
    if (mode === "abort before end") {
      const messageDelivery = {
        status: "settled",
        sourceReplyDelivered: true,
        partialDelivery: false,
        createdThreadIds: [],
      };
      recordEmbeddedToolReceipt(sessionManager, sibling.toolCallId, { messageDelivery }, true);
      emit({ type: "tool_execution_end", ...sibling, isError: false, result: { content: [] } });
      await aborted.promise;
    } else if (mode === "abort" || mode === "budget deadline") {
      const text = "queued answer".padEnd(128, ".");
      const message = makeAgentAssistantMessage({
        content: [{ type: "text", text }],
      });
      emit({ type: "message_start", message });
      for (const delta of text) {
        emit({
          type: "message_update",
          message,
          assistantMessageEvent: {
            type: "text_delta",
            contentIndex: 0,
            delta,
            partial: message,
          },
        });
      }
      emit({ type: "message_end", message });
      emit({ type: "turn_end", message, toolResults: [] });
    }
    for (const receive of listeners) {
      await receive({ type: "agent_end", messages: [], willRetry: false });
    }
  };
  session.abort = async () => aborted.resolve();
  session.subscribe = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  return session;
}

it.each(approvalCases)(
  "settles approval delivery at the attempt boundary: %s",
  async (mode, terminal) => {
    const { subscribeEmbeddedAgentSession } = await vi.importActual<
      typeof import("../../embedded-agent-subscribe.js")
    >("../../embedded-agent-subscribe.js");
    let subscription!: ReturnType<typeof subscribeEmbeddedAgentSession>;
    hoisted.subscribeEmbeddedAgentSessionMock.mockImplementation((params) => {
      subscription = subscribeEmbeddedAgentSession(params);
      return subscription;
    });
    const runId = "approval-boundary";
    const controller = new AbortController();
    const delivery = createDeferred();
    const entered = createDeferred();
    const atStreamSettlement = vi.fn();
    const onAttemptTimeout = vi.fn();
    const onBlockReply = vi.fn();
    const streamPresentation = vi.fn();
    const onToolStreamBoundary = vi.fn();
    const onApproval = vi.fn(() => {
      entered.resolve();
      return delivery.promise;
    });
    if (mode === "queued at budget expiry") {
      onToolStreamBoundary.mockImplementationOnce(() => {
        entered.resolve();
        return delivery.promise;
      });
    }
    const lifecycle: Record<string, unknown>[] = [];
    const requests = vi.fn();
    onTestFinished(
      onAgentEventForRun(runId, ({ stream, data }) => {
        if (stream === "approval" && data.phase === "requested") {
          requests();
        }
        if (stream === "lifecycle" && data.phase !== "model") {
          lifecycle.push(data);
        }
      }),
    );
    const budget = 10_000;
    const grace = mode.endsWith("grace");
    const restart = mode.startsWith("restart");
    const emitsEnd = terminal !== "failed" && mode !== "restart before end";
    const timed = terminal !== "aborted";
    const budgetExpires = terminal === "timeout";
    if (timed) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    }
    const attempt = runAttempt({
      createSession: () => approvalSession(mode, () => subscription),
      attemptOverrides: {
        runId,
        abortSignal: controller.signal,
        onAttemptTimeout,
        deferTerminalLifecycle: timed,
        timeoutMs: budgetExpires ? budget : 2 * RUN_LIVENESS_JOIN_TIMEOUT_MS,
        onToolResult: (payload) => {
          if (payload.channelData?.execApproval || payload.channelData?.execApprovalUnavailable) {
            return onApproval();
          }
          return undefined;
        },
        onBlockReply,
        onToolStreamBoundary,
        onAssistantMessageStart: streamPresentation,
        onPartialReply: streamPresentation,
        blockReplyBreak: "message_end",
        onBlockReplyFlush: async (event) => {
          streamPresentation(event?.reason);
          if (mode === "deadline" && event?.reason === "pre_compaction") {
            atStreamSettlement(subscription.getLastToolError()?.errorCode);
            delivery.resolve();
            await subscription.waitForPendingEvents();
          }
        },
      },
    });
    try {
      await awaitGateBeforeSettlement(entered.promise, attempt, "Missing approval delivery");
      expect(lifecycle).toEqual([]);
      if (mode === "queued at budget expiry") {
        await vi.advanceTimersByTimeAsync(budget);
        expect(onAttemptTimeout).toHaveBeenCalledOnce();
        delivery.resolve();
        vi.useRealTimers();
        const result = await attempt;
        expect(result.terminal.kind).toBe("timeout");
        expect(onApproval).not.toHaveBeenCalled();
        expect(requests).not.toHaveBeenCalled();
        expect(result.toolMetas).toContainEqual(
          expect.objectContaining({ toolCallId: "approval-1" }),
        );
        expect(result.didSendDeterministicApprovalPrompt).toBe(false);
        expect(result.lastToolError).toBeUndefined();
        return;
      }
      expect(onApproval).toHaveBeenCalledOnce();
      expect(requests).toHaveBeenCalledOnce();
      if (timed) {
        await vi.advanceTimersByTimeAsync(
          (budgetExpires ? budget : 0) + RUN_LIVENESS_JOIN_TIMEOUT_MS - 1,
        );
        expect(subscription.getLastToolError()).toBeUndefined();
        expect(lifecycle).toEqual([]);
        if (grace) {
          delivery.resolve();
        } else {
          await vi.advanceTimersByTimeAsync(1);
          expect(subscription.getLastToolError()?.errorCode).toBe("approval_delivery_unconfirmed");
        }
      } else {
        if (mode === "abort") {
          expect(streamPresentation).toHaveBeenCalledExactlyOnceWith("tool_start");
        }
        controller.abort(restart ? createAgentRunRestartAbortError() : undefined);
        expect(subscription.getLastToolError()?.errorCode).toBe("approval_delivery_unconfirmed");
      }
      vi.useRealTimers();
      const result = await attempt;
      expect(onAttemptTimeout).toHaveBeenCalledTimes(budgetExpires ? 1 : 0);
      expect(result.terminal.kind).toBe(terminal);
      const recovered = mode === "budget deadline" || mode === "deadline after answer";
      const answer =
        mode === "deadline after answer" ? "Already answered." : "queued answer".padEnd(128, ".");
      expect(result.assistantTexts).toEqual(recovered || mode === "abort" ? [answer] : []);
      if (mode === "abort") {
        expect.soft(streamPresentation).toHaveBeenCalledExactlyOnceWith("tool_start");
      }
      if (recovered) {
        expect(onBlockReply).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ text: answer }),
          expect.anything(),
        );
      } else {
        expect(onBlockReply).not.toHaveBeenCalled();
      }
      expect(onToolStreamBoundary).toHaveBeenCalledTimes(grace ? 1 : 0);
      if (mode === "deadline") {
        expect(atStreamSettlement).toHaveBeenCalledExactlyOnceWith("approval_delivery_unconfirmed");
      }
      if (mode === "abort before end") {
        expect(result.sourceReplyDelivered).toBe(true);
      }
      expect(result.didSendDeterministicApprovalPrompt).toBe(grace);
      if (grace) {
        expect(result.lastToolError).toBeUndefined();
      } else {
        expect(result.lastToolError).toMatchObject({
          toolName: "exec",
          executionStarted: false,
          errorCode: "approval_delivery_unconfirmed",
        });
        const outcome = resolveEmbeddedRunAttemptTerminalOutcome({
          attempt: result,
          assistant: result.lastAssistant,
          abortSignal: controller.signal,
        });
        const payloadInput = {
          sessionKey: "agent:main:triage:cleanup",
          runAborted: terminal === "aborted",
          runStopReason: outcome.stopReason,
          assistantTexts: result.assistantTexts,
          lastAssistant: result.lastAssistant,
          sourceReplyDeliveryState: result.sourceReplyDeliveryState,
          lastToolError: result.lastToolError,
        };
        const payloads = buildEmbeddedRunPayloads(payloadInput);
        const warning = expect.objectContaining({
          text: expect.stringContaining("delivery is unconfirmed"),
        });
        if (restart) {
          expect(outcome.stopReason).toBe("restart");
          expect(payloads).toHaveLength(1);
          const status = expectDefined(payloads[0], "restart status");
          expect(getReplyPayloadMetadata(status)?.hostNotice).toBe(true);
          expect(status.text).toContain("Gateway restarting…");
          expect(status).toEqual(warning);
          if (mode === "restart before end") {
            expect(
              buildEmbeddedRunPayloads({ ...payloadInput, sourceReplyDeliveryState: "pending" }),
            ).toEqual(payloads);
          }
        } else {
          expect(payloads).toEqual(
            recovered ? [expect.objectContaining({ text: answer }), warning] : [warning],
          );
        }
      }
      if (emitsEnd) {
        expect(lifecycle).toEqual([
          expect.objectContaining({
            phase: timed ? "finishing" : "end",
            aborted: terminal !== "ok",
          }),
        ]);
        expect(lifecycle[0]?.toolErrorSummary).toEqual(
          grace ? undefined : expect.stringContaining("delivery is unconfirmed"),
        );
      }
      if (mode === "budget deadline") {
        delivery.reject(new Error("late rejection"));
      } else {
        delivery.resolve();
      }
      await subscription.waitForPendingEvents();
      expect(onBlockReply).toHaveBeenCalledTimes(recovered ? 1 : 0);
      if (mode === "abort") {
        expect(streamPresentation).toHaveBeenCalledExactlyOnceWith("tool_start");
      }
      expect(lifecycle).toHaveLength(emitsEnd ? 1 : 0);
      expect(subscription.didSendDeterministicApprovalPrompt()).toBe(grace);
      expect(subscription.getLastToolError()).toEqual(result.lastToolError);
    } finally {
      vi.useRealTimers();
      delivery.resolve();
      controller.abort();
      await attempt;
    }
  },
);

it("classifies timeout during pending LSP acquisition through the full attempt", async () => {
  const bundle = await import("../../agent-bundle-lsp-runtime.js");
  const acquired = createDeferred();
  const acquisition = createDeferred<never>();
  void acquisition.promise.catch(() => {});
  const controller = new AbortController();
  const reason = new Error("LSP preparation timeout");
  reason.name = "TimeoutError";
  vi.spyOn(bundle, "createBundleLspToolRuntime").mockImplementationOnce(({ abortSignal }) => {
    const onAbort = () => acquisition.reject(abortSignal?.reason);
    abortSignal?.addEventListener("abort", onAbort, { once: true });
    if (abortSignal?.aborted) {
      onAbort();
    }
    acquired.resolve();
    return acquisition.promise.finally(() => abortSignal?.removeEventListener("abort", onAbort));
  });
  const cleanup = vi.fn(async (_reason: string) => {});
  hoisted.createOpenClawCodingToolsMock.mockImplementation((options) => {
    options?.registerRunCleanup?.(cleanup);
    return [createStubTool("read")];
  });
  const outcome = runAttempt({
    sessionKey: "agent:main:lsp-acquisition-timeout",
    attemptOverrides: { abortSignal: controller.signal, disableTools: false },
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  try {
    await awaitGateBeforeSettlement(
      acquired.promise,
      outcome,
      "Attempt completed before LSP acquisition",
    );
    controller.abort(reason);
    const error = await outcome;
    expect(cleanup).toHaveBeenCalledExactlyOnceWith("timeout");
    expect(error).toBeInstanceOf(AgentRunTerminalOutcomeError);
    expect(error).toMatchObject({ cause: reason, terminalOutcome: { status: "timeout" } });
    expect(hoisted.createAgentSessionMock).not.toHaveBeenCalled();
  } finally {
    acquisition.reject(reason);
    await outcome;
  }
});
