import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { createTypingCallbacks } from "../../channels/typing.js";
import {
  resolveSessionTranscriptReadFence,
  runWithSessionTranscriptReadFence,
} from "../../config/sessions/session-transcript-read-fence.js";
import { decideTurnGrant } from "../../gateway/operator-admission.js";
import { OperatorRefusalError } from "../../gateway/operator-refusal.js";
import { GatewayOperatorAccessUnavailableError } from "../../infra/operator-authority-error.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import {
  claimSessionControllerInput,
  releaseSessionControllerClaim,
} from "../../sessions/session-controller.mailbox.js";
import { getReplyPayloadMetadata, setReplyPayloadMetadata } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import { createAccounting, createSettledExecution } from "./followup-delivery.test-helpers.js";
import type { FollowupExecutionResult } from "./followup-turn-execution.js";
import type { FollowupRun } from "./queue.js";
import { createQueueTestRun } from "./queue.test-helpers.js";
import type { QueuedFollowupReplyBatch } from "./queue/types.js";
import type {
  AdmittedFollowupTurn,
  FollowupRunnerParams,
  PrepareReplyAgentTurnParams,
} from "./reply-turn-admission.types.js";

const state = vi.hoisted(() => ({
  account: vi.fn(),
  admit: vi.fn(),
  bindTyping: vi.fn(),
  completeLifecycle: vi.fn(),
  completedSourceDelivery: false,
  deliver: vi.fn(),
  execute: vi.fn(),
  recordFailure: vi.fn(),
  resolveDecision: vi.fn(),
  withCompletion: undefined as
    | undefined
    | ((params: unknown, consume: (completion: unknown) => Promise<unknown>) => Promise<unknown>),
  route: vi.fn(),
}));

vi.mock("../../agents/embedded-agent-runner/delivery-evidence.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../agents/embedded-agent-runner/delivery-evidence.js")
  >()),
  hasCompletedSourceReplyDeliveryEvidence: () => state.completedSourceDelivery,
}));

vi.mock("./agent-runner-result-accounting.js", () => ({
  accountFollowupTurn: (...args: unknown[]) => state.account(...args),
}));

vi.mock("./reply-agent-turn-preparation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./reply-agent-turn-preparation.js")>()),
  prepareReplyAgentTurn: (...args: unknown[]) => state.admit(...args),
}));

// mock-isolation: Presentation tests use synthetic operations; real owner admission is

vi.mock("./reply-turn-admission-lifecycle.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./reply-turn-admission-lifecycle.js")>()),
  runWithReplyOperationLifecycleAdmission: async (
    _operation: unknown,
    run: () => Promise<unknown>,
  ) => await run(),
}));

vi.mock("./followup-turn-execution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./followup-turn-execution.js")>()),
  executeFollowupTurn: (...args: unknown[]) => state.execute(...args),
}));

vi.mock("./followup-delivery.js", () => ({
  deliverFollowupDecision: (...args: unknown[]) => state.deliver(...args),
  resolveFollowupDeliveryDecision: (...args: unknown[]) => state.resolveDecision(...args),
}));

vi.mock("./queue.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./queue.js")>()),
  completeFollowupRunLifecycle: (...args: unknown[]) => state.completeLifecycle(...args),
}));

vi.mock("../../runtime.js", () => ({ defaultRuntime: { error: vi.fn() } }));
vi.mock("../../sessions/session-run-error.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-run-error.js")>()),
  recordGatewaySessionRunFailure: state.recordFailure,
}));

vi.mock("./agent-runner-completion.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./agent-runner-completion.js")>();
  return {
    ...actual,
    withAgentTurnCompletion: (
      params: Parameters<typeof actual.withAgentTurnCompletion>[0],
      consume: Parameters<typeof actual.withAgentTurnCompletion>[1],
    ) =>
      state.withCompletion
        ? state.withCompletion(params, consume as (completion: unknown) => Promise<unknown>)
        : actual.withAgentTurnCompletion(params, consume),
  };
});

vi.mock("./route-reply.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./route-reply.js")>()),
  routeReply: (...args: unknown[]) => state.route(...args),
}));

