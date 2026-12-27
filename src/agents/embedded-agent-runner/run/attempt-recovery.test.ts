import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { WEBSOCKET_NON_RETRYABLE_CLOSE_ERROR_CODE } from "@openclaw/ai/diagnostics";
import { APIError } from "openai/core/error";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectProviderError } from "../../../../packages/ai/src/utils/provider-error.js";
import { createTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import {
  clearAgentRunContext,
  getAgentRunContext,
  registerAgentRunContext,
} from "../../../infra/agent-run-registry.js";
import { sleepWithAbort } from "../../../infra/backoff.js";
import { flushDiagnosticsTimeline } from "../../../infra/diagnostics-timeline.js";
import { isNetworkOffline } from "../../../infra/net/network-offline.js";
import type { Model } from "../../../llm/types.js";
import { withEnvAsync } from "../../../test-utils/env.js";
import { forceFullGc } from "../../../test-utils/retention.js";
import { addSession, deleteSession, markExited } from "../../bash-process-registry.js";
import { createProcessSessionFixture } from "../../bash-process-registry.test-helpers.js";
import type { PreparedProviderFailoverOwner } from "../../failover/provider-patterns.js";
import { PreparedModelRuntimePublicationSupersededError } from "../../prepared-model-runtime.errors.js";
import { ProviderHttpError } from "../../provider-http-errors.js";
import { SettingsManager } from "../../sessions/settings-manager.js";
import {
  buildEmbeddedRunnerAssistant,
  createMockUsage,
  makeEmbeddedRunnerAttempt,
} from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { normalizeUsage } from "../../usage.js";
import { createUsageAccumulator } from "../usage-accumulator.js";
import { recoverEmbeddedRunAttempt } from "./attempt-recovery.js";
import {
  disabledCompactionRuntime,
  emptyLengthScenario,
  outputLimitDetails,
  outputLimitScenario,
  outputLimitScenarios,
  handleAssistantFailureAfterRecovery,
  collectedHelpers,
  recoverAfterTransportDrop,
  settledEffectsCoveringReply,
  settledEffectsOwingReply,
  type TransportDropScenario,
} from "./attempt-recovery.test-support.js";
import { createEmbeddedRunContextRecoveryState } from "./context-recovery-state.js";
import { buildEmbeddedRunPayloads } from "./payloads.js";
import { createEmbeddedRunSessionPromptState } from "./session-prompt-state.js";
import { MAX_PREPARED_RUNTIME_SUPERSEDED_RETRIES } from "./superseded-runtime-recovery.js";
import { resolveEmbeddedRunAttemptTerminalState } from "./terminal-outcome.js";

vi.mock("../../../infra/backoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../infra/backoff.js")>()),
  sleepWithAbort: vi.fn(async () => {}),
}));

// mock-isolation: the machine running the tests cannot be taken offline.
vi.mock("../../../infra/net/network-offline.js", () => ({
  isNetworkOffline: vi.fn(async () => false),
}));

const tempDirs = createTempDirTracker();
const requireRecord = createRequireRecord("record", "expected-label-object-capitalized");
const PREPARED_MODEL_RUNTIME_PUBLICATION_SUPERSEDED_CODE =
  new PreparedModelRuntimePublicationSupersededError().code;
beforeEach(() => vi.mocked(sleepWithAbort).mockClear());
afterEach(() => {
  deleteSession("background-command");
  tempDirs.cleanup();
});

it.each(["ECONNREFUSED"])(
  "fails fast on %s for setup while normal runs retain connection retries",
  async (errorCode) => {
    const scenario = {
      errorMessage: "Connection error.",
      errorCode,
      noTools: true,
      replaySafe: true,
      content: [],
    } satisfies TransportDropScenario;
    const setup = await recoverAfterTransportDrop({ ...scenario, retryConnectionErrors: false });
    expect(setup.recovery.action).toBe("proceed");
    expect(sleepWithAbort).not.toHaveBeenCalled();
    await expect(handleAssistantFailureAfterRecovery(setup)).rejects.toMatchObject({
      reason: "timeout",
      code: errorCode,
    });
    const ordinary = await recoverAfterTransportDrop(scenario);
    expect(ordinary.recovery.action).toBe("retry");
    expect(sleepWithAbort).toHaveBeenCalledOnce();
  },
);

const localProviderOwner = {
  id: "ollama",
  classifyFailoverReason: (error) =>
    error.errorType === "local_daemon_connection_refused" &&
    error.status === undefined &&
    error.code === "ECONNREFUSED"
      ? "route_unavailable"
      : undefined,
} satisfies PreparedProviderFailoverOwner;

async function countRequests(scenario: TransportDropScenario) {
  const fixture = await recoverAfterTransportDrop(scenario);
  let { recovery } = fixture;
  let requests = 1;
  while (recovery.action === "retry" && requests < 20) {
    requests += 1;
    recovery = await fixture.recover();
  }
  return { fixture, requests };
}

const refusedConnection = {
  providerRetryMaxDelayMs: SettingsManager.inMemory().getProviderRetrySettings().maxRetryDelayMs,
  errorMessage: "Connection error.",
  errorCode: "ECONNREFUSED",
  noTools: true,
  replaySafe: true,
  content: [],
  fallbackConfigured: true,
  isFinalFallbackAttempt: false,
} satisfies TransportDropScenario;

it.each(["assistant", "prompt"] as const)(
  "bounds refused-connection recovery before fallback (%s)",
  async (source) => {
    const fixture = await recoverAfterTransportDrop({
      ...refusedConnection,
      ...(source === "prompt"
        ? {
            terminal: {
              kind: "failed",
              source: "prompt",
              error: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
            },
          }
        : {}),
    });
    expect(fixture.recovery.action).toBe("retry");
    await expect(fixture.recover()).resolves.toMatchObject({ action: "retry" });
    if (source === "prompt") {
      await expect(fixture.recover()).rejects.toMatchObject({
        name: "FailoverError",
        reason: "timeout",
        code: "ECONNREFUSED",
      });
    } else {
      await expect(fixture.recover()).resolves.toMatchObject({ action: "proceed" });
    }
    expect(sleepWithAbort).toHaveBeenCalledTimes(2);
  },
);

it.each<[string, Partial<TransportDropScenario>]>([
  ["no fallback", { fallbackConfigured: false }],
  ["final candidate", { isFinalFallbackAttempt: true }],
  ["unconfirmed candidate position", { isFinalFallbackAttempt: undefined }],
  ["explicit retry count", { providerRetryMaxRetries: 4 }],
  ["explicit connection retry", { retryConnectionErrors: true }],
  ["explicit request timeout", { providerRequestTimeoutExplicit: true }],
  ["native transport", { pluginHarnessOwnsTransport: true }],
  ["partial output", { content: [{ type: "text", text: "Partial answer" }] }],
  ["completed tools", { noTools: false }],
  ["earlier side effects", { replayState: { replayInvalid: true, hadPotentialSideEffects: true } }],
  ["responding service", { errorMessage: "503 Service unavailable" }],
  ["connection reset", { errorCode: "ECONNRESET" }],
  ["connection timeout", { errorCode: "ETIMEDOUT" }],
])("retains ordinary recovery for %s", async (_label, scenario) => {
  const { requests } = await countRequests({ ...refusedConnection, ...scenario });
  expect(requests).toBeGreaterThan(3);
});

it.each([true, false])(
  "sends one request to a refused local provider route (fallback configured: %s)",
  async (fallbackConfigured) => {
    const { fixture, requests } = await countRequests({
      errorMessage: "Connection error.",
      errorCode: "ECONNREFUSED",
      errorType: "local_daemon_connection_refused",
      diagnostics: [],
      noTools: true,
      replaySafe: true,
      content: [],
      providerOwner: localProviderOwner,
      fallbackConfigured,
    });
    expect(requests).toBe(1);
    expect(fixture.recovery).toEqual({ action: "proceed" });
    expect(sleepWithAbort).not.toHaveBeenCalled();
    expect(fixture.failoverRetryController.advanceAuthProfile).not.toHaveBeenCalled();
  },
);

it("keeps retrying a local server that answers 503 while it loads the model", async () => {
  const { requests } = await countRequests({
    errorMessage: '503 {"error":{"message":"Loading model","type":"unavailable_error","code":503}}',
    diagnostics: [],
    noTools: true,
    replaySafe: true,
    content: [],
    providerOwner: localProviderOwner,
    fallbackConfigured: true,
  });
  expect(requests).toBeGreaterThan(1);
  expect(sleepWithAbort).toHaveBeenCalled();
});

const unsettledBatches: Array<[string, TransportDropScenario]> = [
  ["a tool result is missing", { missingToolResult: true }],
  ["a lifecycle item remains active", { activeCount: 1 }],
  ["asynchronous tool work remains", { asyncStarted: true }],
  ["a tool intentionally ended the turn", { terminate: true }],
  ["approval is pending", { didSendDeterministicApprovalPrompt: true }],
  ["the harness owns transport recovery", { pluginHarnessOwnsTransport: true }],
];

function recoveryCases(
  context: string,
  base: TransportDropScenario,
  cases: Array<[string, TransportDropScenario]>,
): Array<[string, TransportDropScenario]> {
  return cases.map(([name, scenario]) => [`${context}: ${name}`, { ...base, ...scenario }]);
}

function terminalRecoveryInput(
  id: string,
  attempt: ReturnType<typeof makeEmbeddedRunnerAttempt>,
  assistant: ReturnType<typeof buildEmbeddedRunnerAssistant>,
) {
  const runtime = {
    attemptedThinking: new Set(["off"]),
    thinkLevel: "off",
    agentHarness: { id: "codex" },
    outerContextTokenMeta: {},
  };
  return {
    runtime,
    runInput: {
      runParams: { sessionId: `session:${id}`, runId: `run:${id}` },
      resolvedSessionKey: `agent:main:${id}`,
      startedAtMs: Date.now(),
    },
    preparedRuntime: {
      provider: "openai",
      modelId: "synthetic-model",
      model: { id: "synthetic-model" },
      genericCompactionRecoveryAllowed: false,
      snapshot: () => runtime,
    },
    normalizedAttempt: {
      attempt,
      sessionIdUsed: attempt.sessionIdUsed,
      attemptAssistant: assistant,
      currentAttemptAssistant: attempt.currentAttemptAssistant,
      currentAttemptCompletedAssistant: undefined,
      terminalState: resolveEmbeddedRunAttemptTerminalState({ attempt, assistant }),
      setTerminalLifecycleMeta: vi.fn(),
      attemptCompactionCount: 0,
      activeErrorContext: { provider: "openai", model: "synthetic-model" },
      resolveReplayInvalidForAttempt: () => false,
      canRestartForLiveSwitch: false,
    },
    runtimePlan: { auth: {} },
    sessionPromptState: { sessionFile: "/tmp/session.jsonl" },
    usageAccumulator: createUsageAccumulator(),
  };
}

