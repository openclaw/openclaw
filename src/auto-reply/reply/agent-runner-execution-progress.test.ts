import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  hasPendingOrdinaryExecResult,
  waitForExecScope,
} from "../../agents/bash-process-registry.js";
import { createExecTool } from "../../agents/bash-tools.exec-run.js";
import { fullGatewayExec, nodeCommand } from "../../agents/bash-tools.lifecycle.test-support.js";
import type { RunEmbeddedAgentInternalParams } from "../../agents/embedded-agent-runner/run/internal-params.js";
import { FailoverError } from "../../agents/failover-error.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { loadSessionEntryForAdmission } from "../../config/sessions/session-accessor.sqlite-entry-admission.js";
import { matchesSessionTranscriptAddress } from "../../config/sessions/transcript-store-identity.js";
import { registerChatAbortController } from "../../gateway/chat-abort.js";
import {
  captureCurrentExecRequestOwners,
  cancelExecRequestOwners,
  type ExecRequestOwner,
} from "../../infra/exec-request-context.js";
import {
  getDiagnosticSessionActivitySnapshot,
  markDiagnosticEmbeddedRunStarted,
  resetDiagnosticRunActivityForTest,
} from "../../logging/diagnostic-run-activity.js";
import { markDiagnosticModelStartedForTest } from "../../logging/diagnostic-run-activity.test-support.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import { getReplyOperationSessionTarget } from "../../sessions/session-controller.session-reader.js";
import { POSSIBLE_TOOL_SIDE_EFFECTS_NOTE } from "../../shared/assistant-error-format.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import type { PartialReplyPayload } from "../get-reply-options.types.js";
import type { GetReplyOptions } from "../types.js";
import {
  setupAgentRunnerExecutionTestState,
  getExecuteAgentTurnForTest,
  createMockTypingSignaler,
  expectRecordFields,
  expectNoMockCallWithFields,
  createMinimalRunAgentTurnParams,
  createFollowupRun,
} from "./agent-runner-execution.test-support.js";
import type { EmbeddedAgentParams } from "./agent-runner-execution.test-support.js";
import type { AgentTurnParams } from "./agent-runner-execution.types.js";

const sanitizerState = vi.hoisted(() => ({
  sanitizeUserFacingText: vi.fn(),
}));

vi.mock("../../agents/embedded-agent-helpers/sanitize-user-facing-text.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../agents/embedded-agent-helpers/sanitize-user-facing-text.js")
  >("../../agents/embedded-agent-helpers/sanitize-user-facing-text.js");
  sanitizerState.sanitizeUserFacingText.mockImplementation(actual.sanitizeUserFacingText);
  return {
    ...actual,
    sanitizeUserFacingText: (...args: Parameters<typeof actual.sanitizeUserFacingText>) =>
      sanitizerState.sanitizeUserFacingText(...args),
  };
});

const state = await setupAgentRunnerExecutionTestState();
const executeAgentTurn = await getExecuteAgentTurnForTest();
const emitAgentEvent = vi.mocked((await import("../../infra/agent-events.js")).emitAgentEvent);
const finalResult = () => ({ payloads: [{ text: "final" }], meta: {} });
type AgentEvent = Parameters<NonNullable<EmbeddedAgentParams["onAgentEvent"]>>[0];

async function sendEvents(params: EmbeddedAgentParams, events: AgentEvent[]) {
  for (const event of events) {
    await params.onAgentEvent?.(event);
  }
  return finalResult();
}

function mockEvents(events: AgentEvent[]) {
  state.runEmbeddedAgentMock.mockImplementationOnce((params: EmbeddedAgentParams) =>
    sendEvents(params, events),
  );
}

function toolStart(name: string, args: Record<string, unknown>, extra = {}): AgentEvent {
  return { stream: "tool", data: { name, phase: "start", args, ...extra } };
}

function itemStart(name: string, extra: Record<string, unknown>): AgentEvent {
  return { stream: "item", data: { name, phase: "start", status: "running", ...extra } };
}

function lifecycle(data: Record<string, unknown>): AgentEvent {
  return { stream: "lifecycle", data };
}

