import { describe, expect, it, vi } from "vitest";
import { mergeAcceptedSessionSpawnsForRun } from "../../agents/accepted-session-spawn.js";
import { classifyEmbeddedRunnerResultForModelFallback } from "../../agents/embedded-agent-runner/result-fallback-classifier.js";
import { captureAgentTerminalSnapshot } from "../../agents/embedded-agent-runner/run/attempt-terminal-snapshot.js";
import { createRetryController } from "../../agents/embedded-agent-runner/run/failover-retry-controller.test-support.js";
import { resolveEmbeddedRunTerminal } from "../../agents/embedded-agent-runner/run/terminal-resolution.js";
import {
  makeTerminalInput,
  emptyAssistant,
  expectComplete,
  resolveTerminal,
} from "../../agents/embedded-agent-runner/run/terminal-resolution.test-support.js";
import { FailoverError } from "../../agents/failover/error.js";
import { learningProgress } from "../../agents/knowledge-scribe-scope.js";
import type { FallbackAttempt } from "../../agents/model-fallback.types.js";
import { createOperationalRunInstanceRef } from "../../agents/operational-run-instance.js";
import { createAgentRunRestartAbortError } from "../../agents/run-termination.js";
import { persistRegistryFixture } from "../../agents/subagents/registry/subagent-registry-state.fixture.test-support.js";
import { createAgentsWaitTool } from "../../agents/tools/agents-wait-tool.js";
import { collectorRun } from "../../agents/tools/agents-wait-tool.test-support.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { toPluginCronChangedEvent } from "../../gateway/server-cron-plugin-job.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import * as backoff from "../../infra/backoff.js";
import { PROVIDER_REFUSAL_NOTICE } from "../../shared/provider-refusal-notice.test-support.js";
import { expectObjectFields } from "../../test-utils/mock-call-assertions.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { settleLearningReport } from "../conversation-learning.js";
import { resolveCronRunErrorReason } from "../run-error-reason.js";
import { makeIsolatedAgentJobFixture, makeIsolatedAgentParamsFixture } from "./job-fixtures.js";
import { setupRunCronIsolatedAgentTurnSuite } from "./run.suite-helpers.js";
import * as harness from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await harness.loadRunCronIsolatedAgentTurn();
const runTurn = ({
  job,
  ...overrides
}: { job?: Record<string, unknown>; [key: string]: unknown } = {}) =>
  runCronIsolatedAgentTurn(
    makeIsolatedAgentParamsFixture({ ...overrides, job: makeIsolatedAgentJobFixture(job) }),
  );
function mockAgentRun(result: Record<string, unknown> = {}, attempts: FallbackAttempt[] = []) {
  harness.runWithModelFallbackMock.mockResolvedValueOnce({
    result: { result: { payloads: [], meta: {}, ...result } },
    provider: "anthropic",
    model: "claude-opus-4-8",
    attempts,
  });
}
function mockChildRun(payloads: unknown[] = [], collector = true, meta = {}) {
  mockAgentRun({
    payloads,
    meta,
    acceptedSessionSpawns: [
      { runId: "run-child", childSessionKey: "agent:default:child", collector },
    ],
  });
}
const failedDeliveryState = (error: string) => ({
  status: "not-delivered",
  delivered: false,
  error,
  failureNotification: { status: "not-requested" },
});
function mockDelivery(overrides: Record<string, unknown>) {
  harness.dispatchCronDeliveryMock.mockResolvedValueOnce({
    delivered: false,
    deliveryAttempted: true,
    deliveryPayloads: [],
    ...overrides,
  });
}
async function useRealOutcome() {
  const { resolveCronPayloadOutcome } =
    await vi.importActual<typeof import("./helpers.js")>("./helpers.js");
  harness.resolveCronPayloadOutcomeMock.mockImplementation(resolveCronPayloadOutcome);
}