function providerError(
  headers?: Headers | Record<string, string>,
  message = "provider temporarily unavailable",
  status = 429,
  response?: { headers: Record<string, string> },
) {
  return headers instanceof Headers
    ? new APIError(status, { message }, undefined, headers)
    : Object.assign(new Error(message), { status, headers, response });
}

function promptError(error: Error): TransportDropScenario {
  return {
    terminal: { kind: "failed", source: "prompt", error },
    errorBody: JSON.stringify({ headers: { "retry-after": "99" } }),
  };
}

function retryHeaders(milliseconds: string) {
  return { "retry-after": "7", "retry-after-ms": milliseconds };
}

function expectNoProfileFailure(fixture: Awaited<ReturnType<typeof recoverAfterTransportDrop>>) {
  expect(fixture.failoverRetryController.advanceAuthProfile).not.toHaveBeenCalled();
  expect(fixture.failoverRetryController.maybeMarkAuthProfileFailure).not.toHaveBeenCalled();
}

function expectNoContinuation(fixture: Awaited<ReturnType<typeof recoverAfterTransportDrop>>) {
  expect(fixture.recovery).toEqual({ action: "proceed" });
  expect(fixture.continueFromCurrentTranscript).not.toHaveBeenCalled();
}

function backgroundCommand(startedByRunId: string) {
  const command = createProcessSessionFixture({ id: "background-command", backgrounded: true });
  command.startedByRunId = startedByRunId;
  addSession(command);
  return command;
}

function failedBatch(toolName = "exec"): TransportDropScenario {
  return {
    failedToolCallId: "call_2",
    lastToolError: { toolName, error: toolName === "write" ? "write failed" : "command failed" },
  };
}