vi.mock("./reply-run-typing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./reply-run-typing.js")>()),
  bindReplyOperationTyping: (...args: unknown[]) => state.bindTyping(...args),
}));

const { createFollowupRunner } = await import("./followup-runner.js");
let turn: ReturnType<typeof createTurn>;

function createRunner(overrides: Partial<Parameters<typeof createFollowupRunner>[0]> = {}) {
  return createFollowupRunner({
    typingMode: "never",
    defaultModel: "claude",
    ...overrides,
  });
}

function admitTurn(admitted: ReturnType<typeof createTurn>, execution = createExecution()) {
  state.admit.mockResolvedValue({ kind: "admitted", turn: admitted });
  state.execute.mockResolvedValue(execution);
}

function attachSource(source: ReturnType<typeof createTurn>) {
  const deliver = vi.fn(async () => {});
  source.queued.queuedFollowupReplyDisposition = { kind: "deliver", deliver };
  return deliver;
}

function createTurn(
  order: string[] = [],
  result: AdmittedFollowupTurn["operation"]["result"] = null,
) {
  const operation = {
    result,
    complete: vi.fn(() => order.push("operation-complete")),
    fail: vi.fn(() => order.push("operation-failed")),
  };
  return {
    runId: "run-1",
    queued: createQueueTestRun(
      { prompt: "queued prompt", enqueuedAt: 1 },
      { sessionId: "session", sessionKey: "main", provider: "anthropic", model: "claude" },
    ),
    operation,
    config: {},
    session: {
      kind: "session",
      key: "main",
      current: () => undefined,
      publish: vi.fn(),
    },
    sendPolicy: "allow",
    preflightCompactionApplied: false,
  } as unknown as AdmittedFollowupTurn & { operation: typeof operation };
}

function createExecution(
  kind: "settled" | "rejected" = "settled",
  order: string[] = [],
): FollowupExecutionResult {
  return {
    commentaryPayloadsEnabled: false,
    execution: {
      runId: "run-1",
      outcome:
        kind === "rejected"
          ? { kind, payload: { text: "failed" } }
          : {
              kind,
              status: "ok",
              result: { payloads: [], meta: { durationMs: 0 } },
              resolved: { provider: "anthropic", model: "claude" },
              fallback: { exhausted: false, attempts: [] },
              autoCompactionCount: 0,
            },
    },
    runStartedAt: 1,
    sessionCtx: {},
    pendingToolTasks: new Set(),
    progress: {
      drain: vi.fn(async () => {
        order.push("progress-drained");
      }),
    },
  } as FollowupExecutionResult;
}

beforeEach(() => {
  vi.clearAllMocks();
  turn = createTurn();
  admitTurn(turn);
  state.completedSourceDelivery = false;
  state.account.mockResolvedValue(undefined);
  state.resolveDecision.mockReturnValue({ kind: "suppress", reason: "silent" });
  state.deliver.mockResolvedValue({ kind: "completed", payloads: [] });
});