describe("runCronIsolatedAgentTurn - meta.error status propagation", () => {
  setupRunCronIsolatedAgentTurnSuite();

  it.each([false, true])(
    "carries native-selected observations to the hook unless delivery replaces the failure (%s)",
    async (deliveryReplacesFailure) => {
      await useRealOutcome();
      const assistant = emptyAssistant({
        stopReason: "error",
        errorMessage: "synthetic selected failure",
      });
      const agentTerminal = captureAgentTerminalSnapshot({
        terminalMessage: assistant,
        reachedPromptBoundary: true,
        success: false,
        hasHookError: true,
      });
      const native = await resolveEmbeddedRunTerminal(
        makeTerminalInput({
          assistant,
          attemptOverrides: {
            agentTerminal,
            terminal: {
              kind: "failed",
              source: "prompt",
              error: new Error("synthetic selected failure"),
            },
            replayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
          },
        }),
      );
      expectComplete(native);
      expect(native.result.payloads).toHaveLength(1);
      expect(native.result.payloads?.[0]?.isError).toBe(true);
      const selectedErrorText = native.result.payloads?.[0]?.text;
      expect(selectedErrorText).toBeTruthy();
      expect(selectedErrorText).not.toBe(assistant.errorMessage);
      mockAgentRun(native.result);
      mockDelivery(
        deliveryReplacesFailure
          ? { disposition: { kind: "error", error: "different selected delivery failure" } }
          : { disposition: { kind: "pending" } },
      );
      const result = await runTurn();
      const hook = toPluginCronChangedEvent(
        {
          ...result,
          action: "finished",
          jobId: "synthetic-job",
          runId: "synthetic-run",
          runAtMs: 1,
        },
        undefined,
      );
      expect(result.status).toBe("error");
      expect(result.agentTerminal).toBe(deliveryReplacesFailure ? undefined : agentTerminal);
      expect(hook.agentTerminal).toBe(deliveryReplacesFailure ? undefined : agentTerminal);
      expect(hook.error).toBe(
        deliveryReplacesFailure ? "different selected delivery failure" : selectedErrorText,
      );
    },
  );

  it.each([false, true])(
    "keeps delivery target failure separate from execution (agent failed: %s)",
    async (agentFailed) => {
      await useRealOutcome();
      const reply = agentFailed ? "Task blocked" : "REPORT_COMPLETE";
      mockAgentRun({
        payloads: [{ text: reply, ...(agentFailed ? { isError: true } : {}) }],
        meta: { finalAssistantVisibleText: reply },
      });
      const deliveryError = "Channel is required (no configured channels detected).";
      mockDelivery({
        disposition: { kind: "error", errorKind: "delivery-target", error: deliveryError },
        deliveryAttempted: false,
        deliveryError,
        deliveryState: failedDeliveryState(deliveryError),
        summary: reply,
        outputText: reply,
        deliveryPayloads: [{ text: reply }],
      });
      const result = await runTurn();
      expectObjectFields(result, {
        status: agentFailed ? "error" : "ok",
        error: agentFailed ? "Task blocked" : undefined,
        delivered: false,
        ...(!agentFailed ? { summary: reply, outputText: reply, deliveryError } : {}),
      });
    },
  );

  it("publishes a failed recovery's error over the precheck's overflow and keeps it as the run error when delivery is pending", async () => {
    harness.mockRunCronFallbackPassthrough();
    const message = "Auto-compaction could not reach the model provider.";
    harness.runEmbeddedAgentMock.mockImplementationOnce(async (params) => {
      const errorObservation = { failoverReason: "context_overflow" };
      const data = { phase: "finishing", error: "context length exceeded", errorObservation };
      params.onAgentEvent({ stream: "lifecycle", data });
      return {
        payloads: [{ text: "Partial success-looking text" }],
        meta: { error: { kind: "compaction_failure", message } },
      };
    });
    const terminals: Record<string, unknown>[] = [];
    const stop = onAgentEvent((evt) => evt.data.phase === "error" && terminals.push(evt.data));
    mockDelivery({
      disposition: { kind: "pending" },
      deliveryError: "delivery failed",
      summary: "Pending child summary",
      outputText: "Pending child output",
    });
    const result = await runTurn().finally(stop);
    const notice = { error: message, errorNotice: message, errorObservation: undefined };
    expect(terminals).toEqual([expect.objectContaining(notice)]);
    const expectedError = `cron isolated run failed: ${message}`;
    expectObjectFields(result, {
      status: "error",
      error: expectedError,
      outputText: expectedError,
      delivered: undefined,
      deliveryError: undefined,
    });
    expect(result.diagnostics?.entries).toContainEqual(
      expect.objectContaining({ source: "agent-run", message: expectedError }),
    );
  });

  it("preserves the selected fallback without a lifecycle callback", async () => {
    harness.mockRunCronFallbackPassthrough();
    await useRealOutcome();
    const text = "No tool ran for that call. Check the request and try again.";
    const refusal = PROVIDER_REFUSAL_NOTICE;
    harness.runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text, isError: true }],
      meta: {
        error: { kind: "incomplete_turn", message: refusal, fallbackSafe: false },
        stopReason: "error",
      },
    });
    const terminals: Record<string, unknown>[] = [];
    const stop = onAgentEvent(
      (event) => event.data.phase === "error" && terminals.push(event.data),
    );
    mockDelivery({ disposition: { kind: "pending" } });
    const result = await runTurn().finally(stop);
    expect(terminals).toEqual([expect.objectContaining({ error: text })]);
    expect(result.status).toBe("error");
    expect(result.error).toContain(text);
  });

  it.each([
    {
      name: "blank",
      payloads: [{ text: "", isError: true }],
      terminalError: "Agent run failed",
      finalError: "cron isolated run returned an error payload",
    },
    {
      name: "whitespace",
      payloads: [{ text: "  \n  ", isError: true }],
      terminalError: "Agent run failed",
      finalError: "cron isolated run returned an error payload",
    },
    {
      name: "multiple with reasoning",
      payloads: [
        { text: "Earlier warning", isError: true },
        { text: " Final failure ", isError: true },
        { text: "Private reasoning error", isError: true, isReasoning: true },
      ],
      terminalError: "Final failure",
      finalError: "Final failure",
    },
  ])(
    "uses the last nonblank error without a lifecycle callback ($name)",
    async ({ payloads, terminalError, finalError }) => {
      harness.mockRunCronFallbackPassthrough();
      await useRealOutcome();
      harness.runEmbeddedAgentMock.mockResolvedValueOnce({
        payloads,
        meta: {
          error: { kind: "incomplete_turn", message: "The agent did not complete the task." },
          stopReason: "error",
        },
      });
      const terminals: Record<string, unknown>[] = [];
      const stop = onAgentEvent((event) => {
        if (
          event.stream === "lifecycle" &&
          (event.data.phase === "error" || event.data.phase === "end")
        ) {
          terminals.push(event.data);
        }
      });
      mockDelivery({ disposition: { kind: "pending" } });
      const result = await runTurn().finally(stop);
      expect(terminals).toEqual([
        expect.objectContaining({ phase: "error", error: terminalError }),
      ]);
      expect(result.status).toBe("error");
      expect(result.error).toBe(finalError);
    },
  );

  it.each([false, true])(
    "preserves tool-error status for silent replies (error: %s)",
    async (failed) => {
      await useRealOutcome();
      mockAgentRun({
        payloads: failed ? [{ text: "⚠️ 🛠️ Bash failed: mount unavailable", isError: true }] : [],
        meta: { terminalReply: { disposition: "silent" } },
      });
      const result = await runTurn();
      expectObjectFields(result, {
        status: failed ? "error" : "ok",
        error: failed ? expect.stringContaining("Bash failed") : undefined,
      });
    },
  );

  it.each([true, false])("hands off a silent run only to a collector (%s)", async (collect) => {
    await useRealOutcome();
    mockChildRun([{ text: "NO_REPLY" }], collect, { terminalReply: { disposition: "silent" } });
    mockDelivery(collect ? { disposition: { kind: "error", error: "child timed out" } } : {});
    const result = await runTurn();
    expectObjectFields(result, { status: collect ? "error" : "ok" });
    expect(harness.dispatchCronDeliveryMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ spawnOnlyHandoff: collect }),
    );
  });

  it.each([
    { child: "failed", collected: true, handoff: false },
    { child: "running", collected: true, handoff: true },
    { child: "failed", collected: false, handoff: true },
  ] as const)(
    "hands off a silent run unless agents_wait collected its terminal child ($child, collected: $collected)",
    ({ child, collected, handoff }) =>
      withOpenClawTestState(
        { env: { OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" } },
        async () => {
          await useRealOutcome();
          const parentKey = "agent:main:main";
          const childRun = collectorRun("run-child", parentKey);
          persistRegistryFixture(
            new Map([
              [
                "run-child",
                {
                  ...childRun,
                  delivery: { status: "not_required" as const },
                  ...(child === "failed"
                    ? { collectorCompletion: { status: "failed" as const } }
                    : {}),
                },
              ],
            ]),
          );
          harness.runWithModelFallbackMock.mockImplementationOnce(async () => {
            const run = createOperationalRunInstanceRef("cron-parent");
            mergeAcceptedSessionSpawnsForRun(run, [
              { runId: "run-child", childSessionKey: childRun.childSessionKey, collector: true },
            ]);
            if (collected) {
              await withGatewayToolCallerIdentity(
                { agentId: "main", sessionKey: parentKey, operationalRunInstance: run },
                () =>
                  createAgentsWaitTool({ agentSessionKey: parentKey, agentId: "main" }).execute(
                    "wait",
                    { ids: ["run-child"], timeoutSeconds: 0 },
                  ),
              );
            }
            return {
              result: {
                result: {
                  payloads: [{ text: "NO_REPLY" }],
                  meta: { terminalReply: { disposition: "silent" } },
                  acceptedSessionSpawns: mergeAcceptedSessionSpawnsForRun(run),
                },
              },
              provider: "anthropic",
              model: "claude-opus-4-8",
              attempts: [],
            };
          });
          mockDelivery(handoff ? { disposition: { kind: "error", error: "handoff failed" } } : {});
          const result = await runTurn();
          expect(harness.dispatchCronDeliveryMock).toHaveBeenLastCalledWith(
            expect.objectContaining({ spawnOnlyHandoff: handoff }),
          );
          expectObjectFields(result, { status: handoff ? "error" : "ok" });
        },
      ),
  );

  it("preserves structured-parent delivery failures after accepting a child", async () => {
    const mediaPayload = { mediaUrl: "https://example.invalid/chart.png" };
    const error = "Structured message failed";
    mockChildRun([mediaPayload]);
    await useRealOutcome();
    harness.resolveCronDeliveryPlanMock.mockReturnValue({
      requested: true,
      mode: "announce",
      channel: "messagechat",
      to: "test-target",
    });
    mockDelivery({
      deliveryError: error,
      deliveryState: failedDeliveryState(error),
      deliveryPayloads: [mediaPayload],
    });
    const result = await runTurn();
    expect(harness.dispatchCronDeliveryMock).toHaveBeenCalledWith(
      expect.objectContaining({ spawnOnlyHandoff: false }),
    );
    expectObjectFields(result, { status: "ok", deliveryError: error });
  });

  it("records a silently completed report as successful after a final read is rate-limited", async () => {
    const { buildEmbeddedRunPayloads } =
      await import("../../agents/embedded-agent-runner/run/payloads.js");
    await useRealOutcome();
    harness.mockRunCronFallbackPassthrough();
    const delivery = { mode: "none" as const, channel: "topicchat", to: "room#42", threadId: 42 };
    harness.resolveCronDeliveryPlanMock.mockReturnValue({ ...delivery, requested: false });
    harness.resolveDeliveryTargetMock.mockResolvedValue({ ...delivery, ok: true });
    const messagingToolSentTargets = [
      {
        tool: "message",
        provider: "topicchat",
        to: "room#42",
        threadId: "42",
        text: "Daily report",
      },
    ];
    const payloads = buildEmbeddedRunPayloads({
      assistantTexts: ["NO_REPLY"],
      lastAssistant: undefined,
      isCronTrigger: true,
      sessionKey: "cron:delivered-report",
      verboseLevel: "off",
      didSendViaMessagingTool: true,
      messagingToolSentTargets,
      lastToolError: {
        toolName: "codex_apps.slack.slack_read_thread",
        error: "429 RATE_LIMITED",
        mutatingAction: false,
      },
    });
    harness.runEmbeddedAgentMock.mockResolvedValue({
      payloads,
      didSendViaMessagingTool: true,
      messagingToolSentTargets,
      meta: {
        agentMeta: { usage: { input: 10, output: 20 } },
        terminalReply: { disposition: "silent" },
      },
    });

    const result = await runTurn({
      job: {
        id: "delivered-report",
        delivery,
      },
      sessionKey: "cron:delivered-report",
    });

    expectObjectFields(result, {
      status: "ok",
      error: undefined,
      delivered: true,
      replyDisposition: "silent",
    });
  });

  const learningJob = {
    declarationKey: "knowledge:scribe:conversations",
    payload: {
      kind: "agentTurn",
      message:
        "Settings:\n- Conversations: active and archived, from any time.\n- Keep caught up: continue while work remains and wake on new chat activity.\n",
    },
  };
  const tpmMessage =
    "Rate limit reached for synthetic in organization synthetic on tokens per min (TPM): Limit 40000000, Used 40000000, Requested 36153. Please try again in 118ms.";
  const perMinuteRefusals = [
    {
      kind: "anthropic",
      message:
        "This request would exceed the rate limit for your organization of 30000 input tokens per minute. Please try again in 118ms.",
    },
    {
      kind: "gemini",
      message: `429: ${JSON.stringify({
        error: {
          status: "RESOURCE_EXHAUSTED",
          message: "You exceeded your current quota. Please retry in 0.118s.",
          details: [
            {
              "@type": "type.googleapis.com/google.rpc.RetryInfo",
              retryDelay: "0.118s",
            },
          ],
        },
      })}`,
    },
    {
      kind: "openrouter",
      message: "429 requests per minute: Limit 30, Used 30, Requested 100. Try again in 118ms.",
    },
  ];

  it.each([{ kind: "openai", message: tpmMessage }, ...perMinuteRefusals])(
    "retries a $kind learning step twice, never across an uncertain write",
    async ({ message }) => {
      harness.mockRunCronFallbackPassthrough();
      const progress = { unverifiedEffect: false };
      await learningProgress.run(progress, async () => {
        await runTurn({ job: learningJob });
        using sleep = vi.spyOn(backoff, "sleepWithAbort").mockResolvedValue(undefined);
        const controller = createRetryController({
          runParams: harness.runEmbeddedAgentMock.mock.lastCall?.[0],
        });
        const refusal = {
          reason: "rate_limit",
          message,
          rejectedWithoutOutput: true,
        } as const;
        const retry = controller.maybeRetryTransient;
        expect(await retry({ ...refusal, retryAfterMs: 60_000 })).toBe(false);
        expect(await retry({ ...refusal, rejectedWithoutOutput: false })).toBe(false);
        expect(await retry({ ...refusal, code: "usage_limit_reached" })).toBe(false);
        expect(await retry({ ...refusal, errorType: "usage_limit_reached" })).toBe(false);
        expect(sleep).not.toHaveBeenCalled();
        expect(await retry(refusal)).toBe(true);
        expect(await retry(refusal)).toBe(true);
        expect(await retry(refusal)).toBe(false);
        controller.observeAttempt({ hasSuccessfulModelResponse: true });
        expect(await retry(refusal)).toBe(true);
        progress.unverifiedEffect = true;
        expect(await retry(refusal)).toBe(false);
      });
    },
  );

  const failAfterStart =
    (error: FailoverError) => async (params: { onExecutionStarted: () => Promise<void> }) => {
      await params.onExecutionStarted();
      throw error;
    };

  it.each([
    [
      new FailoverError("Cannot start a live session", {
        reason: "overloaded",
        code: "cli_live_session_host_memory",
      }),
      false,
    ],
    [new FailoverError(tpmMessage, { reason: "rate_limit" }), true],
  ] as const)("tracks possible native writes on CLI failure: %s", async (error, uncertain) => {
    harness.mockRunCronFallbackPassthrough();
    harness.isCliProviderMock.mockReturnValue(true);
    harness.runCliAgentMock.mockImplementationOnce(failAfterStart(error));
    const progress = { checkedEffect: true };
    const res = await learningProgress.run(progress, () => runTurn({ job: learningJob }));
    settleLearningReport(res, progress);
    expect(res.errorClassification).toMatchObject({ kind: "reason", reason: error.reason });
    expect(res.hadPotentialSideEffects === true).toBe(uncertain);
    expect(res.learningEffectsVerified).toBe(!uncertain);
  });

  const primary = {
    provider: "synthetic",
    model: "primary",
    errorIsProviderDiagnostic: true,
  } as const;
  const longThrottle = {
    ...primary,
    reason: "rate_limit",
    code: "embedded_error_payload",
    error: tpmMessage.replace("118ms", "10 minutes"),
  } as const;
  const billing = { ...primary, reason: "billing", error: "Payment required" } as const;
  const unavailable = {
    ...primary,
    model: "fallback",
    reason: "server_error",
    status: 503,
    error: "Service unavailable",
  } as const;
  it.each([
    ["returned", longThrottle],
    ["thrown", billing],
  ] as const)("preserves the terminal 503 after a %s refusal", async (path, first) => {
    await useRealOutcome();
    if (path === "thrown") {
      harness.mockRunCronFallbackPassthrough();
      harness.runEmbeddedAgentMock.mockImplementationOnce(
        failAfterStart(
          new FailoverError(unavailable.error, { ...unavailable, attempts: [first, unavailable] }),
        ),
      );
    } else {
      mockAgentRun(
        {
          payloads: [{ text: unavailable.error, isError: true }],
          meta: {
            stopReason: "error",
            error: {
              kind: "incomplete_turn",
              reason: unavailable.reason,
              message: unavailable.error,
            },
          },
        },
        [first],
      );
    }
    const result = await runTurn({ job: learningJob });
    expect(result.status).toBe("error");
    expect(result.errorClassification).toEqual({
      kind: "reason",
      reason: "server_error",
    });
  });
  it("accepts a successful fallback after provider refusals", async () => {
    await useRealOutcome();
    mockAgentRun({ payloads: [{ text: "Complete" }] }, [longThrottle, billing]);
    expect((await runTurn({ job: learningJob })).status).toBe("ok");
  });
  it.each<{
    kind: string;
    hadPotentialSideEffects: boolean;
    attempts?: FallbackAttempt[];
    message?: string;
    errorCode?: string;
    wait?: number;
  }>([
    { kind: "codex-prompt", hadPotentialSideEffects: true },
    { kind: "codex-prompt", hadPotentialSideEffects: false },
    { kind: "assistant-payload", hadPotentialSideEffects: true },
    { kind: "wrapped-tpm", hadPotentialSideEffects: false, wait: 118 },
    { kind: "plan-quota", hadPotentialSideEffects: false },
    {
      kind: "daily-quota",
      hadPotentialSideEffects: false,
      message: "Daily request limit exceeded. Please retry in 30s.",
      errorCode: "rate_limit_exceeded",
    },
    {
      kind: "wrapped-daily-quota",
      hadPotentialSideEffects: false,
      message: "Daily request limit exceeded. Please retry in 30s.",
      errorCode: "rate_limit_exceeded",
    },
    { kind: "wrapped-plan-quota", hadPotentialSideEffects: false },
    { kind: "code-quota", hadPotentialSideEffects: false },
    { kind: "wrapped-code-quota", hadPotentialSideEffects: false },
    ...perMinuteRefusals.map(({ kind, message }) => ({
      kind,
      message,
      hadPotentialSideEffects: true,
      wait: 118,
    })),
    {
      kind: "reordered-tpm",
      hadPotentialSideEffects: true,
      attempts: [
        {
          provider: "openai",
          model: "other",
          reason: "rate_limit",
          code: "MODEL_FALLBACK_SKIPPED",
          error: "Trying fallback first",
          orderingOnly: true,
        },
      ],
      wait: 118,
    },
    {
      kind: "billing-tpm",
      hadPotentialSideEffects: true,
      attempts: [billing],
    },
    {
      kind: "longer-tpm",
      hadPotentialSideEffects: true,
      attempts: [longThrottle],
    },
    {
      kind: "header-tpm",
      hadPotentialSideEffects: false,
      message: `${tpmMessage}; Retry-After: 5 seconds`,
      wait: 5_000,
    },
    {
      kind: "compound-tpm",
      hadPotentialSideEffects: true,
      message: tpmMessage.replace("118ms", "1 minute 30 seconds"),
    },
    {
      kind: "wrapped-compound-tpm",
      hadPotentialSideEffects: false,
      message: `${JSON.stringify({ error: { message: tpmMessage.replace("118ms", "1m30s") } })}; Retry-After: 1 seconds`,
    },
  ])(
    "preserves $kind rate limit and replay evidence (effects: $hadPotentialSideEffects)",
    async ({ kind, hadPotentialSideEffects, attempts, message, errorCode, wait }) => {
      const learning = kind !== "codex-prompt" && kind !== "assistant-payload";
      await useRealOutcome();
      const quota = kind.endsWith("plan-quota");
      const ctx = quota
        ? { provider: "google", model: "gemini" }
        : { provider: "openai", model: "gpt-5.4" };
      const codexErr =
        kind === "codex-prompt"
          ? Object.assign(new Error("You've hit your usage limit."), {
              status: 429,
              code: "usage_limit_reached",
            })
          : undefined;
      const assistant = emptyAssistant({
        ...ctx,
        stopReason: "error",
        ...(errorCode ? { errorCode } : {}),
        errorMessage:
          codexErr?.message ?? (learning ? (message ?? tpmMessage) : "429 Too Many Requests"),
        ...(kind === "assistant-payload" && { retryAfterMs: 300_000 }),
        ...(kind.endsWith("code-quota") && {
          errorMessage: "429 Resource exhausted.; Retry-After: 30 seconds",
          errorCode: "usage_limit_reached",
          retryAfterMs: 30_000,
        }),
        ...(quota && {
          errorMessage: "HTTP 429: Resource exhausted. Retry-After: 30 seconds",
          errorType: "usage_limit_reached",
          errorCode: "google_plan_allowance_exhausted",
          retryAfterMs: 30_000,
        }),
      });
      const payloads = codexErr
        ? undefined
        : (
            await import("../../agents/embedded-agent-runner/run/payloads.js")
          ).buildEmbeddedRunPayloads({
            ...ctx,
            sessionKey: "cron:rate-limit",
            assistantTexts: [],
            lastAssistant: assistant,
            currentAssistant: assistant,
            isCronTrigger: true,
          });
      const resolved = await resolveTerminal({
        assistant,
        ...(payloads && { payloadsWithToolMedia: payloads }),
        attemptOverrides: {
          ...(codexErr && { terminal: { kind: "failed", source: "prompt", error: codexErr } }),
          replayMetadata: { hadPotentialSideEffects, replaySafe: false },
        },
      });
      expectComplete(resolved);
      expect(resolved.result.meta.error?.fallbackSafe).toBe(learning && !hadPotentialSideEffects);
      if (kind.startsWith("wrapped-")) {
        const failure = classifyEmbeddedRunnerResultForModelFallback({
          ...ctx,
          result: resolved.result,
        });
        if (!failure || "error" in failure || !failure.reason) {
          throw new Error("Expected a classified fallback refusal");
        }
        harness.mockRunCronFallbackPassthrough();
        harness.runEmbeddedAgentMock.mockImplementationOnce(
          failAfterStart(
            new FailoverError(failure.message, { ...failure, reason: failure.reason }),
          ),
        );
      } else {
        mockAgentRun(resolved.result, attempts);
      }
      const onPotentialSideEffects = vi.fn();
      const before = Date.now();
      const res = await runTurn({
        onPotentialSideEffects,
        job: kind === "assistant-payload" ? undefined : learningJob,
      });
      expect(onPotentialSideEffects).toHaveBeenCalledTimes(hadPotentialSideEffects ? 1 : 0);
      expect(res.hadPotentialSideEffects === true).toBe(hadPotentialSideEffects);
      if (learning) {
        const classification = res.errorClassification;
        expect(classification).toMatchObject({
          kind: "reason",
          reason: "rate_limit",
        });
        const retry = classification?.kind === "reason" && classification.learningRetryAtMs;
        if (wait) {
          expect(retry).toBeGreaterThanOrEqual(before + wait);
        } else {
          expect(retry).toBeUndefined();
        }
        expect(res.status).toBe("error");
      } else {
        expect(res.errorClassification).toEqual({ kind: "reason", reason: "rate_limit" });
        expect(res.rateLimitResetAt !== undefined).toBe(!codexErr);
      }
      expect(resolveCronRunErrorReason(res.error, "openai", res.errorClassification)).toBe(
        "rate_limit",
      );
    },
  );

  const rl = { kind: "incomplete_turn", message: "429", reason: "rate_limit", rateLimitResetAt: 1 };
  const plain = { kind: "incomplete_turn", message: "x" };
  it.each([
    ["timeout", { timeoutPhase: "provider", error: rl }, "timeout"],
    ["auth-revoked", { stopReason: "auth-revoked", error: rl }, "auth_permanent"],
    ["cancelled", { aborted: true, stopReason: "stop", error: rl }, "aborted"],
    ["restart", { stopReason: "error", error: rl }, "aborted"],
    ["unclassified", { stopReason: "error", error: plain }, "unknown"],
  ] as const)("preserves %s precedence over provider metadata", async (kind, meta, want) => {
    await useRealOutcome();
    const controller = new AbortController();
    harness.runWithModelFallbackMock.mockImplementationOnce(async () => {
      if (kind === "restart") {
        controller.abort(createAgentRunRestartAbortError());
      }
      return {
        result: { result: { payloads: [{ text: "x", isError: true }], meta } },
        provider: "openai",
        model: "gpt-5.4",
        attempts: [],
      };
    });
    const res = await runTurn({ abortSignal: controller.signal });
    expect(res.errorClassification).toEqual(
      want === "aborted" ? { kind: "aborted" } : { kind: "reason", reason: want },
    );
    expect(res.rateLimitResetAt).toBeUndefined();
    expect(Boolean(res.interruptedByRestart)).toBe(kind === "restart");
  });
});