function terminalEventsForRun(runId: string) {
  return emitAgentEvent.mock.calls
    .map(([event]) => event)
    .filter(
      (event) =>
        event.runId === runId &&
        event.stream === "lifecycle" &&
        (event.data.phase === "end" || event.data.phase === "error"),
    );
}

function terminalData(runId: string, sessionKey?: string) {
  const events = terminalEventsForRun(runId);
  expect(events).toHaveLength(1);
  const event = expectDefined(events[0], "terminal event");
  if (sessionKey) {
    expectRecordFields(event, { sessionKey });
  }
  return event.data;
}

beforeEach(() => {
  sanitizerState.sanitizeUserFacingText.mockClear();
  resetDiagnosticRunActivityForTest();
});

async function executeTestTurn(
  params?: Parameters<typeof createMinimalRunAgentTurnParams>[0],
  overrides?: Partial<AgentTurnParams>,
) {
  return executeAgentTurn({ ...createMinimalRunAgentTurnParams(params), ...overrides });
}

function executeOptions(opts: GetReplyOptions) {
  return executeTestTurn({ opts }, { commandBody: "hello" });
}

describe("executeAgentTurn: lifecycle progress", () => {
  it("keeps operational agent events from resetting repeated request evidence", async () => {
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      const sessionId = params.sessionId ?? "session";
      const sessionKey = params.sessionKey ?? "main";
      markDiagnosticEmbeddedRunStarted({ sessionId, sessionKey, runId: params.runId });
      for (let attempt = 0; attempt < 2; attempt += 1) {
        markDiagnosticModelStartedForTest({
          sessionId,
          sessionKey,
          runId: params.runId,
          provider: "mock",
          model: "request-model",
          observationUnit: "request",
        });
      }
      expect(
        getDiagnosticSessionActivitySnapshot({ sessionId, sessionKey })
          .repeatedRequestNoProgressAgeMs,
      ).toBe(0);

      for (const event of [
        {
          stream: "item",
          data: { kind: "preamble", phase: "update", progressText: "Working" },
        },
        { stream: "tool", data: { phase: "start", name: "read", toolCallId: "call-1" } },
        {
          stream: "tool",
          data: { phase: "result", name: "read", toolCallId: "call-1", isError: false },
        },
        { stream: "item", data: { phase: "end", status: "completed", itemId: "item-1" } },
        { stream: "thinking", data: { delta: "internal" } },
        { stream: "custom.runtime", data: { status: "ready" } },
      ]) {
        await params.onAgentEvent?.(event);
      }
      expect(
        getDiagnosticSessionActivitySnapshot({ sessionId, sessionKey })
          .repeatedRequestNoProgressAgeMs,
      ).toBeGreaterThanOrEqual(0);
      return finalResult();
    });

    await executeTestTurn();
  });

  it("forwards suppression facts alongside the matching raw tool event", async () => {
    const onItemEvent = vi.fn();
    const onToolStart = vi.fn();
    mockEvents([
      itemStart("bash", {
        itemId: "cmd-1",
        toolCallId: "cmd-1",
        kind: "command",
        title: "Command",
        suppressChannelProgress: true,
      }),
      toolStart(
        "bash",
        { command: "pnpm test" },
        {
          itemId: "cmd-1",
          toolCallId: "cmd-1",
        },
      ),
    ]);

    const result = await executeTestTurn({
      opts: { onItemEvent, onToolStart } satisfies GetReplyOptions,
    });

    expect(result.kind).toBe("success");
    expect(onItemEvent).toHaveBeenCalledWith(
      expect.objectContaining({ itemId: "cmd-1", suppressChannelProgress: true }),
    );
    expect(onToolStart).toHaveBeenCalledWith({
      itemId: "cmd-1",
      toolCallId: "cmd-1",
      name: "bash",
      phase: "start",
      args: { command: "pnpm test" },
      detailMode: undefined,
    });
  });

  it("forwards quiet item facts while keeping hidden raw tool starts private", async () => {
    const onItemEvent = vi.fn();
    const onToolStart = vi.fn();
    mockEvents([
      toolStart("exec", { command: "pwd" }),
      itemStart("exec", {
        itemId: "tool:exec-1",
        kind: "tool",
        title: "exec pwd",
      }),
      toolStart("wait", { runId: "ordinary_wait" }),
      toolStart("wait", { runId: "cm_1" }, { hideFromChannelProgress: true }),
      itemStart("wait", {
        itemId: "tool:wait-1",
        kind: "tool",
        title: "wait",
        hideFromChannelProgress: true,
      }),
    ]);

    const result = await executeTestTurn({
      opts: { onItemEvent, onToolStart } satisfies GetReplyOptions,
    });

    expect(result.kind).toBe("success");
    expect(onToolStart).toHaveBeenCalledTimes(2);
    expect(onToolStart).toHaveBeenCalledWith(
      expect.objectContaining({ name: "exec", phase: "start" }),
    );
    expect(onToolStart).toHaveBeenCalledWith(
      expect.objectContaining({ name: "wait", phase: "start" }),
    );
    expect(onItemEvent).toHaveBeenCalledTimes(2);
    expect(onItemEvent).toHaveBeenCalledWith(
      expect.objectContaining({ name: "exec", phase: "start" }),
    );
    expect(onItemEvent).toHaveBeenCalledWith(
      expect.objectContaining({ name: "wait", hideFromChannelProgress: true }),
    );
  });

  it("fires tool-start progress before slow typing signals resolve for best-effort agent events", async () => {
    const onToolStart = vi.fn(async () => {});
    let releaseTyping: (() => void) | undefined;
    const typingSignals = createMockTypingSignaler();
    vi.mocked(typingSignals.signalToolStart).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releaseTyping = resolve;
        }),
    );
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      void params.onAgentEvent?.(toolStart("exec", { command: "echo hi" }));
      await Promise.resolve();
      await Promise.resolve();
      return finalResult();
    });

    const result = await executeTestTurn({
      opts: { onToolStart } satisfies GetReplyOptions,
      typingSignals,
    });

    try {
      expect(result.kind).toBe("success");
      expect(onToolStart).toHaveBeenCalledWith({
        itemId: undefined,
        toolCallId: undefined,
        name: "exec",
        phase: "start",
        args: { command: "echo hi" },
        detailMode: undefined,
      });
    } finally {
      releaseTyping?.();
      await Promise.resolve();
    }
  });
  it("starts presentation callbacks in source order while typing signals are slow", async () => {
    const callbackOrder: string[] = [];
    const record = (event: string) => () => {
      callbackOrder.push(event);
    };
    let releaseTyping: (() => void) | undefined;
    const typingPending = new Promise<void>((resolve) => {
      releaseTyping = resolve;
    });
    const typingSignals = createMockTypingSignaler();
    vi.mocked(typingSignals.signalMessageStart).mockReturnValue(typingPending);
    vi.mocked(typingSignals.signalTextDelta).mockReturnValue(typingPending);
    vi.mocked(typingSignals.signalReasoningDelta).mockReturnValue(typingPending);
    vi.mocked(typingSignals.signalToolStart).mockReturnValue(typingPending);

    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      void params.onAssistantMessageStart?.();
      void params.onPartialReply?.({ text: "answer before tool" });
      void params.onReasoningStream?.({ text: "reasoning before tool" });
      void params.onReasoningEnd?.();
      void params.onAgentEvent?.(toolStart("exec", { command: "echo hi" }));
      await Promise.resolve();
      await Promise.resolve();
      return finalResult();
    });

    const result = await executeTestTurn({
      opts: {
        preserveProgressCallbackStartOrder: true,
        onAssistantMessageStart: record("message-start"),
        onPartialReply: record("partial"),
        onReasoningStream: record("reasoning"),
        onReasoningEnd: record("reasoning-end"),
        onToolStart: record("tool"),
      } satisfies GetReplyOptions,
      typingSignals,
    });

    try {
      expect(result.kind).toBe("success");
      expect(callbackOrder).toEqual([
        "message-start",
        "partial",
        "reasoning",
        "reasoning-end",
        "tool",
      ]);
    } finally {
      releaseTyping?.();
      await Promise.resolve();
    }
  });

  it("keeps an answer preview behind tool notices waiting to enter delivery", async () => {
    const firstNotice = "First tool notice";
    const secondNotice = "Second tool notice";
    const answerPreview = "Answer preview";
    const firstNoticeWaiting = Promise.withResolvers<void>();
    const releaseFirstNotice = Promise.withResolvers<void>();
    const visible: string[] = [];
    let visibleWhileNoticeWasWaiting: string[] | undefined;
    const typingSignals = createMockTypingSignaler();
    vi.mocked(typingSignals.signalTextDelta).mockImplementation(async (text) => {
      if (text === firstNotice) {
        firstNoticeWaiting.resolve();
        await releaseFirstNotice.promise;
      }
    });

    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      const onToolResult = expectDefined(params.onToolResult, "tool result callback");
      const onPartialReply = expectDefined(params.onPartialReply, "partial reply callback");
      const notices = [onToolResult({ text: firstNotice }), onToolResult({ text: secondNotice })];
      await firstNoticeWaiting.promise;
      const preview = onPartialReply({ text: answerPreview });
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      visibleWhileNoticeWasWaiting = [...visible];
      releaseFirstNotice.resolve();
      await Promise.all([...notices, preview]);
      return finalResult();
    });

    const result = await executeTestTurn({
      typingSignals,
      opts: {
        preserveProgressCallbackStartOrder: true,
        onToolResult: ({ text }) => {
          visible.push(text ?? "");
        },
        onPartialReply: ({ text }) => {
          visible.push(text ?? "");
        },
      },
    });

    expect(result.kind).toBe("success");
    expect(visibleWhileNoticeWasWaiting).toEqual([]);
    expect(visible).toEqual([firstNotice, secondNotice, answerPreview]);
  });

  it("starts typing when a presentation callback throws inline", async () => {
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      await expect(params.onPartialReply?.({ text: "before failure" })).rejects.toThrow(
        "presentation failed",
      );
      return finalResult();
    });
    const typingSignals = createMockTypingSignaler();
    const result = await executeTestTurn({
      opts: {
        preserveProgressCallbackStartOrder: true,
        onPartialReply: () => {
          throw new Error("presentation failed");
        },
      },
      typingSignals,
    });

    expect(result.kind).toBe("success");
    expect(typingSignals.signalTextDelta).toHaveBeenCalledWith("before failure");
  });

  it("materializes sanitizer-empty partial text to undefined", async () => {
    let captured: PartialReplyPayload | undefined;
    const typingSignals = createMockTypingSignaler();
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      await params.onPartialReply?.({ text: "[tool calls omitted]" });
      return { payloads: [], meta: {} };
    });

    await executeTestTurn(
      {
        opts: {
          onPartialReply: (payload) => {
            captured = payload;
          },
        },
      },
      { typingSignals },
    );

    expect(captured).toBeDefined();
    expect(sanitizerState.sanitizeUserFacingText).not.toHaveBeenCalled();
    expect(captured?.text).toBeUndefined();
    expect(captured?.text).toBeUndefined();
    expect(sanitizerState.sanitizeUserFacingText).toHaveBeenCalledTimes(1);
    expect(typingSignals.signalTextDelta).toHaveBeenCalledWith("[tool calls omitted]");
  });

  it("leaves Codex app-server telemetry publication to the harness", async () => {
    mockEvents([
      {
        stream: "codex_app_server.guardian",
        sessionKey: "agent:main:subagent:codex-child",
        data: {
          phase: "blocked",
          message: "command requires approval",
        },
      },
    ]);

    const result = await executeOptions({ runId: "run-codex" });

    expect(result.kind).toBe("success");
    expectNoMockCallWithFields(emitAgentEvent, {
      runId: "run-codex",
      stream: "codex_app_server.guardian",
    });
  });

  it("publishes the timeout explanation and records failed dispatch through the lifecycle backstop", async () => {
    const onAgentRunTerminalOutcome = vi.fn();
    const timeoutText = "Request timed out before a response was generated. Please try again.";
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      await params.onAgentEvent?.(lifecycle({ phase: "start", startedAt: 1_000 }));
      return {
        payloads: [
          { text: "An earlier tool failed.", isError: true },
          { text: timeoutText, isError: true },
        ],
        meta: {
          error: { kind: "incomplete_turn", message: timeoutText, fallbackSafe: false },
          aborted: false,
          stopReason: "timeout",
          timeoutPhase: "provider",
          providerStarted: true,
          livenessState: "blocked",
          replayInvalid: false,
        },
      };
    });

    const result = await executeOptions({ runId: "run-timeout", onAgentRunTerminalOutcome });

    expect(result.kind).toBe("success");
    expect(onAgentRunTerminalOutcome).toHaveBeenCalledExactlyOnceWith("failed");
    const lifecycleData = terminalData("run-timeout", "main");
    expectRecordFields(lifecycleData, {
      phase: "error",
      error: timeoutText,
      startedAt: 1_000,
      aborted: false,
      stopReason: "timeout",
      timeoutPhase: "provider",
      providerStarted: true,
      livenessState: "blocked",
      replayInvalid: false,
    });
    expect(typeof lifecycleData.endedAt).toBe("number");
  });

  it.each([false, true])("keeps the settled refusal warning (deferred=%s)", async (deferred) => {
    const refusal =
      "The provider refused this request (category: reasoning_extraction). Revise the request and try again.";
    const settled = `${refusal} ${POSSIBLE_TOOL_SIDE_EFFECTS_NOTE}`;
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      await sendEvents(params, [
        lifecycle({ phase: "start" }),
        ...(deferred ? [lifecycle({ phase: "finishing", error: refusal })] : []),
      ]);
      return {
        payloads: [{ text: refusal, isError: true }],
        meta: {
          error: { kind: "incomplete_turn", message: settled, fallbackSafe: false },
          stopReason: "error",
        },
      };
    });
    await executeTestTurn({ opts: { runId: "run-settled-refusal" } });
    expectRecordFields(terminalData("run-settled-refusal"), { phase: "error", error: settled });
  });

  it("preserves the selected fallback without a lifecycle callback", async () => {
    const text = "No tool ran for that call. Check the request and try again.";
    const refusal =
      "The provider refused this request (category: reasoning_extraction). Revise the request and try again.";
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      await sendEvents(params, [lifecycle({ phase: "start" })]);
      return {
        payloads: [{ text, isError: true }],
        meta: {
          error: { kind: "incomplete_turn", message: refusal, fallbackSafe: false },
          stopReason: "error",
        },
      };
    });
    const result = await executeTestTurn({ opts: { runId: "run-selected-payload" } });
    expect(result).toMatchObject({ runResult: { payloads: [{ text, isError: true }] } });
    expectRecordFields(terminalData("run-selected-payload"), { phase: "error", error: text });
  });

  it("preserves explicit deferred guidance over distinct timeout metadata and payload errors", async () => {
    const deferredError = "Reconnect the selected provider, then try again.";
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      await sendEvents(params, [
        lifecycle({ phase: "start" }),
        lifecycle({ phase: "finishing", error: deferredError, livenessState: "blocked" }),
      ]);
      return {
        payloads: [{ text: "Rendered payload diagnostic.", isError: true }],
        meta: {
          error: { kind: "incomplete_turn", message: "Internal provider diagnostic." },
          stopReason: "timeout",
          timeoutPhase: "provider",
        },
      };
    });

    await executeTestTurn({ opts: { runId: "run-deferred-diagnostic" } });

    const terminalEvents = terminalEventsForRun("run-deferred-diagnostic");
    expect(terminalEvents).toHaveLength(1);
    const lifecycleEvent = expectDefined(terminalEvents[0], "terminal lifecycle event");
    expectRecordFields(lifecycleEvent.data, {
      phase: "error",
      error: deferredError,
    });
    expect(JSON.stringify(lifecycleEvent)).not.toContain("Internal provider diagnostic.");
    expect(JSON.stringify(lifecycleEvent)).not.toContain("Rendered payload diagnostic.");
  });

  it.each([
    { kind: "auth", suppress: false },
    { kind: "cleared", suppress: false },
    { kind: "unobserved-timeout", suppress: true },
    { kind: "thrown-billing", suppress: false },
    { kind: "thrown-shared-billing", suppress: false },
    { kind: "thrown-timeout", suppress: true },
  ] as const)(
    "preserves selected guidance with pending exec ($kind)",
    async ({ kind, suppress }) => {
      await withOpenClawTestState({ scenario: "minimal" }, async (fixture) => {
        const runId = "run-pending-guidance-" + kind;
        const requestedKey = "agent:main:pending-guidance-" + kind;
        const selector = resolveSessionStorePathCore(undefined, { agentId: "main" });
        await replaceSessionEntry(
          { agentId: "main", sessionKey: requestedKey, storePath: selector },
          { sessionId: "pending-guidance-" + kind, updatedAt: Date.now() },
        );
        const admitted = await loadSessionEntryForAdmission({
          agentId: "main",
          sessionKey: requestedKey,
          storePath: selector,
        });
        let storePath: string;
        let sessionKey: string;
        let sessionId: string;
        try {
          if (!("kind" in admitted.databaseClaim)) {
            throw new Error("Expected an actor-capable native admission");
          }
          storePath = admitted.databaseClaim.target.storePath;
          sessionKey = admitted.databaseClaim.target.target.canonicalKey;
          sessionId = expectDefined(admitted.entry, "native session").sessionId;
        } finally {
          await admitted.databaseClaim.release();
        }
        const registration = registerChatAbortController({
          runId,
          sessionId,
          sessionKey,
          agentId: "main",
          kind: "chat-send",
          timeoutMs: 60_000,
          target: captureSessionTarget({
            agentId: "main",
            sessionKey,
            incarnation: sessionId,
            storeScope: storePath,
            physicalStorePath: storePath,
          }),
        });
        if (!registration.registered) {
          throw new Error("Expected an admitted chat source");
        }
        const followupRun = createFollowupRun({
          agentId: "main",
          sessionKey,
          sessionId,
          workspaceDir: fixture.workspaceDir,
          agentDir: fixture.agentDir("main"),
          terminalReplyExpectation: "result-required",
          timeoutMs: 30_000,
        });
        followupRun.controllerInput = registration.entry.input;
        if (kind === "thrown-shared-billing") {
          followupRun.providerFailureAudience = "member";
        }
        const guidance =
          kind === "cleared"
            ? "Compaction failed. Use /compact and try again."
            : kind === "auth"
              ? "Reconnect the selected provider, then try again."
              : "The provider request timed out.";
        let owners: readonly ExecRequestOwner[] | undefined;
        try {
          state.runEmbeddedAgentMock.mockImplementationOnce(
            async (params: RunEmbeddedAgentInternalParams) => {
              await expectDefined(params.preparedRunAdmission, "model turn admission").admit(
                "gateway",
                params.runId,
              );
              const exec = createExecTool({
                ...fullGatewayExec,
                config: followupRun.run.config,
                agentId: "main",
                sessionKey,
                sessionId,
                runId,
                scopeKey: sessionKey,
                sessionStore: storePath,
                cwd: fixture.workspaceDir,
                allowBackground: true,
                notifyOnExit: true,
                notifyOnExitEmptySuccess: true,
              });
              const started = await exec.execute("pending-guidance-command", {
                command: nodeCommand("setInterval(() => {}, 1000)"),
                yieldMs: 10,
                timeoutSeconds: 30,
              });
              expect(started.details.status).toBe("running");
              owners = captureCurrentExecRequestOwners();
              const owner = expectDefined(owners?.[0], "ordinary exec owner");
              const operation = expectDefined(
                registration.entry.input.claim?.operation,
                "admitted operation",
              );
              const target = expectDefined(
                getReplyOperationSessionTarget(operation),
                "physical actor target",
              );
              expect(
                matchesSessionTranscriptAddress(owner.identity, {
                  agentId: "main",
                  sessionKey,
                  sessionId: operation.sessionId,
                  storePath: target.storePath,
                }),
                "exact pending source",
              ).toBe(true);
              expect(hasPendingOrdinaryExecResult(owner), "ordinary result remains owed").toBe(
                true,
              );
              if (
                kind === "thrown-billing" ||
                kind === "thrown-shared-billing" ||
                kind === "thrown-timeout"
              ) {
                const requested = {
                  provider: "openai",
                  model: "timeout-model",
                  reason: "timeout",
                  error: "Request timed out.",
                } as const;
                const billing = {
                  provider: "anthropic",
                  model: "unpaid-model",
                  reason: "billing",
                  status: 402,
                  error: "Insufficient credits.",
                } as const;
                throw new FailoverError("All models failed.", {
                  ...(kind === "thrown-billing" ? billing : requested),
                  ...(kind === "thrown-shared-billing" ? {} : { requested }),
                  attempts:
                    kind === "thrown-timeout"
                      ? [requested]
                      : kind === "thrown-shared-billing"
                        ? [billing, requested]
                        : [requested, billing],
                });
              }
              await sendEvents({ runId: params.runId, onAgentEvent: params.onAgentEvent }, [
                lifecycle({ phase: "start" }),
                lifecycle({
                  phase: "finishing",
                  error: kind === "cleared" ? "Context overflow: prompt too large" : guidance,
                  ...(kind !== "unobserved-timeout"
                    ? {
                        errorObservation: { failoverReason: kind === "cleared" ? "timeout" : kind },
                      }
                    : {}),
                  livenessState: "blocked",
                }),
              ]);
              return {
                payloads: [{ text: guidance, isError: true }],
                meta: {
                  error: {
                    kind: kind === "cleared" ? "compaction_failure" : "incomplete_turn",
                    message: guidance,
                  },
                  stopReason: "timeout",
                  timeoutPhase: "provider",
                },
              };
            },
          );
          const result = await executeTestTurn(
            {
              followupRun,
              opts: { runId },
              ...(kind === "thrown-shared-billing"
                ? { sessionCtx: { Provider: "discord", ChatType: "group", MessageSid: "message" } }
                : {}),
            },
            { sessionKey, storePath },
          );
          const terminal = terminalData(runId);
          if (kind === "thrown-billing" || kind === "thrown-shared-billing") {
            expectRecordFields(terminal, { phase: "error" });
            expect(terminal.errorNotice).toMatch(/billing|credit|payment|balance|paid/i);
          } else if (kind === "thrown-timeout") {
            expectRecordFields(terminal, { phase: "error" });
          } else {
            expectRecordFields(terminal, {
              phase: "error",
              error: guidance,
              stopReason: "timeout",
            });
          }
          expect(terminal.suppressErrorNotice, "selected guidance must control suppression").toBe(
            suppress ? true : undefined,
          );
          if (kind === "thrown-billing" || kind === "thrown-shared-billing") {
            expect(result).toMatchObject({
              kind: "final",
              payload: { text: expect.stringMatching(/billing|credit|payment|balance|paid/i) },
            });
          }
        } finally {
          if (owners) {
            cancelExecRequestOwners(owners);
          }
          await waitForExecScope(sessionKey);
          registration.cleanup();
        }
      });
    },
  );

  it("keeps the request limit visible in both chat history and the channel reply", async () => {
    const runId = "run-provider-request-ceiling";
    const text =
      "This request needs 12,444 tokens. Your limit is 8,000. Try another model or provider.";
    state.isContextOverflowErrorMock.mockReturnValue(true);
    state.runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text, isError: true }],
      meta: {
        error: {
          kind: "context_overflow",
          message: "413 Request too large on tokens per minute (TPM): Limit 8000, Requested 12444",
        },
      },
    });

    expect(await executeTestTurn({ opts: { runId } })).toMatchObject({
      kind: "final",
      payload: { text },
    });
    expect(terminalData(runId)).toMatchObject({ errorNotice: text, summaryAsTitle: true });
  });

  it.each([false, true])("keeps the recovery notice (overflow: %s)", async (overflow) => {
    state.isContextOverflowErrorMock.mockReturnValue(overflow);
    const recoveryText = overflow
      ? "Auto-compaction failed after the provider rejected the prompt, so this conversation no longer fits. Use /reset (or /new) to start a fresh session, or use a larger-context model."
      : "Auto-compaction could not reach the model provider before the next model request. Try again or run /compact.";
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      await sendEvents(params, [
        lifecycle({ phase: "start" }),
        lifecycle({
          phase: "finishing",
          error:
            "Context overflow: prompt too large for the model. Try /reset (or /new) to start a fresh session, or use a larger-context model.",
        }),
      ]);
      return {
        payloads: [{ text: recoveryText, isError: true }],
        meta: {
          finalAssistantVisibleText: recoveryText,
          error: {
            kind: "compaction_failure",
            message: overflow
              ? "Summarization failed: request exceeds the maximum size"
              : "Auto-compaction failed: 502",
          },
        },
      };
    });

    expect(
      await executeTestTurn({ opts: { runId: "run-compaction-recovery-failure" } }),
    ).toMatchObject({
      runResult: { payloads: [{ text: recoveryText, isError: true }] },
    });

    const terminalEvents = terminalEventsForRun("run-compaction-recovery-failure");
    expect(terminalEvents).toHaveLength(1);
    expectRecordFields(expectDefined(terminalEvents[0], "terminal lifecycle event").data, {
      phase: "error",
      error: recoveryText,
      errorNotice: recoveryText,
    });
  });

  it("does not turn a tool error into terminal failure for a successful run", async () => {
    const stopReason = "completed";
    const aborted = false;
    const onAgentRunTerminalOutcome = vi.fn();
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      await params.onAgentEvent?.(lifecycle({ phase: "start" }));
      return {
        payloads: [
          { text: "A tool timed out before the run settled.", isError: true },
          { text: "Settled output." },
        ],
        meta: { stopReason, aborted, replayInvalid: false },
      };
    });

    const result = await executeTestTurn({
      opts: { runId: "run-tool-diagnostic", onAgentRunTerminalOutcome },
    });

    expect(result.kind).toBe("success");
    expect(onAgentRunTerminalOutcome).not.toHaveBeenCalledWith("failed");
    const lifecycleData = terminalData("run-tool-diagnostic");
    expectRecordFields(lifecycleData, {
      phase: "end",
      stopReason,
      aborted,
      replayInvalid: false,
    });
    expect(lifecycleData).not.toHaveProperty("error");
  });

  it("shows only the successful reply after a transient provider retry", async () => {
    const onBlockReply = vi.fn();
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      await sendEvents(params, [
        lifecycle({ phase: "start", startedAt: 1_000 }),
        lifecycle({
          phase: "finishing",
          error: "provider rejected the first attempt",
          livenessState: "blocked",
          aborted: false,
        }),
        lifecycle({ phase: "start", startedAt: 2_000 }),
        lifecycle({ phase: "finishing", livenessState: "working", aborted: false }),
      ]);
      return {
        payloads: [{ text: "recovered" }],
        meta: { stopReason: "stop", livenessState: "working", aborted: false },
      };
    });

    const result = await executeOptions({ runId: "run-recovered", onBlockReply });

    expect(result.kind).toBe("success");
    if (result.kind === "success") {
      expect(result.runResult.payloads).toEqual([{ text: "recovered" }]);
    }
    expect(onBlockReply).not.toHaveBeenCalled();
    expectRecordFields(terminalData("run-recovered", "main"), {
      phase: "end",
      startedAt: 2_000,
      stopReason: "stop",
      livenessState: "working",
      aborted: false,
    });
  });

  it("uses a rebound lifecycle generation for embedded terminal events", async () => {
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      params.onExecutionStarted?.({ lifecycleGeneration: "post-restart" });
      await params.onAgentEvent?.(lifecycle({ phase: "start", startedAt: 1_000 }));
      throw new Error("rebound failure");
    });

    const result = await executeOptions({ runId: "run-rebound" });

    expect(result.kind).toBe("final");
    const lifecycleEvents = emitAgentEvent.mock.calls
      .map((call) => call[0])
      .filter(
        (event) =>
          event.runId === "run-rebound" &&
          event.stream === "lifecycle" &&
          (event.data.phase === "error" || event.data.fallbackExhaustedFailure === true),
      );
    expect(lifecycleEvents.length).toBeGreaterThan(0);
    expect(lifecycleEvents.every((event) => event.lifecycleGeneration === "post-restart")).toBe(
      true,
    );
  });

  it("does not duplicate embedded lifecycle terminal events already reported by the runner", async () => {
    mockEvents([
      lifecycle({ phase: "start", startedAt: 1_000 }),
      lifecycle({ phase: "end", endedAt: 1_500 }),
    ]);

    const result = await executeOptions({ runId: "run-complete" });

    expect(result.kind).toBe("success");
    const terminalEvents = terminalEventsForRun("run-complete");
    expect(terminalEvents).toEqual([]);
  });
});