describe("createFollowupRunner", () => {
  it("retires the previous reply when the selected input loses access before execution", async () => {
    const queued = turn.queued;
    const claim = await claimSessionControllerInput(queued);
    const superseded = vi.fn();
    claim.mailbox.replyTakeovers = new Set([superseded]);
    const cancellation = new AbortController();
    queued.operatorAuthority = createTestOperatorAuthority({
      profileId: "queued-operator",
      scopes: ["operator.write"],
      signal: cancellation.signal,
    });
    cancellation.abort(
      new OperatorRefusalError("access-ended", { action: "run your queued request" }),
    );
    try {
      await createRunner({ sessionKey: "main" })(queued);
      expect(state.admit).not.toHaveBeenCalled();
      expect(state.execute).not.toHaveBeenCalled();
      expect(state.completeLifecycle).toHaveBeenCalledOnce();
      expect(claim.retryBeforeExecution).toBe(false);
    } finally {
      releaseSessionControllerClaim(claim);
      await claim.settlement.promise;
    }
    expect(superseded).toHaveBeenCalledOnce();
  });

  it.each(["required", "optional"] as const)(
    "settles queued empty output according to %s",
    async (expectation) => {
      const { resolveFollowupDeliveryDecision } =
        await vi.importActual<typeof import("./followup-delivery.js")>("./followup-delivery.js");
      turn.queued.run.terminalReplyExpectation = expectation;
      turn.queued.originatingChannel = turn.queued.run.messageProvider = "slack";
      turn.operation.fail.mockImplementation(() => {
        Object.assign(turn.operation, { result: { kind: "failed", code: "run_failed" } });
        return 0;
      });
      state.execute.mockResolvedValueOnce({
        ...createExecution(),
        execution: createSettledExecution(),
      });
      state.account.mockResolvedValueOnce({
        ...createAccounting(),
        scheduleContinuation: async () => {},
      });
      state.resolveDecision.mockImplementationOnce(resolveFollowupDeliveryDecision);
      const onQueuedFollowupSettled = vi.fn();
      await createRunner({ opts: { onQueuedFollowupSettled } })(turn.queued);
      const required = expectation === "required";
      expect(turn.operation.fail).toHaveBeenCalledTimes(required ? 1 : 0);
      expect(state.deliver.mock.calls[0]?.[0].decision).toMatchObject(
        required ? { kind: "deliver", payloads: [{ isError: true }] } : { kind: "suppress" },
      );
      expect(onQueuedFollowupSettled).toHaveBeenCalledExactlyOnceWith(
        required ? "failed" : "completed",
        false,
      );
    },
  );

  it.each([false, true])(
    "counts a notice as visible but not terminal (answer: %s)",
    async (answer) => {
      const onQueuedFollowupSettled = vi.fn();
      const onObservedReplyDelivery = vi.fn();
      state.execute.mockImplementationOnce(async ({ onCompactionNoticePayload }) => {
        await onCompactionNoticePayload({ text: "Compacting" });
        return createExecution("settled");
      });
      state.deliver
        .mockImplementationOnce(async ({ onObservedReplyDelivery: observe }) => {
          await observe(false);
          return { kind: "completed", payloads: [] };
        })
        .mockImplementationOnce(async ({ onObservedReplyDelivery: observe }) => {
          if (answer) {
            await observe(true);
          }
          return { kind: "completed", payloads: [] };
        });
      await createRunner({ opts: { onObservedReplyDelivery, onQueuedFollowupSettled } })(
        turn.queued,
      );
      expect(onObservedReplyDelivery).toHaveBeenCalledTimes(answer ? 1 : 0);
      expect(onQueuedFollowupSettled).toHaveBeenCalledExactlyOnceWith("completed", answer);
    },
  );

  it.each([
    { kind: "pending", failed: false, visible: false },
    { kind: "pending", failed: true, visible: false },
    { kind: "source-retry", failed: false, visible: false },
    { kind: "source-retry", failed: true, visible: false },
    { kind: "completed", failed: false, visible: false },
    { kind: "completed", failed: false, visible: true },
  ] as const)(
    "settles delivery correlations ($kind, failed=$failed, visible=$visible)",
    async ({ kind, failed, visible }) => {
      const end = vi.fn();
      const onObservedReplyDelivery = vi.fn(async () => {});
      turn.queued.deliveryCorrelations = [{ begin: () => end }];
      state.completedSourceDelivery = visible;
      state.execute.mockResolvedValue(createExecution(failed ? "rejected" : "settled"));
      state.deliver.mockResolvedValue({ kind, payloads: [] });
      const onQueuedFollowupSettled = vi.fn();
      await createRunner({ opts: { onObservedReplyDelivery, onQueuedFollowupSettled } })(
        turn.queued,
      );
      expect(onQueuedFollowupSettled).toHaveBeenCalledExactlyOnceWith(
        failed ? "failed" : "completed",
        visible,
      );
      expect(onObservedReplyDelivery).toHaveBeenCalledTimes(visible ? 1 : 0);
      expect(end).toHaveBeenCalledExactlyOnceWith(
        kind === "source-retry" && !failed
          ? undefined
          : {
              visibleReplySent: visible,
              failed,
              completed: !failed,
              ...(kind === "pending" ? { transportPending: true } : {}),
            },
      );
    },
  );

  it("shows typing for the queued turn after the source dispatch stopped its callbacks", async () => {
    vi.useFakeTimers();
    try {
      const start = vi.fn(async () => {});
      const callbacks = createTypingCallbacks({ start, onStartError: () => {} });
      callbacks.onIdle?.();
      state.execute.mockImplementationOnce(
        async ({ defaults }: { defaults: FollowupRunnerParams }) => {
          await defaults.typing.startTypingLoop();
          return createExecution();
        },
      );
      await createRunner({
        opts: { onReplyStart: callbacks.onReplyStart, onTypingCleanup: callbacks.onCleanup },
      })(turn.queued);
      expect(start).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(start).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<{
    scenario: string;
    sendPolicy?: AdmittedFollowupTurn["sendPolicy"];
    eventKind?: FollowupRun["currentInboundEventKind"];
    terminalReplyExpectation?: FollowupRun["run"]["terminalReplyExpectation"];
    expectTyping: boolean;
  }>([
    { scenario: "permitted reply", expectTyping: true },
    { scenario: "denied send", sendPolicy: "deny", expectTyping: false },
    { scenario: "room event", eventKind: "room_event", expectTyping: false },
    {
      scenario: "optional terminal reply",
      terminalReplyExpectation: "optional",
      expectTyping: false,
    },
    {
      scenario: "required terminal reply",
      terminalReplyExpectation: "required",
      expectTyping: true,
    },
  ])("controls admission typing for $scenario", async (scenario) => {
    const admitted = createTurn();
    admitted.sendPolicy = scenario.sendPolicy ?? admitted.sendPolicy;
    if (scenario.eventKind !== undefined) {
      admitted.queued.currentInboundEventKind = scenario.eventKind;
    }
    const progressRequiresReply = scenario.terminalReplyExpectation !== undefined;
    if (progressRequiresReply) {
      admitted.queued.run.terminalReplyExpectation = scenario.terminalReplyExpectation;
    }
    const onReplyStart = vi.fn(async () => {});
    state.admit.mockImplementationOnce(
      async ({ defaults, signalRunStart }: PrepareReplyAgentTurnParams<undefined>) => {
        await signalRunStart?.(admitted);
        expect(state.bindTyping).toHaveBeenCalledExactlyOnceWith(
          admitted.operation,
          defaults.typing,
        );
        expect(onReplyStart).toHaveBeenCalledTimes(scenario.expectTyping ? 1 : 0);
        return { kind: "admitted", turn: admitted };
      },
    );
    await createRunner({
      typingMode: "instant",
      opts: { progressRequiresReply, onReplyStart },
    })(admitted.queued);
    expect(state.execute).toHaveBeenCalledOnce();
  });

  it("stops typing before the reply operation completes", async () => {
    const order: string[] = [];
    const admitted = createTurn(order);
    admitTurn(admitted);
    state.execute.mockImplementationOnce(
      async ({ defaults }: { defaults: FollowupRunnerParams }) => {
        await defaults.typing.startTypingLoop();
        return createExecution("settled", order);
      },
    );
    await createRunner({
      typingMode: "instant",
      opts: {
        onReplyStart: async () => {},
        onTypingCleanup: () => order.push("typing-stopped"),
      },
    })(admitted.queued);
    expect(order).toContain("typing-stopped");
    expect(order).toContain("operation-complete");
    expect(order.indexOf("typing-stopped")).toBeLessThan(order.indexOf("operation-complete"));
  });

  it("stops typing even when settlement throws", async () => {
    const order: string[] = [];
    const admitted = createTurn(order);
    admitTurn(admitted);
    state.execute.mockImplementationOnce(
      async ({ defaults }: { defaults: FollowupRunnerParams }) => {
        await defaults.typing.startTypingLoop();
        return createExecution("settled", order);
      },
    );
    const failure = new Error("settlement failed");
    state.completeLifecycle.mockImplementationOnce(() => {
      throw failure;
    });
    await expect(
      createRunner({
        typingMode: "instant",
        opts: {
          onReplyStart: async () => {},
          onTypingCleanup: () => order.push("typing-stopped"),
        },
      })(admitted.queued),
    ).rejects.toBe(failure);
    expect(order).toContain("typing-stopped");
  });

  it("reads the current transcript without borrowing the interrupted turn's admission fence", async () => {
    const admission = {
      agentId: "agent",
      sessionId: "session",
      sessionKey: "main",
      storePath: "/tmp/store",
      generation: "generation",
      entryId: "interrupted-user-message",
      rawSeq: 1,
      effectiveParentId: null,
      activeMessagePosition: 1,
      logicalTurnId: "interrupted-turn",
      role: "user" as const,
    };
    state.admit.mockImplementation(async () => {
      expect(resolveSessionTranscriptReadFence(admission)).toBeUndefined();
      return { kind: "admitted", turn };
    });
    state.execute.mockImplementation(async () => {
      await Promise.resolve();
      expect(resolveSessionTranscriptReadFence(admission)).toBeUndefined();
      return createExecution();
    });
    await runWithSessionTranscriptReadFence(admission, async () => {
      await createRunner()(turn.queued);
      expect(resolveSessionTranscriptReadFence(admission)).toBe(admission);
    });
  });

  it.each(["recovery", "silent", "send-policy"] as const)(
    "settles the queued source exactly once for %s",
    async (reason) => {
      const deliver = attachSource(turn);
      if (reason === "recovery") {
        state.resolveDecision.mockReturnValue({
          kind: "retry-source-delivery",
          run: turn.queued,
          finalTextLength: 300,
          resolved: { provider: "anthropic", model: "claude" },
        });
        state.deliver.mockResolvedValue({ kind: "source-retry" });
      } else {
        state.resolveDecision.mockReturnValue({ kind: "suppress", reason });
      }
      await createRunner()(turn.queued);
      expect(deliver).toHaveBeenCalledExactlyOnceWith({
        kind: "queued-followup",
        runId: turn.runId,
        originatingChannel: undefined,
        payloads: [],
        completion: {
          kind: "completed",
          ...(reason === "silent" ? { allowCanvasOnly: true } : {}),
        },
      });
    },
  );

  it.each(["timeout", "user", "restart"] as const)(
    "preserves %s classification when the queue owns completion",
    async (reason) => {
      const deliver = attachSource(turn);
      const execution = createExecution();
      if (reason === "timeout" && execution.execution.outcome.kind === "settled") {
        execution.execution.outcome = {
          ...execution.execution.outcome,
          status: "failed",
          terminalFailurePayload: { text: "Provider timed out", isError: true },
          result: {
            payloads: [],
            meta: {
              durationMs: 1000,
              timeoutPhase: "provider",
              stopReason: "timeout",
              aborted: true,
              providerStarted: true,
            },
          },
        };
      } else if (reason !== "timeout") {
        execution.execution.outcome = { kind: "aborted", reason };
      }
      admitTurn(turn, execution);

      await createRunner()(turn.queued);

      expect(deliver).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          completion:
            reason === "timeout"
              ? {
                  kind: "failed",
                  error: "Provider timed out",
                  stopReason: "timeout",
                  errorKind: "timeout",
                }
              : { kind: "aborted", stopReason: reason === "user" ? "aborted" : reason },
        }),
      );
    },
  );

  it("retains its Gateway and drops caller authority through the delivery retry handoff", async () => {
    const resolveGatewayContext = () => undefined;
    const otherGatewayContext = () => undefined;
    const staleAuthority = vi.fn();
    const observed: unknown[] = [];
    let retry: ((queued: FollowupRun) => Promise<void>) | undefined;
    state.admit.mockImplementation(async () => {
      const scope = getPluginRuntimeGatewayRequestScope();
      observed.push({
        resolver: scope?.resolveGatewayContext,
        authority: scope?.assertNodeExecutionCurrent,
      });
      return { kind: "admitted", turn };
    });
    state.execute.mockResolvedValue(createExecution("rejected"));
    state.deliver
      .mockResolvedValue({ kind: "completed", payloads: [] })
      .mockImplementationOnce(
        async (
          params: Parameters<typeof import("./followup-delivery.js").deliverFollowupDecision>[0],
        ) => {
          retry = params.runFollowup;
          return { kind: "source-retry" };
        },
      );
    const run = createRunner({ resolveGatewayContext, typingMode: "instant" });
    await withPluginRuntimeGatewayRequestScope(
      {
        resolveGatewayContext: otherGatewayContext,
        assertNodeExecutionCurrent: staleAuthority,
        isWebchatConnect: () => false,
      },
      async () => {
        await run(turn.queued);
        if (!retry) {
          throw new Error("expected delivery retry callback");
        }
        await retry(turn.queued);
      },
    );
    expect(observed).toEqual([
      { resolver: resolveGatewayContext, authority: undefined },
      { resolver: resolveGatewayContext, authority: undefined },
    ]);
    expect(state.execute).toHaveBeenCalledTimes(2);
  });

  it.each(["already-aborted", "unowned skip", "owned skip"] as const)(
    "settles terminal input without execution (%s)",
    async (kind) => {
      const end = vi.fn();
      turn.queued.deliveryCorrelations = [{ begin: () => end }];
      if (kind === "already-aborted") {
        turn.queued.abortSignal = AbortSignal.abort();
      } else {
        state.admit.mockResolvedValue({
          kind: "skipped",
          reason: "lifecycle-invalidated",
          ...(kind === "owned skip" ? { operation: turn.operation } : {}),
        });
      }
      await createRunner({ typingMode: "instant" })(turn.queued);
      if (kind === "already-aborted") {
        expect(state.admit).not.toHaveBeenCalled();
      }
      expect(state.execute).not.toHaveBeenCalled();
      expect(turn.operation.complete).toHaveBeenCalledTimes(kind === "owned skip" ? 1 : 0);
      expect(end).toHaveBeenCalledExactlyOnceWith({
        visibleReplySent: false,
        failed: true,
        completed: false,
      });
    },
  );

  it.each([
    "unrecorded authority",
    "unrecorded failure",
    "user abort",
    "progress failure",
  ] as const)(
    "settles %s without replay and preserves its visible classification",
    async (phase) => {
      const unrecorded = phase.startsWith("unrecorded");
      const admitted = !unrecorded;
      const failure =
        phase === "unrecorded authority"
          ? new GatewayOperatorAccessUnavailableError()
          : new Error(phase);
      if (phase === "user abort") {
        turn = createTurn([], { kind: "aborted", code: "aborted_by_user" });
      }
      const deliver = attachSource(turn);
      if (unrecorded) {
        const authority = {
          canonicalIdentity: null,
          profileId: "guest",
          scopes: ["operator.write"],
          grant: decideTurnGrant(["operator.write"]),
        };
        turn.queued.operatorAuthority = { ...authority, signal: new AbortController().signal };
      }
      const refuse = async () => {
        throw failure;
      };
      if (!admitted) {
        state.admit.mockImplementationOnce(refuse);
      } else {
        const execution = createExecution();
        admitTurn(turn, execution);
        if (phase === "progress failure") {
          execution.progress.drain = refuse;
        } else {
          state.execute.mockImplementationOnce(refuse);
        }
      }
      if (unrecorded) {
        await expect(createRunner()(turn.queued)).rejects.toBe(failure);
        expect(state.execute).not.toHaveBeenCalled();
        expect(deliver).not.toHaveBeenCalled();
        expect(state.completeLifecycle).not.toHaveBeenCalled();
        expect(turn.queued.operatorAuthority?.signal?.aborted).toBe(false);
        return;
      }
      await expect(createRunner()(turn.queued)).resolves.toBeUndefined();
      expect(state.execute).toHaveBeenCalledTimes(admitted ? 1 : 0);
      expect(turn.operation.fail.mock.calls).toEqual(
        admitted && phase !== "user abort" ? [["run_failed", failure]] : [],
      );
      expect(deliver).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          completion:
            phase === "user abort"
              ? { kind: "aborted", stopReason: "aborted" }
              : {
                  kind: "failed",
                  error: failure.message,
                },
          payloads: [],
        }),
      );
      expect(state.completeLifecycle).toHaveBeenCalledWith(turn.queued);
    },
  );

  it.each([
    { sendPolicy: "allow", silent: false, send: true },
    { sendPolicy: "deny", silent: false, send: false },
    { sendPolicy: "allow", silent: true, send: false },
  ] as const)(
    "records a queued refusal and respects channel delivery (policy $sendPolicy, silent $silent)",
    async ({ sendPolicy, silent, send }) => {
      if (silent) {
        turn.queued.run.sessionEventOrigin = { deliver: false };
      }
      const refusal = new OperatorRefusalError("role-denies", {
        action: "run your queued request",
      });
      Object.assign(turn.queued, {
        originatingChannel: "telegram",
        originatingTo: "telegram:1234",
        originatingAccountId: "default",
        readAdmissionConfig: () => ({ session: { sendPolicy: { default: sendPolicy } } }),
      });
      state.admit.mockRejectedValueOnce(refusal);
      state.route.mockResolvedValue({ ok: true, delivered: true });
      await createRunner({ sessionKey: "main" })(turn.queued);
      expect(state.execute).not.toHaveBeenCalled();
      expect(state.recordFailure).toHaveBeenCalledWith(
        expect.objectContaining({ notice: refusal.message, summaryAsTitle: true }),
      );
      expect(state.route.mock.calls).toEqual(
        send
          ? [
              [
                expect.objectContaining({
                  payload: { text: refusal.message, isError: true },
                  channel: "telegram",
                  to: "telegram:1234",
                  accountId: "default",
                  mirror: false,
                }),
              ],
            ]
          : [],
      );
      expect(state.completeLifecycle).toHaveBeenCalledWith(turn.queued);
    },
  );

  it.each(["planFollowup", "goalContinuation"] as const)(
    "names a withheld automatic %s instead of a failed reply",
    async (successor) => {
      Object.assign(turn.queued, {
        messageId: "plan:session:source-run",
        [successor]: { sessionId: "session" },
      });
      const deliver = attachSource(turn);
      state.admit.mockRejectedValueOnce(new OperatorRefusalError("sign-in-ended"));
      await createRunner({ sessionKey: "main" })(turn.queued);
      const notice =
        "OpenClaw did not continue this work automatically. The sign-in it was started with is no longer valid. Reconnect to the Gateway, then send your message again.";
      expect(state.execute).not.toHaveBeenCalled();
      expect(state.recordFailure).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ runId: "plan:session:source-run", notice, summaryAsTitle: true }),
      );
      expect(deliver).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          runId: "plan:session:source-run",
          completion: expect.objectContaining({ kind: "failed", notice }),
        }),
      );
    },
  );

  it("holds the reply operation through progress drain, accounting, and delivery", async () => {
    const order: string[] = [];
    turn = createTurn(order);
    const execution = createExecution("rejected", order);
    const sourceDelivery = vi.fn(async () => {
      order.push("completion");
    });
    const presentationGate = createDeferred();
    const presentationStarted = createDeferred();
    const endCorrelation = vi.fn();
    turn.queued.deliveryCorrelations = [{ begin: () => endCorrelation }];
    let presentation: Promise<void> | undefined;
    turn.queued.queuedFollowupReplyDisposition = { kind: "deliver", deliver: sourceDelivery };
    const decision = {
      kind: "deliver" as const,
      payloads: [{ text: "done\nUsage: 1.3k total" } satisfies ReplyPayload],
    };
    admitTurn(turn, execution);
    state.account.mockImplementation(async () => {
      order.push("accounted");
      return {
        payloadArray: [{ text: "raw accounting reply" }],
        scheduleContinuation: async () => {},
      };
    });
    state.resolveDecision.mockImplementation(() => {
      order.push("decision");
      return decision;
    });
    state.deliver.mockImplementation(async () => {
      order.push("delivered");
      return { kind: "completed", payloads: decision.payloads };
    });
    state.completeLifecycle.mockImplementation(() => order.push("lifecycle-complete"));

    const run = createRunner({
      typingMode: "instant",
      opts: {
        onQueuedFollowupSettled: (outcome) => {
          presentation = (async () => {
            order.push(`presentation-settling:${outcome}`);
            presentationStarted.resolve();
            await presentationGate.promise;
            order.push("presentation-settled");
          })();
          return presentation;
        },
      },
    })(turn.queued);

    const settledRun = Promise.allSettled([run]);
    try {
      await Promise.race([presentationStarted.promise, run]);
      expect(order).toContain("presentation-settling:failed");
      expect(state.completeLifecycle).not.toHaveBeenCalled();
      expect(turn.operation.complete).not.toHaveBeenCalled();
      expect(endCorrelation).not.toHaveBeenCalled();
    } finally {
      presentationGate.resolve();
      await settledRun;
      await presentation;
    }
    await run;

    expect(endCorrelation).toHaveBeenCalledExactlyOnceWith(undefined);

    expect(order).toEqual([
      "progress-drained",
      "accounted",
      "decision",
      "delivered",
      "completion",
      "presentation-settling:failed",
      "presentation-settled",
      "lifecycle-complete",
      "operation-complete",
    ]);
    expect(sourceDelivery).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ payloads: decision.payloads }),
    );
  });

  it.each([
    { name: "commits", fails: false },
    { name: "fails to settle", fails: true },
  ])(
    "arms continuation only after the terminal completion commits (completion $name)",
    async ({ fails }) => {
      const order: string[] = [];
      state.withCompletion = async (_params, consume) =>
        consume({
          current: () => turn.session.current(),
          refresh: async () => turn.session.current(),
          patch: () => undefined,
          complete: async () => {
            order.push("completion-committed");
            if (fails) {
              throw new Error("terminal accounting failed to settle");
            }
            return turn.session.current();
          },
        });
      state.admit.mockResolvedValue({ kind: "admitted", turn });
      state.execute.mockResolvedValue(createExecution());
      state.account.mockResolvedValue({
        scheduleContinuation: async () => {
          order.push("continuation-scheduled");
        },
      });
      state.resolveDecision.mockResolvedValue({ kind: "suppress", reason: "silent" });
      state.deliver.mockResolvedValue({ kind: "completed", payloads: [] });
      try {
        await createFollowupRunner({
          typingMode: "never",
          defaultModel: "claude",
        })(turn.queued);
      } finally {
        state.withCompletion = undefined;
      }

      expect(order).toEqual(
        fails ? ["completion-committed"] : ["completion-committed", "continuation-scheduled"],
      );
    },
  );

  it.each(["delivered", "filtered", "delivery-failed", "completion-failed"])(
    "closes queued continuation adoption after its delivery owner settles (%s)",
    async (outcome) => {
      let continuationOpen = true;
      let openAtCleanup: boolean | undefined;
      const adoptionResults: Array<boolean | undefined> = [];
      const adopt = vi.fn(() => continuationOpen);
      const statusPayload = setReplyPayloadMetadata(
        { text: "The worker is continuing." },
        {
          continuationStatus: true,
          progressContinuation: {
            adopt,
            close: () => {
              continuationOpen = false;
            },
          },
        },
      );
      const decision = { kind: "deliver", payloads: [statusPayload] };
      const draft = { push: () => undefined, retire: () => undefined };
      const failure = new Error("terminal delivery failed");
      const deliver = vi.fn(async (batch: QueuedFollowupReplyBatch) => {
        for (const payload of batch.payloads) {
          adoptionResults.push(
            getReplyPayloadMetadata(payload)?.progressContinuation?.adopt(draft),
          );
        }
        if (outcome === "completion-failed") {
          throw new Error("completion failed after adoption");
        }
      });
      turn.queued.queuedFollowupReplyDisposition = { kind: "deliver", deliver };
      state.resolveDecision.mockResolvedValue(decision);
      state.deliver.mockImplementation(async () => {
        if (outcome === "delivery-failed") {
          throw failure;
        }
        return {
          kind: "completed",
          payloads: outcome === "filtered" ? [] : decision.payloads,
        };
      });

      await createRunner({
        opts: {
          onQueuedFollowupSettled: async () => {
            openAtCleanup = continuationOpen;
          },
        },
      })(turn.queued);

      expect(adopt()).toBe(false);
      expect(openAtCleanup).toBe(true);
      expect(adoptionResults).toEqual(
        outcome === "delivered" || outcome === "completion-failed" ? [true] : [],
      );
      if (outcome === "delivery-failed") {
        expect(state.execute).toHaveBeenCalledOnce();
        expect(turn.operation.fail).toHaveBeenCalledWith("run_failed", failure);
        expect(deliver).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            completion: { kind: "failed", error: failure.message },
            payloads: [],
          }),
        );
      }
    },
  );
});