describe("recoverEmbeddedRunAttempt", () => {
  it.each([
    { retryAvailable: true, decision: "accepted", reason: "transient_retry" },
    { retryAvailable: false, decision: "rejected", reason: "replay_unsafe" },
  ] as const)(
    "records $decision recovery with prior tool settlement but no private content",
    async ({ retryAvailable, decision, reason }) => {
      const path = join(tempDirs.make("openclaw-recovery-timeline-"), "timeline.jsonl");
      await withEnvAsync(
        {
          OPENCLAW_DIAGNOSTICS: undefined,
          OPENCLAW_DIAGNOSTICS_TIMELINE_PATH: path,
        },
        async () => {
          await recoverAfterTransportDrop({
            config: { diagnostics: { flags: ["timeline"] } },
            retryAvailable,
            errorMessage: "WebSocket error: private-provider-payload",
          });
          flushDiagnosticsTimeline();
        },
      );
      const written = readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .map((line) => requireRecord(JSON.parse(line), "recovery timeline event"));
      expect(written.filter((event) => event.name === "model.retry.decision")).toEqual([
        expect.objectContaining({
          attributes: {
            captureId: expect.any(String),
            sequence: 1,
            failedWrites: 0,
            decision: retryAvailable ? "accepted" : "rejected",
            reason: retryAvailable ? "backoff_completed" : "retry_budget_exhausted",
            retryCount: 0,
          },
        }),
      ]);
      const events = written.filter((event) => event.name === "model.recovery.decision");
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: "mark",
        runId: "run:transport-drop",
        attributes: {
          decision,
          reason,
          allToolsProvenSettled: true,
          allToolCallsRecorded: true,
          replaySafe: false,
        },
      });
      expect(JSON.stringify(events)).not.toMatch(
        /private-provider-payload|synthetic-model|sessionFile|toolName|messagesSnapshot/,
      );
    },
  );
  it.each<[string, string, TransportDropScenario, number?]>([
    ["accepted", "degenerate_output", { priorEffects: collectedHelpers }],
    ["rejected", "stopped_output_retry_used", { priorEffects: collectedHelpers }, 2],
    ["rejected", "retries_disabled", { retryAvailable: false }],
    ["rejected", "retries_disabled", { retryTransientErrors: false }],
    [
      "rejected",
      "reply_handed_off",
      {
        priorEffects: {
          acceptedSessionSpawns: [
            {
              runId: "a",
              childSessionKey: "agent:main:subagent:a",
              expectsCompletionMessage: true,
            },
          ],
        },
      },
    ],
    ["rejected", "replay_unsafe", { yieldDetected: true }],
    ["rejected", "reply_delivered", { sourceReplyDelivered: true }],
    ["rejected", "reply_delivered", { resolveReplyDelivery: async () => "delivered" }],
    ["rejected", "reply_composed", { content: [{ type: "text", text: "Already answered." }] }],
    ["rejected", "replay_unsafe", { missingToolResult: true }],
  ])(
    "records a blank tool call as %s with reason %s",
    async (decision, reason, scenario, calls = 1) => {
      const path = join(tempDirs.make("openclaw-recovery-timeline-"), "timeline.jsonl");
      await withEnvAsync(
        { OPENCLAW_DIAGNOSTICS: undefined, OPENCLAW_DIAGNOSTICS_TIMELINE_PATH: path },
        async () => {
          const fixture = await recoverAfterTransportDrop({
            config: { diagnostics: { flags: ["timeline"] } },
            errorCode: "degenerate_output",
            errorMessage: "Tool-call argument stream exceeded the consecutive whitespace limit",
            diagnostics: [],
            ...scenario,
          });
          for (let call = 1; call < calls; call += 1) {
            await fixture.recover();
          }
          flushDiagnosticsTimeline();
        },
      );
      const decisions = readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .map((line) => requireRecord(JSON.parse(line), "recovery timeline event"))
        .filter((event) => event.name === "model.recovery.decision");
      expect(decisions).toHaveLength(calls);
      expect(decisions.at(-1)).toMatchObject({ attributes: { decision, reason } });
    },
  );

  it.each(settledEffectsOwingReply)(
    "continues an empty length stop that follows %s",
    async (_name, priorEffects) => {
      const fixture = await recoverAfterTransportDrop({ ...emptyLengthScenario, priorEffects });
      expect(fixture.recovery.action).toBe("retry");
      expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledOnce();
    },
  );

  it.each(settledEffectsCoveringReply)(
    "does not continue an empty length stop with %s",
    async (_name, scenario) => {
      expectNoContinuation(
        await recoverAfterTransportDrop({ ...emptyLengthScenario, ...scenario }),
      );
    },
  );

  it.each([outputLimitScenario, emptyLengthScenario])(
    "does not bypass the output-limit budget through empty-error retries",
    async (scenario) => {
      const fixture = await recoverAfterTransportDrop({
        ...scenario,
        noTools: true,
        retryAvailable: false,
      });
      await expect(handleAssistantFailureAfterRecovery(fixture)).resolves.toMatchObject({
        action: "proceed",
        emptyErrorRetries: 0,
      });
      expectNoContinuation(fixture);
      expectNoProfileFailure(fixture);
    },
  );

  it.each(
    outputLimitScenarios.flatMap((scenario) =>
      [true, false].map((noTools) => ({ scenario, noTools })),
    ),
  )(
    "allows only one output-limit continuation after progress (no tools=$noTools)",
    async ({ scenario, noTools }) => {
      const fixture = await recoverAfterTransportDrop({
        ...scenario,
        noTools,
        preToolText: noTools ? undefined : "The change is saved. I am checking its results.",
      });
      const { recovery, recover, failoverRetryController, continueFromCurrentTranscript } = fixture;
      expect(recovery).toMatchObject({ action: "retry", lastRetryFailoverReason: null });
      expect(fixture.markOwnedTranscriptRetry).toHaveBeenCalledTimes(2);
      expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledExactlyOnceWith({
        messages: undefined,
        unsettledTail: true,
        transcript: fixture.attempt.messagesSnapshot,
      });
      expect(fixture.failoverRetryController.transientRetryCount).toBe(1);
      expectNoProfileFailure(fixture);
      expect(fixture.onAgentEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          stream: "run_status",
          data: expect.objectContaining({ phase: "retrying", reason: "output_limit" }),
        }),
      );
      failoverRetryController.observeAttempt({
        providerRetryMaxRetries: 8,
        hasSuccessfulModelResponse: true,
      });

      expect(await recover()).toEqual({ action: "proceed" });
      expect(failoverRetryController.transientRetryCount).toBe(0);
      expect(continueFromCurrentTranscript).toHaveBeenCalledOnce();
      expectNoProfileFailure(fixture);
    },
  );

  it.each([outputLimitScenario, emptyLengthScenario])(
    "continues slow output generation without consuming the transient outage window",
    async (scenario) => {
      const startedAt = performance.now();
      using now = vi.spyOn(performance, "now").mockReturnValue(startedAt);
      const { recovery, recover, failoverRetryController, continueFromCurrentTranscript } =
        await recoverAfterTransportDrop(scenario);
      expect(recovery.action).toBe("retry");
      now.mockReturnValue(startedAt + 16 * 60_000);

      expect(await recover()).toMatchObject({ action: "proceed" });
      expect(failoverRetryController.transientRetryCount).toBe(1);
      expect(continueFromCurrentTranscript).toHaveBeenCalledTimes(1);
      now.mockReturnValue(startedAt + 32 * 60_000);
      await expect(
        failoverRetryController.maybeRetryTransient({ reason: "server_error" }),
      ).resolves.toBe(true);
    },
  );

  it.each<{ label: string } & TransportDropScenario>([
    {
      label: "partial answer",
      assistant: buildEmbeddedRunnerAssistant({
        stopReason: "length",
        content: [{ type: "text", text: "The result so far" }],
      }),
    },
    {
      label: "completed answer before the empty stop",
      assistantTexts: ["The result is verified."],
    },
    { label: "assistant media", preToolText: "MEDIA:https://example.com/result.png" },
    {
      label: "snapshot-only assistant media",
      preToolText: "MEDIA:https://example.com/result.png",
      assistantTexts: [],
    },
    { label: "voice output", preToolText: "[[audio_as_voice]]" },
    { label: "tool media", toolMediaUrls: ["https://example.com/result.png"] },
    { label: "source reply already delivered", sourceReplyDelivered: true },
  ])("preserves $label after a length stop", async ({ label: _label, ...scenario }) => {
    const fixture = await recoverAfterTransportDrop({
      ...emptyLengthScenario,
      ...scenario,
    });
    expectNoContinuation(fixture);
  });

  it.each(["pending", "delivered", "error"] as const)(
    "preserves %s source delivery after an empty length stop",
    async (state) => {
      const fixture = await recoverAfterTransportDrop({
        ...emptyLengthScenario,
        resolveReplyDelivery: async () => {
          if (state === "error") {
            throw new Error("delivery unavailable");
          }
          return state;
        },
      });
      expectNoContinuation(fixture);
    },
  );

  it.each([undefined, "[[reply_to_current]]"])(
    "continues after an earlier answer was delivered (reply target: %s)",
    async (preToolText) => {
      const previousAssistant = buildEmbeddedRunnerAssistant({
        stopReason: "toolUse",
        content: [
          {
            type: "toolCall",
            id: "previous_reply",
            name: "message",
            arguments: { action: "send", message: "The previous result is ready." },
          },
        ],
      });
      const { recovery, continueFromCurrentTranscript } = await recoverAfterTransportDrop({
        ...emptyLengthScenario,
        preToolText,
        precedingMessages: [
          { role: "user", content: "Send the previous result.", timestamp: 0 },
          previousAssistant,
          makeTextToolResult("previous_reply", "message", "Delivered.", false, 0),
        ],
        answerSegments: [
          { textEnd: 0, messageEnd: 1, finalMessageStart: 1, lastAssistant: previousAssistant },
        ],
        resolveReplyDelivery: async (minimumAssistantMessageIndex = 0) =>
          minimumAssistantMessageIndex <= 1 ? "delivered" : "missing",
      });
      expect(recovery.action).toBe("retry");
      expect(continueFromCurrentTranscript).toHaveBeenCalledOnce();
    },
  );

  it("routes a zero-output length overflow to compaction before output retries", async () => {
    await expect(
      recoverAfterTransportDrop({
        assistant: buildEmbeddedRunnerAssistant({
          stopReason: "length",
          content: [],
          usage: createMockUsage(199000, 0),
        }),
        compactionEnabled: true,
      }),
    ).rejects.toThrow("overflow compaction requested");
  });

  describe("a provider rejection of earlier history", () => {
    const rejection = (rejectedEarlierItem?: string) =>
      buildEmbeddedRunnerAssistant({
        stopReason: "error",
        errorMessage:
          '400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0.tool_result: all content must be type `text` if `is_error` is true"}}',
        errorType: "invalid_request_error",
        errorCode: "400",
        content: [],
        ...(rejectedEarlierItem ? { rejectedEarlierItem } : {}),
      });
    const scenario = { noTools: true, replaySafe: true, compactionEnabled: true } as const;

    it("compacts when the transport names an earlier history item", async () => {
      await expect(
        recoverAfterTransportDrop({ ...scenario, assistant: rejection("messages.1") }),
      ).rejects.toThrow("overflow compaction requested");
    });

    it("leaves an unattributed rejection terminal without compaction", async () => {
      const fixture = await recoverAfterTransportDrop({ ...scenario, assistant: rejection() });
      expect(fixture.recovery).toEqual({ action: "proceed" });
    });
  });

  it.each([
    { eventType: "response.incomplete", incompleteReason: "unknown" },
    { eventType: "response.incomplete", incompleteReason: "content_filter" },
    { eventType: "response.completed", incompleteReason: "max_output_tokens" },
  ])("does not resume an incomplete call after $eventType/$incompleteReason", async (details) => {
    const fixture = await recoverAfterTransportDrop({
      ...outputLimitScenario,
      diagnostics: [
        {
          type: "openai_responses_terminal",
          timestamp: 1,
          details: { ...outputLimitDetails, ...details },
        },
      ],
    });
    expectNoContinuation(fixture);
  });

  it.each<[string, TransportDropScenario]>([
    [
      "output limit followed by success",
      {
        ...outputLimitScenario,
        completedAssistant: buildEmbeddedRunnerAssistant({
          stopReason: "stop",
          content: [{ type: "text", text: "The result is verified." }],
        }),
      },
    ],
    ...["validation", "success"].map((completed): [string, TransportDropScenario] => [
      `overflow followed by ${completed}`,
      {
        errorMessage: "400 context overflow",
        compactionEnabled: true,
        diagnostics: [],
        replaySafe: true,
        completedAssistant: buildEmbeddedRunnerAssistant(
          completed === "validation"
            ? {
                stopReason: "error",
                errorMessage: "500 Unsupported parameter: context_length_exceeded",
                errorType: "invalid_request_error",
                errorCode: "unknown_parameter",
              }
            : { stopReason: "stop", content: [{ type: "text", text: "Done" }] },
        ),
      },
    ]),
  ])("does not recover stale errors after %s", async (_label, scenario) => {
    const { recovery, markOwnedTranscriptRetry, continueFromCurrentTranscript } =
      await recoverAfterTransportDrop(scenario);
    expect(recovery).toEqual({ action: "proceed" });
    expect(markOwnedTranscriptRetry).not.toHaveBeenCalled();
    expect(continueFromCurrentTranscript).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "recovers the completed overflow with replaySafe=%s",
    async (replaySafe) => {
      await expect(
        recoverAfterTransportDrop({
          errorMessage: "500 Unsupported parameter: timeout",
          errorType: "invalid_request_error",
          errorCode: "unknown_parameter",
          completedAssistant: buildEmbeddedRunnerAssistant({
            stopReason: "error",
            errorMessage: "400 Your input exceeds the context window of this model",
          }),
          compactionEnabled: true,
          diagnostics: [],
          replaySafe,
        }),
      ).rejects.toThrow("overflow compaction requested");
    },
  );

  it.each([
    `Invalid value for 'mode': "too many requests"`,
    `503 Invalid value for 'mode': "ultra"`,
  ])(
    "does not resubmit a message-only rejection as an empty response: %s",
    async (errorMessage) => {
      const fixture = await recoverAfterTransportDrop({
        errorMessage,
        noTools: true,
        replaySafe: true,
        diagnostics: [],
        content: [],
      });
      expectNoContinuation(fixture);
      await expect(handleAssistantFailureAfterRecovery(fixture)).rejects.toMatchObject({
        reason: "format",
      });
      expect(sleepWithAbort).not.toHaveBeenCalled();
      expectNoProfileFailure(fixture);
    },
  );

  it.each([
    [400, { detail: `Invalid value for 'mode': "too many requests"` }],
    [
      400,
      { detail: `Invalid value for 'mode': "too many concurrent requests ${"x".repeat(1_000)}"` },
    ],
    [
      503,
      { message: 'Invalid request: "ultra". Supported values are: low. Invalid parameter: mode.' },
    ],
    [
      503,
      {
        error: {
          type: "invalid_request_error",
          message: "Invalid request",
          param: "mode",
          received: "ultra",
        },
      },
    ],
  ] as const)("does not replay a structured rejection on HTTP %i", async (status, body) => {
    const errorBody = JSON.stringify(body);
    const fixture = await recoverAfterTransportDrop({
      errorMessage: status + " " + errorBody,
      errorType: status === 503 ? "invalid_request_error" : undefined,
      errorBody,
      noTools: true,
      replaySafe: true,
      diagnostics: [],
      content: [],
    });
    expectNoContinuation(fixture);
    await expect(handleAssistantFailureAfterRecovery(fixture)).rejects.toMatchObject({
      reason: "format",
    });
    expect(sleepWithAbort).not.toHaveBeenCalled();
    expectNoProfileFailure(fixture);
  });

  const finalOutage = {
    message: "Invalid request",
    attempts: [
      {
        status: 422,
        details: { param: "mode", message: `Invalid value for 'mode': "HTTP 503"` },
      },
      { status: 503 },
    ],
  };
  it.each([
    [503, { message: 'Invalid request: {"status":"HTTP 503"}. Supported values are: low.' }],
    [503, { detail: 'Invalid request: "HTTP 429". Supported values are: low.' }],
    [503, finalOutage],
    [422, finalOutage],
    [
      422,
      {
        ...finalOutage,
        attempts: [
          {
            status: 422,
            details: { type: "unknown_parameter", message: "Unknown parameter: mode" },
          },
          { status: 503 },
        ],
      },
    ],
    [
      422,
      {
        ...finalOutage,
        attempts: [finalOutage.attempts[0], { details: "503 upstream returned an empty response" }],
      },
    ],
    [
      422,
      {
        ...finalOutage,
        attempts: [finalOutage.attempts[0], { message: "503 upstream returned an empty response" }],
      },
    ],
  ] as const)(
    "honors a final 503 and retry floor behind HTTP %i with %j",
    async (status, response) => {
      const error = new APIError(
        status,
        { type: "invalid_request_error", ...response },
        undefined,
        new Headers({ "retry-after": "2" }),
      );
      const fixture = await recoverAfterTransportDrop({
        ...projectProviderError(error),
        noTools: true,
        replaySafe: true,
        diagnostics: [],
        content: [],
      });
      expect(fixture.recovery).toMatchObject({
        action: "retry",
        lastRetryFailoverReason: "server_error",
      });
      expect(sleepWithAbort).toHaveBeenCalledExactlyOnceWith(2_000, undefined);
      expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledOnce();
      expectNoProfileFailure(fixture);
    },
  );

  it.each(["preview", "keys", "missing", "nested"] as const)(
    "ignores an earlier outage when the SDK lost the final attempt (%s)",
    async (loss) => {
      const busy = {
        status: loss === "nested" ? 429 : 503,
        details: "Too many concurrent requests",
      };
      const rejection = {
        status: 422,
        details: { param: "mode", message: "Unknown parameter: mode" },
      };
      const list = [
        ...(loss === "keys" || loss === "nested" ? Array.from({ length: 63 }, () => null) : []),
        loss === "preview" ? { ...busy, padding: "x".repeat(620) } : busy,
        loss === "missing" ? null : rejection,
      ];
      const attempts = loss === "nested" ? [{ details: { attempts: list } }] : list;
      const error = new APIError(
        400,
        { message: "Invalid request", attempts },
        undefined,
        new Headers(),
      );
      const preview = projectProviderError(error).errorBody;
      expect(preview).toContain("Too many concurrent requests");
      expect(preview).not.toContain("Unknown parameter");
      expect(preview?.endsWith("[truncated]")).toBe(loss === "preview");
      await expect(
        recoverAfterTransportDrop({
          ...promptError(error),
          noTools: true,
          replaySafe: true,
          content: [],
          diagnostics: [],
        }),
      ).rejects.toBe(error);
      expect(sleepWithAbort).not.toHaveBeenCalled();
    },
  );

  it.each(["Daily limit reached.", "Retry in 75 seconds."])(
    "respects a final 429 even when %s falls outside the classification preview",
    async (hint) => {
      const details = "status ".repeat(160) + hint;
      const error = new APIError(
        503,
        { attempts: [{ status: 429, details }] },
        undefined,
        new Headers({ "retry-after": "2" }),
      );
      const projected = projectProviderError(error);
      expect(projected.errorMessage).toContain(hint);
      expect(projected.errorBody).not.toContain(hint);
      const fixture = await recoverAfterTransportDrop({
        ...projected,
        noTools: true,
        replaySafe: true,
        providerRetryMaxDelayMs:
          SettingsManager.inMemory().getProviderRetrySettings().maxRetryDelayMs,
        content: [],
        diagnostics: [],
      });
      expectNoContinuation(fixture);
      expect(sleepWithAbort).not.toHaveBeenCalled();
    },
  );

  const daily = "Daily limit reached.";
  const mode = `Invalid value for 'mode': "ultra"`;
  const quotedWait = `Invalid value for 'mode': "retry in 75 seconds"`;
  it.each([
    [daily, undefined],
    ["Retry in 75 seconds.", undefined],
    ["Busy", daily],
    ["Busy", "Retry in 75 seconds."],
  ] as const)(
    "ignores a truncated attempt (%s) and keeps a separate wait (%s)",
    async (details, message) => {
      const attempts = [
        ...Array.from({ length: 63 }, () => null),
        { status: 429, details },
        { status: 429, details: "Short rate limit" },
      ];
      const error = new APIError(
        429,
        {
          message: "Invalid request",
          attempts: [{ status: 429, ...(message ? { message } : {}), details: [{ attempts }] }],
        },
        undefined,
        new Headers({ "retry-after": "2" }),
      );
      const preview = projectProviderError(error).errorBody;
      expect(preview).toContain(details);
      expect(preview).not.toContain("Short rate limit");
      const recovery = recoverAfterTransportDrop({
        ...promptError(error),
        noTools: true,
        replaySafe: true,
        providerRetryMaxDelayMs:
          SettingsManager.inMemory().getProviderRetrySettings().maxRetryDelayMs,
        content: [],
        diagnostics: [],
      });
      if (message) {
        await expect(recovery).rejects.toBe(error);
        expect(sleepWithAbort).not.toHaveBeenCalled();
        return;
      }
      const fixture = await recovery;
      expect(sleepWithAbort).toHaveBeenCalledExactlyOnceWith(2_000, undefined);
      expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledOnce();
    },
  );
  for (const placement of [
    "adjacent",
    "deep",
    "array",
    "enclosing",
    "encoded",
    "prefixed",
    "own-error",
    "child-error",
    "own-list",
    "response-body",
    "response-data",
  ]) {
    it.each([daily, "Retry in 75 seconds.", quotedWait])(
      `keeps the selected quota and wait (${placement}, %s)`,
      async (message) => {
        let attempt: Record<string, unknown> = {
          status: 429,
          message,
          details: { message: "Too many requests." },
        };
        if (placement === "response-body" || placement === "response-data") {
          const payload =
            placement === "response-body"
              ? { body: { message } }
              : { data: JSON.stringify({ message }) };
          attempt = { response: { statusCode: 429, ...payload } };
        } else if (placement === "array") {
          attempt = { status: 429, details: [{ message }] };
        } else if (placement === "deep") {
          // Five proxy attempts exceed the field reader's four-hop limit.
          attempt = { status: 429, details: message };
          for (let i = 0; i < 4; i++) {
            attempt = { status: 429, details: { attempts: [attempt] } };
          }
        } else if (placement !== "adjacent") {
          // Only selected attempts can set the delay. A proxy headline or
          // a superseded attempt must not turn a quoted wait into a stop.
          const proxy = {
            message: daily,
            attempts: [
              { status: 429, details: "Retry in 90 seconds." },
              { status: 429, details: "Too many requests." },
            ],
          };
          if (placement === "own-error" || placement === "child-error") {
            attempt = { status: 429, message, error: proxy };
            if (placement === "child-error") {
              attempt = { status: 429, details: { attempts: [attempt] } };
            }
          } else if (placement === "own-list") {
            attempt = { status: 429, message, attempts: proxy.attempts };
          } else if (placement === "prefixed") {
            const body = { ...proxy, message: "Retry in 75 seconds." };
            attempt.details = "Error: " + JSON.stringify(body);
          } else {
            attempt.details = placement === "encoded" ? JSON.stringify(proxy) : proxy;
          }
        }
        const error = new APIError(
          429,
          { attempts: [attempt] },
          undefined,
          new Headers({ "retry-after": "2" }),
        );
        const fixture = await recoverAfterTransportDrop({
          ...projectProviderError(error),
          noTools: true,
          replaySafe: true,
          providerRetryMaxDelayMs:
            SettingsManager.inMemory().getProviderRetrySettings().maxRetryDelayMs,
          content: [],
          diagnostics: [],
        });
        if (message === quotedWait) {
          expect(sleepWithAbort).toHaveBeenCalledExactlyOnceWith(2_000, undefined);
          expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledOnce();
        } else {
          expectNoContinuation(fixture);
          expect(sleepWithAbort).not.toHaveBeenCalled();
        }
      },
    );
  }
  for (const source of ["assistant", "prompt"]) {
    it.each([
      [
        "billing type",
        { type: "insufficient_balance", message: "Insufficient account balance" },
        true,
        0,
      ],
      [
        "billing code",
        { code: "insufficient_balance", message: "Insufficient account balance" },
        true,
        0,
      ],
      ["ambiguous balance", { message: "Insufficient account balance" }, true, 2_000],
      ["stale wait", { message: "Too many requests" }, false, 0],
      ["current wait", { message: "Retry in 6 seconds." }, false, 6_000],
    ] as const)(
      `uses current labels and reset timing on the ${source} path (%s)`,
      async (_kind, final, withHeader, delay) => {
        const headers = new Headers({
          "x-ratelimit-remaining-tokens": "0",
          "x-ratelimit-reset-tokens": "5m",
        });
        if (withHeader) {
          headers.set("retry-after", "2");
        }
        const error = new APIError(
          429,
          { message: "Retry in 2 seconds.", attempts: [{ status: 429, ...final }] },
          undefined,
          headers,
        );
        const recovery = recoverAfterTransportDrop({
          ...(source === "prompt"
            ? promptError(error)
            : { assistant: buildEmbeddedRunnerAssistant(projectProviderError(error)) }),
          noTools: true,
          replaySafe: true,
          providerRetryMaxDelayMs:
            SettingsManager.inMemory().getProviderRetrySettings().maxRetryDelayMs,
        });
        if (delay) {
          const result = await recovery;
          expect(result.continueFromCurrentTranscript).toHaveBeenCalledOnce();
          expect(sleepWithAbort).toHaveBeenCalledExactlyOnceWith(delay, undefined);
        } else {
          if (source === "prompt") {
            await expect(recovery).rejects.toBe(error);
          } else {
            expectNoContinuation(await recovery);
          }
          expect(sleepWithAbort).not.toHaveBeenCalled();
        }
      },
    );

    it.each([
      [undefined, `Invalid value for 'mode': "daily"`, true],
      ["Your credit balance is too low", "Too many requests", true],
      ["Too many requests", "Your credit balance is too low", false],
      [
        "Proxy failed",
        { error: { type: "insufficient_balance", message: "Insufficient account balance" } },
        false,
        429,
      ],
      [
        "Proxy failed",
        { error: { code: "insufficient_balance", message: "Insufficient account balance" } },
        false,
        429,
      ],
      ["Proxy failed", { error: { message: "Insufficient account balance" } }, true, 429],
      [undefined, `Invalid value for 'mode': "daily". Daily limit reached.`, false],
      [daily, mode, true],
      [
        undefined,
        { body: { attempts: [{ details: mode }, { status: 429, details: daily }] } },
        false,
        429,
      ],
      [
        undefined,
        { body: { attempts: [{ details: daily }, { status: 429, details: mode }] } },
        true,
        503,
      ],
      ["Busy", { body: { attempts: [{ status: 429, details: "Retry in 75 seconds." }] } }, false],
      ["Busy", mode + ". " + daily, false],
      [undefined, quotedWait, true],
      [undefined, JSON.stringify({ message: quotedWait }), true],
      [undefined, mode + ". Please retry in 75 seconds.", false],
      ["Please retry in 75 seconds.", mode, true],
      ["Busy", mode + ". Please retry in 75 seconds.", false],
    ] as const)(
      `schedules a selected 429 from the ${source} using only its own quota and timing (%s, %s)`,
      async (message, details, retry, status = 503) => {
        const error = new APIError(
          status,
          { ...(message ? { message } : {}), attempts: [{ status: 429, details }] },
          undefined,
          new Headers({ "retry-after": "2" }),
        );
        const original = error.message;
        const recovery = recoverAfterTransportDrop({
          ...(source === "prompt" ? promptError(error) : projectProviderError(error)),
          noTools: true,
          replaySafe: true,
          providerRetryMaxDelayMs:
            SettingsManager.inMemory().getProviderRetrySettings().maxRetryDelayMs,
          content: [],
          diagnostics: [],
        });
        if (!retry && source === "prompt") {
          // With no fallback, a terminal prompt failure rethrows the original SDK error.
          await expect(recovery).rejects.toBe(error);
          expect(error.message).toBe(original);
          expect(sleepWithAbort).not.toHaveBeenCalled();
          return;
        }
        const fixture = await recovery;
        expect(error.message).toBe(original);
        if (!retry) {
          expectNoContinuation(fixture);
          expect(sleepWithAbort).not.toHaveBeenCalled();
          return;
        }
        expect(fixture.recovery).toMatchObject({
          action: "retry",
          lastRetryFailoverReason: "rate_limit",
        });
        expect(sleepWithAbort).toHaveBeenCalledExactlyOnceWith(2_000, undefined);
        expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledOnce();
      },
    );
  }

  it("does not resend when the HTTP minimum outlives the assistant body preview", async () => {
    const error = new ProviderHttpError("Google Vertex API error (429): Resource exhausted", {
      status: 429,
      body: '{"error":{"message":"Resource exhausted","details":[{"truncated":"…',
      retryAfterMs: 75_000,
    });
    const assistant = buildEmbeddedRunnerAssistant({
      ...projectProviderError(error),
      provider: "google-vertex",
    });
    const fixture = await recoverAfterTransportDrop({
      assistant,
      replaySafe: true,
      noTools: true,
      providerRetryMaxDelayMs:
        SettingsManager.inMemory().getProviderRetrySettings().maxRetryDelayMs,
    });
    expectNoContinuation(fixture);
    expect(sleepWithAbort).not.toHaveBeenCalled();
    expect(assistant.retryAfterMs).toBe(75_000);
  });

  it("respects a typed minimum wait on a serialized SDK response list", async () => {
    const error = new APIError(
      429,
      [
        {
          details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" }],
          attempts: [
            {
              status: 429,
              details: { message: "Too many requests", details: [{ retryDelay: "2s" }] },
            },
          ],
        },
      ],
      undefined,
      new Headers({ "retry-after": "2" }),
    );
    expect(projectProviderError(error).retryAfterMs).toBe(75_000);
    await expect(
      recoverAfterTransportDrop({
        ...promptError(error),
        noTools: true,
        replaySafe: true,
        providerRetryMaxDelayMs:
          SettingsManager.inMemory().getProviderRetrySettings().maxRetryDelayMs,
        content: [],
        diagnostics: [],
      }),
    ).rejects.toBe(error);
    expect(sleepWithAbort).not.toHaveBeenCalled();
  });

  it.each(["body", "errorBody"])("paces a thrown 429 using its detached %s", async (key) => {
    for (const encoded of [false, true]) {
      for (const [headline, details, retry] of [
        [daily, "Too many requests", true],
        ["Busy", daily, false],
        ["Busy", "Retry in 75 seconds.", false],
        ["Retry in 75 seconds.", quotedWait, true],
      ] as const) {
        vi.mocked(sleepWithAbort).mockClear();
        const body = { attempts: [{ status: 429, details }] };
        const error = Object.assign(new Error(headline), {
          status: 503,
          headers: { "retry-after": "2" },
          [key]: encoded ? JSON.stringify(body) : body,
        });
        const recovery = recoverAfterTransportDrop({
          ...promptError(error),
          noTools: true,
          replaySafe: true,
          providerRetryMaxDelayMs:
            SettingsManager.inMemory().getProviderRetrySettings().maxRetryDelayMs,
          content: [],
          diagnostics: [],
        });
        if (retry) {
          const fixture = await recovery;
          expect(fixture.recovery).toMatchObject({
            action: "retry",
            lastRetryFailoverReason: "rate_limit",
          });
          expect(sleepWithAbort).toHaveBeenCalledExactlyOnceWith(2_000, undefined);
        } else {
          await expect(recovery).rejects.toBe(error);
          expect(sleepWithAbort).not.toHaveBeenCalled();
        }
        expect(error.message).toBe(headline);
      }
    }
  });

  it.each([
    [1, 2_000],
    [12, 12_000],
    [75, null],
  ] as const)(
    "paces SDK attempts with a %i-second delay behind a headline",
    async (seconds, expectedMs) => {
      const error = new APIError(
        429,
        {
          message: "Too many requests",
          attempts: [{ status: 429, details: { details: [{ retryDelay: seconds + "s" }] } }],
        },
        undefined,
        new Headers({ "retry-after": "2" }),
      );
      const recovery = recoverAfterTransportDrop({
        ...promptError(error),
        noTools: true,
        replaySafe: true,
        providerRetryMaxDelayMs:
          SettingsManager.inMemory().getProviderRetrySettings().maxRetryDelayMs,
        content: [],
        diagnostics: [],
      });
      if (expectedMs === null) {
        await expect(recovery).rejects.toBe(error);
        expect(sleepWithAbort).not.toHaveBeenCalled();
      } else {
        expect((await recovery).recovery).toMatchObject({ action: "retry" });
        expect(sleepWithAbort).toHaveBeenCalledExactlyOnceWith(expectedMs, undefined);
      }
    },
  );

  it.each(["status code (exceeded limit)", "Too Many Requests"])(
    "keeps a wrapper quota out of the selected wait after %s",
    async (label) => {
      const body = {
        message: daily,
        attempts: [
          { status: 429, details: { details: [{ retryDelay: "75s" }] } },
          {
            status: 429,
            details: { message: "Too many requests.", details: [{ retryDelay: "2s" }] },
          },
        ],
      };
      const error = new APIError(
        429,
        { message: label + "\n" + JSON.stringify(body) },
        undefined,
        new Headers(),
      );
      for (const source of [promptError(error), projectProviderError(error)]) {
        vi.mocked(sleepWithAbort).mockClear();
        const fixture = await recoverAfterTransportDrop({
          ...source,
          noTools: true,
          replaySafe: true,
          providerRetryMaxDelayMs:
            SettingsManager.inMemory().getProviderRetrySettings().maxRetryDelayMs,
          content: [],
          diagnostics: [],
        });
        expect(fixture.recovery).toMatchObject({
          action: "retry",
          lastRetryFailoverReason: "rate_limit",
        });
        expect(sleepWithAbort).toHaveBeenCalledExactlyOnceWith(2_000, undefined);
      }
    },
  );

  it.each([undefined, "Busy"])(
    "scopes structured delays before and after SDK projection (%s)",
    async (message) => {
      for (const delay of [undefined, "12s"]) {
        const attempts = [
          { status: 422, details: { param: "mode", received: { retryDelay: "75s" } } },
          {
            status: 429,
            details: {
              message: "Too many requests",
              details: delay
                ? [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: delay }]
                : [],
            },
          },
        ];
        const error = new APIError(
          503,
          { message, attempts },
          undefined,
          new Headers({ "retry-after": "2" }),
        );
        const projected = projectProviderError(error);
        const ms = delay ? 12_000 : 2_000;
        expect(projected.retryAfterMs).toBe(ms);
        for (const source of [promptError(error), projected]) {
          vi.mocked(sleepWithAbort).mockClear();
          const fixture = await recoverAfterTransportDrop({
            ...source,
            noTools: true,
            replaySafe: true,
            providerRetryMaxDelayMs:
              SettingsManager.inMemory().getProviderRetrySettings().maxRetryDelayMs,
            content: [],
            diagnostics: [],
          });
          expect(fixture.recovery).toMatchObject({
            action: "retry",
            lastRetryFailoverReason: "rate_limit",
          });
          expect(sleepWithAbort).toHaveBeenCalledExactlyOnceWith(ms, undefined);
        }
      }
    },
  );

  const pacingNow = Date.parse("2026-06-11T00:00:00.000Z");
  it.each<[number, TransportDropScenario, boolean?]>([
    [
      3_600_000,
      { errorMessage: "429 rate_limit_exceeded; Retry-After: 3600", diagnostics: [] },
      true,
    ],
    [
      11_054,
      {
        errorMessage: "429 requests per minute exceeded. Please try again in 11.054s.",
        diagnostics: [],
      },
      true,
    ],
    ...["8500", "invalid"].map((ms): [number, TransportDropScenario, boolean] => [
      ms === "invalid" ? 7000 : 8500,
      {
        errorMessage: "429 provider rate limit",
        errorBody: JSON.stringify({ headers: retryHeaders(ms) }),
        diagnostics: [],
      },
      true,
    ]),
    ...[0, 12].map((seconds): [number, TransportDropScenario] => [
      seconds ? 12_000 : 10_000,
      promptError(
        Object.assign(new Error("503 Service unavailable. Retry in 10 seconds."), {
          status: 503,
          body: JSON.stringify({
            attempts: [
              { status: 422, details: { message: "Unknown parameter: mode" } },
              {
                status: 503,
                details: { message: seconds ? "Retry in 12 seconds." : "Service unavailable." },
              },
            ],
          }),
        }),
      ),
    ]),
    [8500, promptError(providerError(new Headers(retryHeaders("8500"))))],
    [
      7000,
      promptError(providerError({ "Retry-After": "7", "retry-after-ms": "335" }, undefined, 503)),
    ],
    [
      8500,
      promptError(
        providerError(undefined, undefined, 429, { headers: { "retry-after-ms": "8500" } }),
      ),
    ],
    [11_054, promptError(providerError(undefined, "Please try again in 11.054s."))],
    [12_000, promptError(providerError({ "retry-after": "7" }, "Retry-After: 12"))],
    [
      65 * 60_000,
      {
        errorMessage: `429 rate_limit_exceeded; Retry-After: ${new Date(pacingNow + 65 * 60_000).toUTCString()}`,
      },
    ],
    [
      7000,
      projectProviderError(
        providerError(new Headers(retryHeaders("335")), "Please try again in 1s."),
      ),
    ],
  ])("honors a provider retry floor of %i ms (case %#)", async (delayMs, input, observeEvent) => {
    using clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(pacingNow);
    const fixture = await recoverAfterTransportDrop(input);
    expect(fixture.recovery.action).toBe("retry");
    expect(sleepWithAbort).toHaveBeenCalledExactlyOnceWith(delayMs, undefined);
    expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledOnce();
    if (observeEvent) {
      expect(fixture.recovery).toMatchObject({ lastRetryFailoverReason: "rate_limit" });
      expect(fixture.onAgentEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          stream: "run_status",
          data: expect.objectContaining({
            phase: "retrying",
            attempt: 2,
            maxAttempts: 16,
            reason: "rate_limit",
            retryAt: pacingNow + delayMs,
          }),
        }),
      );
    }
  });

  describe("over-cap rate limit after settled tool work", () => {
    const runId = "run:transport-drop";
    const overCap = {
      errorMessage:
        "429 Shared model rate limit. Retry-After: 30467.4 seconds exceeds maxRetryDelayMs=60000.",
      fallbackConfigured: true,
      isFinalFallbackAttempt: false,
      providerRetryMaxDelayMs: 60_000,
      diagnostics: [],
      content: [],
    } satisfies TransportDropScenario;
    beforeEach(() => registerAgentRunContext(runId, {}));
    afterEach(() => clearAgentRunContext(runId));

    it.each([402, 429])("continues after a thrown %i following settled tools", async (status) => {
      const message = status === 402 ? "402 insufficient credits" : overCap.errorMessage;
      await expect(
        recoverAfterTransportDrop({
          ...overCap,
          errorMessage: message,
          ...promptError(providerError(undefined, message, status)),
        }),
      ).rejects.toMatchObject({ reason: status === 402 ? "billing" : "rate_limit" });
      expect(getAgentRunContext(runId)?.transcriptContinuation).toBeDefined();
    });

    it("resumes settled tools when a thrown rate limit rotates profiles", async () => {
      const fixture = await recoverAfterTransportDrop({
        ...overCap,
        ...promptError(providerError(undefined, overCap.errorMessage)),
        nextProfileAvailable: true,
      });
      expect(fixture.recovery).toMatchObject({
        action: "retry",
        lastRetryFailoverReason: "rate_limit",
      });
      expect(fixture.markOwnedTranscriptRetry).toHaveBeenCalledOnce();
      expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledExactlyOnceWith({
        transcript: fixture.attempt.messagesSnapshot,
        unsettledTail: true,
      });
    });

    it.each([
      ["a finished command", {}, false],
      ["a command that still runs", { asyncStarted: true }, true],
      ["a command in a run without a model chain", { isFinalFallbackAttempt: undefined }, true],
      [
        "an HTTP 408 answer",
        { isFinalFallbackAttempt: undefined, errorMessage: "408 Request Timeout" },
        false,
      ],
    ])("decides whether to wait for the network after %s", async (_, scenario, waits) => {
      vi.mocked(isNetworkOffline).mockResolvedValueOnce(true);
      const effectiveModel = { baseUrl: "https://models.example.test/v1" } as Model;
      const { recovery, onAgentEvent } = await recoverAfterTransportDrop({
        fallbackConfigured: true,
        isFinalFallbackAttempt: false,
        effectiveModel,
        ...scenario,
      });
      vi.mocked(isNetworkOffline).mockReset().mockResolvedValue(false);
      expect(recovery.action).toBe("retry");
      const statuses = onAgentEvent.mock.calls.map(([event]) => event.data.reason);
      expect(statuses).toEqual([waits ? "offline" : "timeout"]);
    });

    it.each([
      ["after a command", {}],
      ["before any work", { noTools: true, replaySafe: true }],
    ])("does not check the network after a certificate error %s", async (_, scenario) => {
      vi.mocked(isNetworkOffline).mockClear().mockResolvedValueOnce(true);
      const { onAgentEvent } = await recoverAfterTransportDrop({
        fallbackConfigured: true,
        isFinalFallbackAttempt: false,
        effectiveModel: { baseUrl: "https://models.example.test/v1" } as Model,
        errorCode: "CERT_HAS_EXPIRED",
        ...scenario,
      });
      const checks = vi.mocked(isNetworkOffline).mock.calls.length;
      vi.mocked(isNetworkOffline).mockReset().mockResolvedValue(false);
      expect(checks).toBe(0);
      expect(onAgentEvent.mock.calls.map(([event]) => event.data.reason)).not.toContain("offline");
    });

    it("leaves an offline turn to the first model when the fallback's window is too small", async () => {
      const run = {
        errorMessage:
          "413 Request too large on tokens per minute (TPM): Limit 8000, Requested 8098",
        diagnostics: [],
        compactionEnabled: true,
        assertRecoveryActive: () => {},
      } satisfies TransportDropScenario;
      const online = await recoverAfterTransportDrop(run);
      expect(online.recovery.action).toBe("complete");
      Object.assign(getAgentRunContext(runId) ?? {}, {
        transcriptContinuation: { unsettledTail: true },
      });
      const modelWorkState = { hasModelWork: true, offline: Promise.resolve(true) };
      await expect(recoverAfterTransportDrop({ ...run, modelWorkState })).rejects.toMatchObject({
        name: "FailoverError",
        reason: "context_overflow",
      });
    });

    it.each([true, false])("lets the last model hand back if offline: %s", async (offline) => {
      const { recovery } = await recoverAfterTransportDrop({
        ...overCap,
        errorMessage: "402 insufficient credits",
        isFinalFallbackAttempt: true,
        modelWorkState: { hasModelWork: true, offline: Promise.resolve(offline) },
      });
      expect(recovery).toEqual({
        action: "proceed",
        ...(offline ? { settledToolContinuation: "model_fallback" } : {}),
      });
    });

    it("continues after a billing rejection following settled tools", async () => {
      const fixture = await recoverAfterTransportDrop({
        ...overCap,
        errorMessage: "402 insufficient credits",
      });
      expect(fixture.recovery).toMatchObject({ settledToolContinuation: "model_fallback" });
      await expect(handleAssistantFailureAfterRecovery(fixture, "billing")).rejects.toMatchObject({
        reason: "billing",
      });
    });

    it.each([{}, { asyncStarted: true }, { replaySafe: true, preToolText: "Checking now." }])(
      "hands settled tools to the next model: %j",
      async (scenario) => {
        const fixture = await recoverAfterTransportDrop({ ...overCap, ...scenario });
        expect(fixture.recovery).toEqual({
          action: "proceed",
          settledToolContinuation: "model_fallback",
        });
        expect(sleepWithAbort).not.toHaveBeenCalled();
        await expect(handleAssistantFailureAfterRecovery(fixture)).rejects.toMatchObject({
          name: "FailoverError",
          reason: "rate_limit",
          status: 429,
        });
        expect(fixture.failoverRetryController.advanceAuthProfile).not.toHaveBeenCalled();
        expect(getAgentRunContext(runId)?.transcriptContinuation).toEqual({ unsettledTail: false });
      },
    );

    it("hands off a recorded background launch while its command is running", async () => {
      backgroundCommand(runId);
      const fixture = await recoverAfterTransportDrop(overCap);
      expect(fixture.recovery).toHaveProperty("settledToolContinuation", "model_fallback");
    });

    it.each<[string, TransportDropScenario]>([
      ...unsettledBatches.filter(([, scenario]) => !scenario.asyncStarted),
      ["background work has no recorded result", { asyncStarted: true, missingToolResult: true }],
      ["the model yielded", { yieldDetected: true }],
      ["this is the final fallback candidate", { isFinalFallbackAttempt: true }],
      ["no model fallback is configured", { fallbackConfigured: false }],
      ["the run omits history", { promptMode: "none" }],
    ])("keeps the existing surfaced error when %s", async (_name, scenario) => {
      const fixture = await recoverAfterTransportDrop({ ...overCap, ...scenario });
      expect(fixture.recovery).toEqual({ action: "proceed" });
      expect(getAgentRunContext(runId)?.transcriptContinuation).toBeUndefined();
    });
  });

  describe("silent model after settled tool work", () => {
    const runId = "run:transport-drop";
    const silent = {
      terminal: {
        kind: "timeout",
        phase: "prompt",
        source: "idle",
        aborted: true,
        failure: {
          source: "prompt",
          error: Object.assign(new Error("LLM idle timeout (2s): no response from model"), {
            name: "AbortError",
          }),
        },
      },
      content: [],
      diagnostics: [],
      fallbackConfigured: true,
      isFinalFallbackAttempt: false,
    } satisfies TransportDropScenario;
    beforeEach(() => registerAgentRunContext(runId, {}));
    afterEach(() => clearAgentRunContext(runId));

    it("retries once, then hands the settled transcript to the next model", async () => {
      const fixture = await recoverAfterTransportDrop(silent);
      expect(fixture.recovery.action).toBe("retry");
      fixture.recovery = await fixture.recover();
      expect(fixture.recovery).toEqual({
        action: "proceed",
        settledToolContinuation: "model_fallback",
      });
      expect(fixture.failoverRetryController.transientRetryCount).toBe(1);
      expect(getAgentRunContext(runId)?.transcriptContinuation).toEqual({ unsettledTail: true });
      await expect(handleAssistantFailureAfterRecovery(fixture)).rejects.toMatchObject({
        name: "FailoverError",
        reason: "timeout",
      });
    });

    it("skips the retry when it would use the time reserved for the next model", async () => {
      const { recovery } = await recoverAfterTransportDrop({ ...silent, runTimeoutMs: 1_000 });
      expect(recovery).toEqual({ action: "proceed", settledToolContinuation: "model_fallback" });
    });

    it("waits for an ordinary background command but not for a started service", async () => {
      const scenario = { ...silent, providerRetryMaxRetries: 0 };
      const command = backgroundCommand(runId);
      const fixture = await recoverAfterTransportDrop(scenario);
      expectNoContinuation(fixture);
      expect(getAgentRunContext(runId)?.transcriptContinuation).toBeUndefined();
      command.independentService = true;
      expect((await recoverAfterTransportDrop(scenario)).recovery).toEqual({
        action: "proceed",
        settledToolContinuation: "model_fallback",
      });
    });

    it.each<[string, Partial<TransportDropScenario>, number]>([
      ["no fallback", { fallbackConfigured: false, isFinalFallbackAttempt: undefined }, 3],
      ["the last fallback", { isFinalFallbackAttempt: true }, 3],
      ["an explicit retry count", { providerRetryMaxRetries: 4 }, 5],
    ])("bounds requests with %s", async (_name, scenario, requests) => {
      expect((await countRequests({ ...silent, ...scenario })).requests).toBe(requests);
    });

    it.each<[string, TransportDropScenario]>([
      ...unsettledBatches,
      [
        "a tool timed out",
        { terminal: { kind: "timeout", phase: "tool_execution", source: "idle", aborted: true } },
      ],
      [
        "the run budget is spent",
        { terminal: { kind: "timeout", phase: "prompt", source: "run_budget", aborted: true } },
      ],
      ["the user stopped the run", { terminal: { kind: "aborted", source: "external" } }],
    ])("does not hand off when %s", async (_name, scenario) => {
      const fixture = await recoverAfterTransportDrop({ ...silent, ...scenario });
      expectNoContinuation(fixture);
      expect(getAgentRunContext(runId)?.transcriptContinuation).toBeUndefined();
    });
  });

  describe("provider refusal after settled tool work", () => {
    const runId = "run:transport-drop";
    const refusalOf = (category: string, provider = "anthropic") =>
      ({
        errorMessage: `Anthropic refusal (category: ${category}).`,
        diagnostics: [{ type: "provider_refusal", timestamp: 1, details: { provider, category } }],
        content: [],
        fallbackConfigured: true,
        isFinalFallbackAttempt: false,
      }) satisfies TransportDropScenario;
    beforeEach(() => registerAgentRunContext(runId, {}));
    afterEach(() => clearAgentRunContext(runId));

    it.each<[string, TransportDropScenario]>([
      ["finished tools", {}],
      ["finished read-only tools and progress", { replaySafe: true, preToolText: "Checking." }],
      ["an OpenAI cyber refusal", { ...refusalOf("cyber", "openai"), replaySafe: true }],
      ["streamed progress text", { preToolText: "Checking now." }],
      ...settledEffectsOwingReply.map(([name, priorEffects]): [string, TransportDropScenario] => [
        name,
        { priorEffects },
      ]),
    ])("hands the transcript to the next model after %s", async (_name, scenario) => {
      const fixture = await recoverAfterTransportDrop({ ...refusalOf("bio"), ...scenario });
      expect(fixture.recovery).toEqual({ action: "proceed", providerRefusalHandoff: true });
      expect(getAgentRunContext(runId)?.transcriptContinuation).toBeDefined();
      expect(sleepWithAbort).not.toHaveBeenCalled();
    });

    it.each([
      { evidence: "only the refused text", handsOff: true },
      { evidence: "an earlier final answer", handsOff: false },
    ])("decides from $evidence when partial text is refused", async ({ handsOff }) => {
      const text = "The note was sa";
      const fixture = await recoverAfterTransportDrop({
        ...refusalOf("bio"),
        content: [{ type: "text", text }],
        assistantTexts: [text],
        resolveReplyDelivery: async (_minimum, refused) =>
          handsOff && refused === 2 ? "missing" : "delivered",
      });
      expect(fixture.recovery).toEqual(
        handsOff ? { action: "proceed", providerRefusalHandoff: true } : { action: "proceed" },
      );
    });

    it.each(
      settledEffectsCoveringReply.filter(
        ([, { priorEffects }]) => priorEffects?.didDeliverSourceReplyViaMessageTool,
      ),
    )("does not answer again when partial text is refused after %s", async (_name, scenario) => {
      const text = "Anything el";
      const fixture = await recoverAfterTransportDrop({
        ...refusalOf("bio"),
        ...scenario,
        content: [{ type: "text", text }],
        assistantTexts: [text],
      });
      expect(fixture.recovery).toEqual({ action: "proceed" });
    });

    it("keeps an earlier recorded answer when a later response is refused", async () => {
      const fixture = await recoverAfterTransportDrop({
        ...refusalOf("bio"),
        postToolAnswer: "The note was saved.",
        content: [{ type: "text", text: "Anything" }],
        assistantTexts: ["The note was saved.", "Anything"],
      });
      expect(fixture.recovery).toEqual({ action: "proceed" });
    });

    it("waits for this run's background command, and only while it runs", async () => {
      const recover = async () => (await recoverAfterTransportDrop(refusalOf("bio"))).recovery;
      const command = backgroundCommand("another-run");
      expect(await recover()).toHaveProperty("providerRefusalHandoff", true);
      command.startedByRunId = runId;
      clearAgentRunContext(runId);
      registerAgentRunContext(runId, {});
      expect(await recover()).toEqual({ action: "proceed" });
      expect(getAgentRunContext(runId)?.transcriptContinuation).toBeUndefined();
      command.independentService = true;
      expect(await recover()).toHaveProperty("providerRefusalHandoff", true);
      delete command.independentService;
      clearAgentRunContext(runId);
      registerAgentRunContext(runId, {});
      expect(await recover()).toEqual({ action: "proceed" });
      markExited(command, 0, null, "completed");
      expect(await recover()).toHaveProperty("providerRefusalHandoff", true);
    });

    it.each<[string, TransportDropScenario]>([
      ...unsettledBatches,
      ...settledEffectsCoveringReply,
      ["the category ends the turn", refusalOf("reasoning_extraction")],
      ["Code Mode work is paused", { codeModeSuspended: true }],
      [
        "Code Mode work paused before the latest tools",
        { codeModeSuspended: "before_latest_batch" },
      ],
      ["no finished tools", { noTools: true }],
      ["this is the final fallback candidate", { isFinalFallbackAttempt: true }],
      ["no model fallback is configured", { fallbackConfigured: false }],
      ["the user stopped the run", { terminal: { kind: "aborted", source: "external" } }],
    ])("ends the turn with %s", async (_name, scenario) => {
      const fixture = await recoverAfterTransportDrop({ ...refusalOf("bio"), ...scenario });
      expect(fixture.recovery).toEqual({ action: "proceed" });
      expect(getAgentRunContext(runId)?.transcriptContinuation).toBeUndefined();
    });
  });

  it("surfaces over-cap rate limits after tool work without replay or rotation", async () => {
    const fixture = await recoverAfterTransportDrop({
      errorMessage: "429 rate_limit_exceeded; Retry-After: 9897",
      fallbackConfigured: true,
      replaySafe: false,
      providerRetryMaxDelayMs: 30_000,
      diagnostics: [],
    });
    expect(fixture.recovery.action).toBe("proceed");
    expect(sleepWithAbort).not.toHaveBeenCalled();
    expect(fixture.continueFromCurrentTranscript).not.toHaveBeenCalled();
    expect(await handleAssistantFailureAfterRecovery(fixture)).toMatchObject({ action: "proceed" });
    expect(fixture.failoverRetryController.advanceAuthProfile).not.toHaveBeenCalled();
    const [payload] = buildEmbeddedRunPayloads({ ...fixture.attempt, sessionKey: "cap-test" });
    expect(payload?.isError).toBe(true);
    expect(payload?.text).toContain("OpenAI (mock-1) is rate-limited.");
    expect(payload?.text).toContain("retry in 3 hours");
    expect(payload?.text).toContain("model picker");
  });

  it("exhausts sixteen rate-limited attempts with bounded history before rotation and failover", async () => {
    await using sessionPromptState = await createEmbeddedRunSessionPromptState({
      runParams: {
        sessionId: "retry-retention",
        sessionFile: "/tmp/retry-retention",
        sessionPersistence: "detached",
        workspaceDir: "/tmp/retry-retention",
        prompt: "Inspect the synthetic image.",
        runId: "retry-retention",
        timeoutMs: 60_000,
      },
      sessionAgentId: "main",
      resolvedSessionKey: "agent:main:retry-retention",
      lifecycleGeneration: "retry-retention",
      onInterrupt: () => {},
    });
    const fixture = await recoverAfterTransportDrop({
      errorMessage: "429 provider rate limit",
      diagnostics: [],
      content: [],
      replaySafe: true,
      noTools: true,
      continueFromCurrentTranscript: sessionPromptState.continueFromCurrentTranscript,
    });
    const histories: WeakRef<object>[] = [];
    const retainedBytes: number[] = [];
    const imageBytes = 128 * 1024;
    const replaceHistory = (retry: number) => {
      const history = {
        role: "user" as const,
        content: [
          {
            type: "image" as const,
            mimeType: "image/png",
            data: Buffer.alloc((imageBytes * 3) / 4, retry).toString("base64"),
          },
        ],
        timestamp: retry,
      };
      histories.push(new WeakRef(history));
      fixture.attempt.messagesSnapshot = [history, fixture.erroredAssistant];
    };
    const { failoverRetryController: failover } = fixture;
    expect(fixture.recovery.action).toBe("retry");
    for (let retry = 2; retry <= 15; retry++) {
      replaceHistory(retry);
      expect((await fixture.recover()).action).toBe("retry");
      fixture.continueFromCurrentTranscript.mockClear();
      if (retry === 2 || retry === 8 || retry === 15) {
        await nextTurn();
        forceFullGc();
        retainedBytes.push(histories.filter((history) => history.deref()).length * imageBytes);
      }
    }
    expect(retainedBytes).toEqual([imageBytes, imageBytes, imageBytes]);
    expect(failover.advanceAuthProfile).not.toHaveBeenCalled();
    expect(await fixture.recover()).toEqual({ action: "proceed" });
    expect(fixture.continueFromCurrentTranscript).not.toHaveBeenCalled();
    expect(fixture.onAgentEvent.mock.calls.map(([event]) => event.data.attempt)).toEqual([
      2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
    ]);
    await expect(handleAssistantFailureAfterRecovery(fixture, "rate_limit")).rejects.toMatchObject({
      name: "FailoverError",
      reason: "rate_limit",
      status: 429,
    });
    expect(failover.advanceAuthProfile).toHaveBeenCalledOnce();
  });

  it.each<[string, TransportDropScenario, boolean]>([
    ["no output after settled tools", { content: [] }, true],
    ["no output before work", { content: [], noTools: true, replaySafe: true }, true],
    ["partial reasoning", {}, false],
    ["a native harness thread", { content: [], pluginHarnessOwnsTransport: true }, false],
    ["an active lifecycle item", { content: [], activeCount: 1 }, false],
    [
      "a thrown prompt failure",
      { content: [], ...promptError(providerError(undefined, "429 provider rate limit")) },
      false,
    ],
  ])("replays the user turn after a rate limit with %s: %s", async (_name, scenario, replays) => {
    const fixture = await recoverAfterTransportDrop({
      errorMessage: "Rate limit reached on tokens per min (TPM). Please try again in 25ms.",
      diagnostics: [],
      ...scenario,
    });
    expect(fixture.recovery.action).toBe("retry");
    expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledExactlyOnceWith({
      messages: scenario.pluginHarnessOwnsTransport ? fixture.attempt.messagesSnapshot : undefined,
      unsettledTail: !replays,
      transcript: fixture.attempt.messagesSnapshot,
    });
  });

  it.each<[string, TransportDropScenario]>([
    ["WebSocket drop", {}],
    ["overload before work", { noTools: true, errorMessage: "server_overloaded", diagnostics: [] }],
    [
      "unresolved stream",
      { errorMessage: "Responses stream ended with unresolved tool calls", diagnostics: [] },
    ],
    ["settled failed batch", failedBatch()],
    ...[false, true].map((toolFailed): [string, TransportDropScenario] => [
      `idle timeout, tool failed=${toolFailed}`,
      {
        terminal: { kind: "timeout", phase: "prompt", source: "idle", aborted: true },
        ...(toolFailed ? failedBatch() : {}),
      },
    ]),
    ...[0, 1].map((activeCount): [string, TransportDropScenario] => [
      `parked Code Mode, active=${activeCount}`,
      { codeModeSuspended: true, activeCount },
    ]),
    ["uncertain outcomes", { activeCount: 1 }],
    ["mismatched failed summary", failedBatch("write")],
    [
      "parked failed batch",
      {
        activeCount: 1,
        codeModeSuspended: true,
        ...failedBatch(),
      },
    ],
    [
      "rate limit",
      { errorMessage: "429 rate limit exceeded; retry after 2 seconds", diagnostics: [] },
    ],
    ["visible partial response", { content: [{ type: "text", text: "Partial" }] }],
    [
      "terminal provider prompt error",
      {
        terminal: {
          kind: "failed",
          source: "prompt",
          error: Object.assign(
            new Error("Rate limit reached on tokens per min (TPM). Please try again in 2s."),
            { status: 429 },
          ),
        },
        diagnostics: [],
      },
    ],
  ])("continues the existing transcript after %s", async (_label, scenario) => {
    const fixture = await recoverAfterTransportDrop(scenario);
    expect(fixture.recovery).toMatchObject({
      action: "retry",
      ...(scenario.terminal?.kind === "timeout" ? { lastRetryFailoverReason: "timeout" } : {}),
    });
    expect(fixture.failoverRetryController.transientRetryCount).toBe(1);
    expect(fixture.markOwnedTranscriptRetry).toHaveBeenCalledOnce();
    expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledExactlyOnceWith({
      messages: undefined,
      unsettledTail: true,
      transcript: fixture.attempt.messagesSnapshot,
    });
    expectNoProfileFailure(fixture);
    expect(fixture.onAgentEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        stream: "run_status",
        data: expect.objectContaining({ phase: "retrying", retryAttempt: 1 }),
      }),
    );
  });

  it.each([
    ...outputLimitScenarios.flatMap((scenario) =>
      recoveryCases("output limit", scenario, [
        ...unsettledBatches,
        ["the attempt yielded", { yieldDetected: true }],
        ["the retry budget is disabled", { retryAvailable: false }],
        ["raw model runs cannot carry the continuation transcript", { modelRun: true }],
        ["prompt-free runs cannot carry the continuation transcript", { promptMode: "none" }],
        ["the run was cancelled", { terminal: { kind: "aborted", source: "external" } }],
        [
          "the run deadline expired",
          { terminal: { kind: "timeout", phase: "prompt", source: "run_budget" } },
        ],
      ]),
    ),
    ...recoveryCases(
      "overflow",
      {
        errorMessage: "Your input exceeds the context window of this model.",
        compactionEnabled: true,
        diagnostics: [],
      },
      unsettledBatches,
    ),
    ...recoveryCases(
      "idle timeout",
      { terminal: { kind: "timeout", phase: "prompt", source: "idle" } },
      [
        ...unsettledBatches,
        [
          "compaction timed out",
          { terminal: { kind: "timeout", phase: "compaction", source: "idle" } },
        ],
        [
          "tool execution timed out",
          { terminal: { kind: "timeout", phase: "tool_execution", source: "idle" } },
        ],
        [
          "the run deadline expired",
          { terminal: { kind: "timeout", phase: "prompt", source: "run_budget" } },
        ],
      ],
    ),
    ...recoveryCases("transport", {}, [
      ["the run was externally aborted", { terminal: { kind: "aborted", source: "external" } }],
      ["the run timed out", { terminal: { kind: "timeout", phase: "prompt", source: "runtime" } }],
      ["the attempt yielded", { yieldDetected: true }],
      ["the assistant error is not transient", { errorMessage: "invalid request: bad schema" }],
      [
        "a permanent WebSocket close has transient-looking reason text",
        {
          errorMessage: "WebSocket closed: policy reason included ECONNRESET",
          errorCode: WEBSOCKET_NON_RETRYABLE_CLOSE_ERROR_CODE,
          diagnostics: [],
        },
      ],
      ["Gateway storage is locked", { errorMessage: "database is locked", diagnostics: [] }],
      ["the provider requires authentication", { errorMessage: "401 unauthorized" }],
      [
        "the provider has exhausted its quota",
        { errorMessage: "429 insufficient_quota: current quota exhausted", diagnostics: [] },
      ],
      ["the continuation budget is spent", { retryAvailable: false }],
    ]),
  ])("keeps the replay gate closed: %s", async (_label, scenario) => {
    const fixture = await recoverAfterTransportDrop(scenario);
    expectNoContinuation(fixture);
    expect(fixture.failoverRetryController.transientRetryCount).toBe(0);
    expect(fixture.markOwnedTranscriptRetry).not.toHaveBeenCalled();
  });

  it("surfaces before_agent_run blocks with current carried usage", async () => {
    const historicalAssistant = buildEmbeddedRunnerAssistant({
      usage: createMockUsage(128_814, 3_000),
    });
    const carriedUsage = normalizeUsage(createMockUsage(42_000, 1_000));
    if (!carriedUsage) {
      throw new Error("expected normalized usage fixture");
    }
    const attempt = makeEmbeddedRunnerAttempt({
      modelAttempt: {
        provider: "openai",
        model: "synthetic-model",
        credentialSource: {
          kind: "direct",
          evidence: "environment",
          authorization: "ambient",
        },
      },
      terminal: {
        kind: "failed",
        source: "hook:before_agent_run",
        error: new Error("Blocked by before-run policy."),
      },
      lastAssistant: historicalAssistant,
      currentAttemptAssistant: undefined,
    });
    const input = terminalRecoveryInput("hook-block", attempt, historicalAssistant);
    const { setTerminalLifecycleMeta } = input.normalizedAttempt;
    const recovery = await recoverEmbeddedRunAttempt({
      ...input,
      lastRunPromptUsage: carriedUsage,
    } as never);

    expect(setTerminalLifecycleMeta).toHaveBeenCalledWith({
      replayInvalid: false,
      livenessState: "blocked",
    });
    expect(recovery).toMatchObject({
      action: "complete",
      result: {
        payloads: [{ text: "Blocked by before-run policy.", isError: true }],
        meta: {
          finalAssistantVisibleText: "Blocked by before-run policy.",
          finalAssistantRawText: "Blocked by before-run policy.",
          error: {
            kind: "hook_block",
            message: "Blocked by before-run policy.",
          },
          livenessState: "blocked",
          agentMeta: {
            credentialSource: {
              kind: "direct",
              evidence: "environment",
              authorization: "ambient",
            },
            lastCallUsage: { input: 42_000, output: 1_000, total: 43_000 },
            promptTokens: 42_000,
          },
        },
      },
    });
  });

  it("retries mid-turn after settled tools on HTTP 401 wrapping upstream 503 overload without poisoning auth", async () => {
    const auth503Message =
      '401: authentication failed (status=503): {"error":"Too many concurrent requests"}';
    const fixture = await recoverAfterTransportDrop({
      errorMessage: auth503Message,
      errorCode: "authentication_error",
      diagnostics: [],
      content: [],
      replaySafe: false,
    });

    expect(fixture.recovery).toMatchObject({
      action: "retry",
      authRetryPending: false,
      lastRetryFailoverReason: "overloaded",
    });
    expect(sleepWithAbort).toHaveBeenCalledOnce();
    expect(fixture.markOwnedTranscriptRetry).toHaveBeenCalledOnce();
    expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledExactlyOnceWith({
      messages: undefined,
      unsettledTail: false,
      transcript: fixture.attempt.messagesSnapshot,
    });
    expectNoProfileFailure(fixture);

    const exhausted = await recoverAfterTransportDrop({
      errorMessage: auth503Message,
      errorCode: "authentication_error",
      diagnostics: [],
      content: [],
      replaySafe: false,
      retryAvailable: false,
    });
    expectNoContinuation(exhausted);
    await expect(handleAssistantFailureAfterRecovery(exhausted)).resolves.toMatchObject({
      action: "proceed",
      assistantProfileFailureReason: null,
    });
    expectNoProfileFailure(exhausted);
  });

  it("bypasses prompt failover for an operation-scoped compaction failure", async () => {
    const promptFailover = vi.fn(async () => {
      throw new Error("prompt failover must not run");
    });
    const assistant = buildEmbeddedRunnerAssistant({
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: "tool-read", name: "read", arguments: {} }],
    });
    const messagesSnapshot = [
      assistant,
      { role: "toolResult", toolCallId: "tool-read", toolName: "read", isError: false },
    ] as never;
    const failoverRetryController = {
      resolveAuthProfileFailureReason: vi.fn(),
      advanceAuthProfile: vi.fn(),
      maybeMarkAuthProfileFailure: vi.fn(),
      maybeRetryTransient: vi.fn(),
      transientRetryCount: 0,
    };
    const attempt = makeEmbeddedRunnerAttempt({
      terminal: {
        kind: "failed",
        source: "compaction",
        error: new Error("unexpected status 404"),
      },
      messagesSnapshot,
      lastAssistant: assistant,
      currentAttemptAssistant: assistant,
      settledTurnFinalizationContext: {
        source: "openclaw-transcript",
        messages: messagesSnapshot,
      },
      replayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
      currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
      itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
    });
    const input = terminalRecoveryInput("compaction-failure", attempt, assistant);
    const runtime = {
      ...input.runtime,
      lastProfileId: "profile-1",
      pluginHarnessOwnsTransport: false,
    };
    const recovery = await recoverEmbeddedRunAttempt({
      ...input,
      runtime,
      runInput: {
        ...input.runInput,
        runParams: { ...input.runInput.runParams, config: {}, agentId: "main" },
      },
      preparedRuntime: {
        ...input.preparedRuntime,
        maybeRefreshRuntimeAuthForAuthError: promptFailover,
        snapshot: () => runtime,
      },
      failoverRetryController,
      compactionRuntime: disabledCompactionRuntime,
      contextRecoveryState: createEmbeddedRunContextRecoveryState(),
      lastRunPromptUsage: undefined,
      runtimeAuthRetry: false,
      codexAppServerRecoveryRetryAvailable: false,
      codexAppServerRecoveryRetries: 0,
      lastRetryFailoverReason: null,
      traceAttempts: [],
      sessionAgentId: "main",
    } as never);

    expect(recovery).toEqual({ action: "proceed" });
    expect(promptFailover).not.toHaveBeenCalled();
    expect(failoverRetryController.advanceAuthProfile).not.toHaveBeenCalled();
    expect(failoverRetryController.maybeMarkAuthProfileFailure).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "mid-turn settled tools via assistant errorCode",
      scenario: {
        errorCode: PREPARED_MODEL_RUNTIME_PUBLICATION_SUPERSEDED_CODE,
        errorMessage: "prepared model runtime publication was superseded for /tmp/agent",
        content: [],
        diagnostics: [],
      },
    },
    {
      name: "mid-turn settled tools via canonical superseded message without errorCode",
      scenario: {
        errorMessage: "prepared model runtime publication was superseded for /tmp/agent",
        content: [],
        diagnostics: [],
      },
    },
    {
      name: "mid-turn settled tools via wrapped promptError",
      scenario: {
        terminal: {
          kind: "failed" as const,
          source: "prompt" as const,
          error: new Error("lane task error", {
            cause: new PreparedModelRuntimePublicationSupersededError(
              "prepared model runtime publication was superseded for /tmp/agent",
            ),
          }),
        },
        content: [],
        diagnostics: [],
      },
    },
    {
      name: "replay-safe pre-tool call",
      scenario: {
        noTools: true,
        replaySafe: true,
        errorCode: PREPARED_MODEL_RUNTIME_PUBLICATION_SUPERSEDED_CODE,
        errorMessage: "prepared model runtime publication was superseded for /tmp/agent",
        content: [],
        diagnostics: [],
      },
    },
  ])(
    "requests a prepared runtime refresh when publication is superseded ($name)",
    async ({ scenario }) => {
      const { recovery } = await recoverAfterTransportDrop(scenario);
      expect(recovery).toEqual({ action: "refresh_runtime" });
    },
  );

  it.each([
    {
      name: "active unsettled tools",
      scenario: {
        activeCount: 1,
        errorCode: PREPARED_MODEL_RUNTIME_PUBLICATION_SUPERSEDED_CODE,
        errorMessage: "prepared model runtime publication was superseded for /tmp/agent",
        content: [],
        diagnostics: [],
      },
    },
    {
      name: "missing tool result",
      scenario: {
        missingToolResult: true,
        errorCode: PREPARED_MODEL_RUNTIME_PUBLICATION_SUPERSEDED_CODE,
        errorMessage: "prepared model runtime publication was superseded for /tmp/agent",
        content: [],
        diagnostics: [],
      },
    },
    {
      name: "external abort",
      scenario: {
        terminal: { kind: "aborted" as const, source: "external" as const },
        errorCode: PREPARED_MODEL_RUNTIME_PUBLICATION_SUPERSEDED_CODE,
        errorMessage: "prepared model runtime publication was superseded for /tmp/agent",
        content: [],
        diagnostics: [],
      },
    },
    {
      name: "retry cap exhausted",
      scenario: {
        preparedRuntimeSupersededRetries: MAX_PREPARED_RUNTIME_SUPERSEDED_RETRIES,
        errorCode: PREPARED_MODEL_RUNTIME_PUBLICATION_SUPERSEDED_CODE,
        errorMessage: "prepared model runtime publication was superseded for /tmp/agent",
        content: [],
        diagnostics: [],
      },
    },
  ])(
    "does not refresh a superseded prepared runtime when unsafe or exhausted ($name)",
    async ({ scenario }) => {
      const { recovery } = await recoverAfterTransportDrop(scenario);
      expect(recovery).toEqual({ action: "proceed" });
    },
  );
});
