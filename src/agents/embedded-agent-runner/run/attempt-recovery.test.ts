import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { WEBSOCKET_NON_RETRYABLE_CLOSE_ERROR_CODE } from "@openclaw/ai/diagnostics";
import { APIError } from "openai/core/error";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectProviderError } from "../../../../packages/ai/src/utils/provider-error.js";
import { loadBundledProviderPlugin } from "../../../../test/helpers/media-generation/bundled-provider-builders.js";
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
import {
  createCapturedPluginRegistration,
  requireRegisteredProvider,
} from "../../../test-utils/plugin-registration.js";
import { forceFullGc } from "../../../test-utils/retention.js";
import { addSession, deleteSession, markExited } from "../../bash-process-registry.js";
import { createProcessSessionFixture } from "../../bash-process-registry.test-helpers.js";
import type { PreparedProviderFailoverOwner } from "../../failover/provider-patterns.js";
import { PreparedModelRuntimePublicationSupersededError } from "../../prepared-model-runtime.errors.js";
import { createProviderHttpError } from "../../provider-http-errors.js";
import { SettingsManager } from "../../sessions/settings-manager.js";
import {
  buildEmbeddedRunnerAssistant,
  createMockUsage,
  makeEmbeddedRunnerAttempt,
} from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { normalizeUsage } from "../../usage.js";
import { log } from "../logger.js";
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

it.each([
  [403, "google_plan_permission_propagating", [2_000, 4_000, 8_000, 15_000, 30_000]],
  [503, "google_plan_unavailable", [2_000, 4_000]],
])(
  "uses the existing Google plan schedule for HTTP %d with quoted input",
  async (status, errorCode, delays) => {
    const { api, providers } = createCapturedPluginRegistration({ registrationMode: "discovery" });
    (await loadBundledProviderPlugin("google")).register(api);
    const providerOwner = requireRegisteredProvider(providers, "google");
    const assistant = buildEmbeddedRunnerAssistant({
      provider: "google",
      api: "google-interactions",
      stopReason: "error",
      errorMessage: `${status} Invalid value for mode: "Retry after 75s"`,
      errorCode,
      content: [],
    });
    const { requests } = await countRequests({
      assistant,
      providerOwner,
      noTools: true,
      replaySafe: true,
      providerRetryMaxRetries: delays.length,
      providerRetryMaxDelayMs: 60_000,
    });
    expect(requests).toBe(delays.length + 1);
    expect(vi.mocked(sleepWithAbort).mock.calls.map(([delay]) => delay)).toEqual(delays);
  },
);

it.each([
  { message: "503 Provider temporarily unavailable", confirmed: false },
  { message: '503 Invalid value for mode: "Retry after 75s"', confirmed: true },
])(
  "uses the external provider schedule as both wait and retry cap ($confirmed)",
  async ({ message, confirmed }) => {
    const retryDelaysMs = [2_000, 4_000] as const;
    const providerOwner = {
      id: "fixture-provider",
      classifyFailoverReason: () => ({
        reason: "server_error",
        retryDelaysMs,
        ...(confirmed && { retryScheduleSource: "structured" }),
      }),
    } satisfies PreparedProviderFailoverOwner;
    const { requests } = await countRequests({
      assistant: buildEmbeddedRunnerAssistant({
        provider: providerOwner.id,
        stopReason: "error",
        errorMessage: message,
        errorCode: "503",
        errorType: "api_error",
        content: [],
      }),
      providerOwner,
      noTools: true,
      replaySafe: true,
      providerRetryMaxRetries: 6,
      providerRetryMaxDelayMs: 60_000,
    });
    expect(requests).toBe(3);
    expect(vi.mocked(sleepWithAbort).mock.calls.map(([delay]) => delay)).toEqual(retryDelaysMs);
  },
);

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

  const rejectedParameter = {
    code: "unknown_parameter",
    error: "validation failed",
    received: { retryDelay: "75s" },
  };
  const busy = { message: "Resource exhausted" };
  it.each([
    ["direct rejection", JSON.stringify({ error: rejectedParameter }), false],
    [
      "coded value rejection",
      JSON.stringify({
        error: {
          type: "invalid_request_error",
          code: "invalid_value",
          param: "mode",
          message: 'Invalid value for mode: "Retry after 75s"',
        },
      }),
      false,
      429,
      2000,
      "invalid_value",
    ],
    [
      "coded rejection with an echoed context error",
      JSON.stringify({
        error: {
          type: "invalid_request_error",
          code: "invalid_value",
          param: "mode",
          message: 'Invalid value for mode: "Your input exceeds the context window of this model"',
        },
      }),
      false,
      503,
      2000,
      "invalid_value",
    ],
    [
      "outer message when nested error has only a detail",
      JSON.stringify({
        message: "Retry after 12s",
        error: { code: "service_unavailable", detail: "Regional capacity exhausted" },
      }),
      true,
      503,
      12000,
    ],
    [
      "competing records in a retained detail",
      JSON.stringify({
        error: {
          message: "Retry after 2s",
          details: [
            {
              details: [
                {
                  details: [
                    { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" },
                  ],
                },
                { message: "Resource exhausted" },
              ],
            },
          ],
        },
      }),
      true,
      503,
      2000,
    ],
    [
      "nested message overrides the outer error description",
      JSON.stringify({
        error_description: "Retry after 75s",
        error: { message: "Retry after 2s" },
      }),
      true,
    ],
    [
      "retry prose in a retained detail's nested error",
      JSON.stringify({ error: { details: { error: { message: "Retry after 12 seconds" } } } }),
      true,
      503,
      12000,
    ],
    [
      "retry prose in a single detail object",
      JSON.stringify({ error: { details: { message: "Retry after 12 seconds" } } }),
      true,
      503,
      12000,
    ],
    [
      "attempt rejection code takes precedence over its status-only error",
      JSON.stringify({
        attempts: [{ status: 503, code: "unknown_parameter", error: { status: "UNAVAILABLE" } }],
      }),
      false,
      503,
      2000,
      "unknown_parameter",
    ],
    [
      "stale outer headline when the final attempt supplies its own",
      JSON.stringify({
        error: {
          message: "Retry after 75 seconds",
          attempts: [{ status: 503, details: { error: { message: "Retry after 2 seconds" } } }],
        },
      }),
      true,
      503,
      2000,
    ],
    [
      "explicit rejection code in a retained detail",
      JSON.stringify({ error: { details: { error: { code: "unknown_parameter" } } } }),
      false,
      503,
      2000,
    ],
    [
      "stale daily-limit preview cannot veto selected rate limit retry",
      JSON.stringify({
        attempts: [
          {
            message: "Daily request limit reached",
            details: { error: { message: "Resource exhausted" } },
          },
        ],
      }),
      true,
      429,
    ],
    [
      "a daily limit in the selected error still vetoes the retry",
      JSON.stringify({
        attempts: [
          {
            message: "Resource exhausted",
            details: { error: { message: "Daily request limit reached" } },
          },
        ],
      }),
      false,
      429,
    ],
    [
      "only body wait in the outer message",
      JSON.stringify({ message: "Retry after 12s", error: { code: "service_unavailable" } }),
      true,
      503,
      12000,
    ],
    [
      "nested message without labels takes priority",
      JSON.stringify({ message: "Retry after 75s", error: { message: "Retry after 2s" } }),
      true,
      503,
      2000,
    ],
    [
      "conflicting records in ordinary error details",
      JSON.stringify({
        error: {
          message: "Retry after 2s",
          details: [
            {
              details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" }],
            },
            { message: "Resource exhausted" },
          ],
        },
      }),
      true,
      503,
      2000,
    ],
    [
      "wrapper prose beside a typed error",
      JSON.stringify({
        message: "Retry after 75s",
        error: { code: "service_unavailable", message: "Retry after 2s" },
      }),
      true,
      503,
      2000,
    ],
    [
      "stale quota type beside the active final error",
      JSON.stringify({
        attempts: [
          { status: 503, type: "usage_limit_reached", error: { code: "service_unavailable" } },
        ],
      }),
      true,
      503,
      2000,
    ],
    [
      "typed wait beside a status-bearing explanation",
      JSON.stringify({
        attempts: [
          {
            status: 503,
            details: [
              { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" },
              { status: 503, message: "Try again in 12s" },
            ],
          },
        ],
      }),
      true,
      503,
      12000,
    ],
    [
      "final attempt's active typed error beats its stale message",
      JSON.stringify({
        attempts: [
          {
            status: 503,
            error: { code: "service_unavailable" },
            message: JSON.stringify(rejectedParameter),
          },
        ],
      }),
      true,
    ],
    [
      "typed wait with an explanatory object on the final attempt",
      JSON.stringify({
        attempts: [
          {
            status: 503,
            details: [
              { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" },
              { message: "Try again in 12s" },
            ],
          },
        ],
      }),
      true,
      503,
      12000,
    ],
    [
      "decoded final attempt message carries a wait",
      JSON.stringify({
        attempts: [{ status: 503, message: JSON.stringify({ message: "Try again in 12s" }) }],
      }),
      true,
      503,
      12000,
    ],
    [
      "decoded final attempt message carries a rejection",
      JSON.stringify({ attempts: [{ status: 503, message: JSON.stringify(rejectedParameter) }] }),
      false,
    ],
    [
      "mixed final attempt details",
      JSON.stringify({
        attempts: [
          {
            status: 503,
            details: [
              { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" },
              "Resource exhausted",
            ],
          },
        ],
      }),
      true,
      503,
      12000,
    ],
    [
      "competing message attached to final attempt",
      JSON.stringify({
        attempts: [
          {
            status: 503,
            message: '503: [{"message":"Try again in 75s"},{"message":"Resource exhausted"}]',
            details: busy,
          },
        ],
      }),
      true,
    ],
    [
      "final attempt error",
      JSON.stringify({ attempts: [{ status: 503, error: { code: "unknown_parameter" } }] }),
      false,
    ],
    [
      "genuine detail-list string",
      JSON.stringify({ error: { details: ["Try again in 12s"] } }),
      true,
      503,
      12000,
    ],
    [
      "typed detail list on the final attempt",
      JSON.stringify({
        attempts: [
          {
            status: 503,
            details: [
              { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" },
              { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "RESOURCE_EXHAUSTED" },
            ],
          },
        ],
      }),
      true,
      503,
      12000,
    ],
    [
      "active error beside stale typed wait",
      JSON.stringify({
        error: { code: "service_unavailable", message: busy.message },
        message: JSON.stringify({
          details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" }],
        }),
      }),
      true,
    ],
    [
      "unselected records in final attempt details",
      JSON.stringify({
        attempts: [
          {
            status: 503,
            details: [
              {
                details: [
                  { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" },
                ],
              },
              busy,
            ],
          },
        ],
      }),
      true,
    ],
    [
      "genuine detail-list prose",
      JSON.stringify({ error: { details: [{ message: "Try again in 12s" }] } }),
      true,
      503,
      12000,
    ],
    [
      "active error beside a stale message",
      JSON.stringify({
        error: { code: "service_unavailable", message: busy.message },
        message: JSON.stringify(rejectedParameter),
      }),
      true,
    ],
    [
      "typed wait in a selected message",
      JSON.stringify({
        message: JSON.stringify({
          ...busy,
          details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" }],
        }),
      }),
      true,
      503,
      12000,
    ],
    [
      "provider error description",
      JSON.stringify({ error: "temporarily_unavailable", error_description: "Try again in 12s" }),
      true,
      503,
      12000,
    ],
    [
      "serialized competing message",
      JSON.stringify({
        message: '503: [{"message":"Try again in 75s"},{"message":"Resource exhausted"}]',
      }),
      true,
    ],
    [
      "nested detail selects a transient final response",
      JSON.stringify({
        type: "invalid_request_error",
        param: "mode",
        detail: { attempts: [{ status: 503, details: busy }] },
      }),
      true,
    ],
    [
      "direct detail rejection",
      JSON.stringify({
        detail: { ...rejectedParameter, message: "Request could not be processed" },
      }),
      false,
    ],
    [
      "stale wrapper usage type",
      JSON.stringify({
        error: { type: "usage_limit_reached", attempts: [{ status: 503, details: busy }] },
      }),
      true,
    ],
    [
      "independent structured detail",
      "503: " + JSON.stringify({ ...busy, detail: { message: "Try again in 12s" } }),
      true,
      503,
      12000,
    ],
    [
      "serialized competing detail",
      JSON.stringify({
        ...busy,
        detail: "503: " + JSON.stringify([{ message: "Try again in 75s" }, busy]),
      }),
      true,
    ],
    ["429 rejection", JSON.stringify({ error: rejectedParameter }), false, 429],
    ["ordinary 429", JSON.stringify(busy), true, 429],
    [
      "parsed wrapper with a transient final attempt",
      JSON.stringify({
        error: { ...rejectedParameter, attempts: [{ status: 503, details: busy }] },
      }),
      true,
    ],
    [
      "competing responses without a minimum",
      JSON.stringify([
        {
          ...busy,
          details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" }],
        },
        busy,
      ]),
      true,
      503,
      null,
    ],
    [
      "status-prefixed detail wait",
      "503: " + JSON.stringify({ ...busy, detail: "Try again in 12s" }),
      true,
      503,
      12000,
    ],
    ["status-prefixed rejection", "503: " + JSON.stringify(rejectedParameter), false],
    [
      "serialized error",
      JSON.stringify({ ...busy, error: "503: " + JSON.stringify(rejectedParameter) }),
      false,
    ],
    [
      "serialized errorBody",
      JSON.stringify({ ...busy, errorBody: "503: " + JSON.stringify(rejectedParameter) }),
      false,
    ],
    [
      "serialized wrapper with a transient final attempt",
      JSON.stringify({
        error: JSON.stringify({ ...rejectedParameter, attempts: [{ status: 503, details: busy }] }),
      }),
      true,
    ],
    [
      "competing responses",
      JSON.stringify([
        {
          ...busy,
          details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" }],
        },
        busy,
      ]),
      true,
    ],
    ["ordinary overload", JSON.stringify(busy), true],
  ] as const)(
    "schedules managed Vertex recovery from the selected response for %s",
    async (
      _label,
      body,
      retry,
      status = 503,
      expectedDelay: number | null = 2000,
      expectedCode?: string,
    ) => {
      const error = await createProviderHttpError(
        new Response(body, {
          status,
          headers: expectedDelay === null ? {} : { "retry-after": "2" },
        }),
        "Google Vertex AI API error",
        { includeRetryFloor: true },
      );
      const assistant = buildEmbeddedRunnerAssistant(
        projectProviderError(error, undefined, error.retryAfterMs ?? null),
      );
      const fixture = await recoverAfterTransportDrop({ assistant });
      if (expectedCode) {
        expect(assistant.errorCode).toBe(expectedCode);
      }
      expect(error.retryAfterMs).toBe(expectedDelay ?? undefined);
      if (retry) {
        expect(fixture.recovery.action).toBe("retry");
        if (expectedDelay === null) {
          expect(assistant.retryAfterMs).toBeUndefined();
          expect(sleepWithAbort).not.toHaveBeenCalledWith(75_000, undefined);
        } else {
          expect(sleepWithAbort).toHaveBeenCalledExactlyOnceWith(expectedDelay, undefined);
        }
        expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledOnce();
      } else {
        expect(fixture.recovery.action).toBe("proceed");
        expect(sleepWithAbort).not.toHaveBeenCalled();
        expect(fixture.continueFromCurrentTranscript).not.toHaveBeenCalled();
      }
    },
  );

  it.each([429, 503])("keeps context overflow through HTTP %s", async (status) => {
    const contextError = {
      code: "context_length_exceeded",
      type: "invalid_request_error",
      param: "messages",
      message: "Your input exceeds the context window of this model",
    };
    const error = await createProviderHttpError(
      Response.json({ error: contextError }, { status }),
      "Google Vertex AI API error",
      { includeRetryFloor: true },
    );
    const assistant = buildEmbeddedRunnerAssistant(
      projectProviderError(error, undefined, error.retryAfterMs ?? null),
    );
    expect.soft(error.code).toBe(contextError.code);
    expect.soft(assistant.errorCode).toBe(contextError.code);
    if (status === 503) {
      await expect(
        recoverAfterTransportDrop({ assistant, compactionEnabled: true }),
      ).rejects.toThrow("overflow compaction requested");
      expect(sleepWithAbort).not.toHaveBeenCalled();
    }
  });

  it.each([
    [75, "rate_limit"],
    [2, null],
  ] as const)("uses the resolved %ss wait for saved-account cooldown", async (seconds, reason) => {
    const error = await createProviderHttpError(
      Response.json(
        {
          error: {
            message: "Resource exhausted",
            details: [
              { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: seconds + "s" },
            ],
          },
        },
        { status: 429 },
      ),
      "Google Vertex AI API error",
      { includeRetryFloor: true },
    );
    const assistant = buildEmbeddedRunnerAssistant(
      projectProviderError(error, undefined, error.retryAfterMs ?? null),
    );
    expect(assistant.retryAfterMs).toBe(seconds * 1000);
    const fixture = await recoverAfterTransportDrop({
      assistant,
      authProfileFailurePolicy: "local_transient",
      retryAvailable: false,
    });
    await expect(handleAssistantFailureAfterRecovery(fixture)).resolves.toMatchObject({
      assistantProfileFailureReason: reason,
    });
  });

  it("uses the selected 2s wait over stale display text for saved-account cooldown", async () => {
    const error = await createProviderHttpError(
      Response.json(
        {
          attempts: [
            {
              message: "Retry after 75s",
              details: { error: { message: "Resource exhausted" } },
            },
          ],
        },
        { status: 429, headers: { "retry-after": "2" } },
      ),
      "Google Vertex AI API error",
      { includeRetryFloor: true },
    );
    const assistant = buildEmbeddedRunnerAssistant(
      projectProviderError(error, undefined, error.retryAfterMs ?? null),
    );
    expect(assistant.retryAfterMs).toBe(2000);
    expect(assistant.errorMessage).toContain("75s");
    const fixture = await recoverAfterTransportDrop({
      assistant,
      authProfileFailurePolicy: "local_transient",
      retryAvailable: false,
    });
    await expect(handleAssistantFailureAfterRecovery(fixture)).resolves.toMatchObject({
      assistantProfileFailureReason: null,
    });
  });

  it.each(
    (["error", "body", "data"] as const).flatMap((carrier) =>
      [
        { status: 503, projected: false, expected: 75_000 },
        { status: 503, projected: true, expected: 75_000 },
        { status: 429, projected: false, expected: 2_000 },
        { status: 429, projected: true, expected: 2_000 },
        {
          status: 429,
          projected: true,
          expected: 17_000,
          headlineDelay: "; retry after 17 seconds",
        },
      ].map((test) => Object.assign({ carrier }, test)),
    ),
  )(
    "paces primary SDK response.$carrier (status $status, projected $projected, waits $expected ms)",
    async ({ carrier, status, projected, expected, headlineDelay }) => {
      const message = "Provider temporarily unavailable";
      const diagnostic = {
        status,
        message,
        details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" }],
      };
      const error = Object.assign(new Error(message + (headlineDelay ?? "")), {
        status: 503,
        headers: { "retry-after": "2" },
        response: {
          status,
          [carrier]: carrier === "error" ? diagnostic : { error: diagnostic },
        },
      });
      const input = projected
        ? { assistant: buildEmbeddedRunnerAssistant(projectProviderError(error)) }
        : promptError(error);
      const fixture = await recoverAfterTransportDrop({
        ...input,
        noTools: true,
        replaySafe: true,
        providerRetryMaxRetries: 1,
        providerRetryMaxDelayMs: 80_000,
      });
      expect(fixture.recovery.action).toBe("retry");
      if (projected) {
        await expect(fixture.recover()).resolves.toMatchObject({ action: "proceed" });
      } else {
        await expect(fixture.recover()).rejects.toBe(error);
      }
      expect(sleepWithAbort).toHaveBeenCalledExactlyOnceWith(expected, undefined);
    },
  );

  it.each(
    [429, 503].flatMap((responseStatus) =>
      [false, true].flatMap((projected) =>
        [false, true].map((withBody) => ({ responseStatus, projected, withBody })),
      ),
    ),
  )(
    "paces recovery using headers from the active SDK response ($responseStatus, projected $projected, body $withBody)",
    async ({ responseStatus, projected, withBody }) => {
      const message = "503 Provider temporarily unavailable";
      const error = Object.assign(new Error(message), {
        status: 503,
        headers: new Headers({ "retry-after": "2" }),
        response: {
          status: responseStatus,
          headers: { "retry-after": "75" },
          ...(withBody && {
            error: { status: responseStatus, message: "Bounded response details" },
          }),
        },
      });
      const expected = responseStatus === 503 ? 75_000 : 2_000;
      const projection = projected ? projectProviderError(error) : undefined;
      if (projection && withBody) {
        expect(projection.errorBody).toContain("Bounded response details");
      }
      const fixture = await recoverAfterTransportDrop({
        ...(projection
          ? { assistant: buildEmbeddedRunnerAssistant(projection) }
          : promptError(error)),
        noTools: true,
        replaySafe: true,
        providerRetryMaxRetries: 1,
        providerRetryMaxDelayMs: 80_000,
      });
      expect(fixture.recovery.action).toBe("retry");
      if (projected) {
        await expect(fixture.recover()).resolves.toMatchObject({ action: "proceed" });
        expect.soft(projection?.retryAfterMs).toBe(expected);
      } else {
        await expect(fixture.recover()).rejects.toBe(error);
      }
      expect(sleepWithAbort).toHaveBeenCalledExactlyOnceWith(expected, undefined);
    },
  );

  it.each(
    (["error", "body", "data"] as const).flatMap((carrier) =>
      [
        { status: 503, dailyHeadline: false, retry: true },
        { status: 429, dailyHeadline: false, retry: false },
        { status: 503, dailyHeadline: true, retry: false },
      ].map((test) => Object.assign({ carrier }, test)),
    ),
  )(
    "uses the active SDK diagnosis for embedded quota recovery ($carrier, $status, daily headline $dailyHeadline)",
    async ({ carrier, status, dailyHeadline, retry }) => {
      const daily = "Daily request limit reached";
      const message = dailyHeadline ? `429 ${daily}` : "429 status code (no body)";
      const diagnostic = { status, message: daily };
      const error = Object.assign(new Error(message), {
        status: 429,
        headers: { "retry-after": "12" },
        response: { status, [carrier]: carrier === "error" ? diagnostic : { error: diagnostic } },
      });
      const projection = projectProviderError(error);
      expect(projection).toMatchObject({ retryAfterMs: 12_000 });
      expect(projection.errorBody).toContain(daily);
      expect(projection.errorMessage).toContain(daily);
      const { requests } = await countRequests({
        assistant: buildEmbeddedRunnerAssistant(projection),
        noTools: true,
        replaySafe: true,
        providerRetryMaxRetries: 1,
        providerRetryMaxDelayMs: 80_000,
      });
      expect(requests).toBe(retry ? 2 : 1);
      if (retry) {
        expect(sleepWithAbort).toHaveBeenCalledExactlyOnceWith(12_000, undefined);
      } else {
        expect(sleepWithAbort).not.toHaveBeenCalled();
      }
    },
  );

  it.each(
    (["error", "body", "data"] as const).flatMap((carrier) =>
      [false, true].flatMap((projected) =>
        [
          { responseStatus: 429, attemptStatus: 503, expected: 2_000 },
          { responseStatus: 503, attemptStatus: 503, expected: 75_000 },
          { responseStatus: 503, attemptStatus: 429, expected: 75_000 },
          { responseStatus: 503, attemptStatus: 429, direct: true, expected: 2_000 },
        ].map((test) => Object.assign({ carrier, projected }, test)),
      ),
    ),
  )(
    "paces SDK response.$carrier using its active transport and attempt ($responseStatus/$attemptStatus, direct $direct, projected $projected)",
    async ({ carrier, projected, responseStatus, attemptStatus, direct, expected }) => {
      const message = "Provider temporarily unavailable";
      const primary = { message, status: 503 };
      const attempt = { status: attemptStatus, message };
      const timing = {
        ...attempt,
        details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" }],
      };
      const error = Object.assign(new Error(message), {
        status: 503,
        headers: { "retry-after": "2" },
        errorBody:
          attemptStatus === 503
            ? primary
            : { ...primary, attempts: [{ ...attempt, details: attempt }] },
        response: {
          status: responseStatus,
          [carrier]: direct ? timing : { attempts: [{ ...attempt, details: timing }] },
        },
      });
      const projection = projected ? projectProviderError(error) : undefined;
      const fixture = await recoverAfterTransportDrop({
        ...(projection
          ? { assistant: buildEmbeddedRunnerAssistant(projection) }
          : promptError(error)),
        noTools: true,
        replaySafe: true,
        providerRetryMaxRetries: 1,
        providerRetryMaxDelayMs: 80_000,
      });
      expect(fixture.recovery.action).toBe("retry");
      if (projection) {
        await expect(fixture.recover()).resolves.toMatchObject({ action: "proceed" });
        expect.soft(projection.retryAfterMs).toBe(expected);
        expect(projection.errorBody).toContain(message);
      } else {
        await expect(fixture.recover()).rejects.toBe(error);
      }
      expect(sleepWithAbort).toHaveBeenCalledExactlyOnceWith(expected, undefined);
    },
  );

  it.each(
    (["error", "body", "data"] as const).flatMap((carrier) =>
      [false, true].flatMap((projected) =>
        [
          { name: "stale Google 429", code: 429, status: "RESOURCE_EXHAUSTED", wait: 2_000 },
          { name: "matching Google 503", code: 503, status: "UNAVAILABLE", wait: 75_000 },
          {
            name: "selected upstream Google 429",
            code: 429,
            status: "RESOURCE_EXHAUSTED",
            wait: 75_000,
            proxy: true,
          },
          { name: "application 429", code: 429, status: "APPLICATION_QUOTA", wait: 75_000 },
          { name: "unqualified code 429", code: 429, wait: 75_000 },
          { name: "inconsistent Google pair", code: 429, status: "UNAVAILABLE", wait: 75_000 },
          { name: "gRPC quota code", code: 8, status: "RESOURCE_EXHAUSTED", wait: 75_000 },
        ].map((test) => Object.assign({ carrier, projected }, test)),
      ),
    ),
  )(
    "paces matching-headline SDK companions ($name in response.$carrier, projected $projected)",
    async ({ carrier, projected, code, status, wait, proxy }) => {
      const message = "Provider temporarily unavailable";
      const label = { message, code, status };
      const diagnostic = {
        ...label,
        details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" }],
      };
      const primary = proxy
        ? { status: 503, attempts: [{ ...label, details: { error: label } }] }
        : { message };
      const companion = proxy
        ? { status: 503, attempts: [{ ...label, details: { error: diagnostic } }] }
        : diagnostic;
      const error = Object.assign(new Error(message), {
        status: 503,
        headers: { "retry-after": "2" },
        errorBody: primary,
        response: {
          status: 503,
          [carrier]: carrier === "error" ? companion : { error: companion },
        },
      });
      const projection = projected ? projectProviderError(error) : undefined;
      const scenario = {
        noTools: true,
        replaySafe: true,
        providerRetryMaxRetries: 1,
        providerRetryMaxDelayMs: wait,
      };
      if (projection) {
        const { requests } = await countRequests({
          ...scenario,
          assistant: buildEmbeddedRunnerAssistant(projection),
        });
        expect.soft(projection.retryAfterMs).toBe(wait);
        expect.soft(requests).toBe(2);
        expect(projection.errorBody).toContain(message);
      } else {
        const fixture = await recoverAfterTransportDrop({ ...scenario, ...promptError(error) });
        expect(fixture.recovery.action).toBe("retry");
        await expect(fixture.recover()).rejects.toBe(error);
      }
      expect(sleepWithAbort).toHaveBeenCalledExactlyOnceWith(wait, undefined);
    },
  );

  const googleQuota = { code: 429, status: "RESOURCE_EXHAUSTED" };
  const googleUnavailable = { code: 503, status: "UNAVAILABLE" };
  it.each(
    [
      { carrier: "error", shape: "direct" },
      { carrier: "error", shape: "wrapped" },
      { carrier: "body", shape: "direct" },
      { carrier: "body", shape: "serialized" },
      { carrier: "data", shape: "direct" },
      { carrier: "data", shape: "serialized" },
    ].flatMap((source) =>
      [false, true].flatMap((projected) =>
        [
          { name: "stale Google diagnostic", label: googleQuota, wait: 2_000 },
          {
            name: "stale Google envelope",
            envelope: googleQuota,
            label: googleUnavailable,
            wait: 2_000,
          },
          {
            name: "stale Google envelope with a matching upstream attempt",
            envelope: googleQuota,
            label: googleUnavailable,
            proxy: true,
            wait: 2_000,
          },
          {
            name: "stale Google carrier with a matching upstream attempt",
            carrierLabel: googleQuota,
            label: googleUnavailable,
            proxy: true,
            wait: 2_000,
          },
          {
            name: "matching Google envelope and diagnostic",
            envelope: googleUnavailable,
            label: googleUnavailable,
            wait: 75_000,
          },
          {
            name: "selected upstream Google 429",
            envelope: googleUnavailable,
            carrierLabel: googleUnavailable,
            label: googleQuota,
            proxy: true,
            wait: 75_000,
          },
          {
            name: "application code in the envelope and diagnostic",
            envelope: { code: 429, status: "APPLICATION_QUOTA" },
            label: { code: 429, status: "APPLICATION_QUOTA" },
            wait: 75_000,
          },
          { name: "unqualified application code", label: { code: 429 }, wait: 75_000 },
          {
            name: "inconsistent Google pair",
            label: { code: 429, status: "UNAVAILABLE" },
            wait: 75_000,
          },
          {
            name: "gRPC quota code",
            label: { code: 8, status: "RESOURCE_EXHAUSTED" },
            wait: 75_000,
          },
        ].map((test) => Object.assign({ ...source, projected }, test)),
      ),
    ),
  )(
    "paces the sole primary Google SDK response ($name, response.$carrier $shape, projected $projected)",
    async ({ carrier, shape, projected, label, envelope, carrierLabel, proxy, wait }) => {
      const message = "Provider temporarily unavailable";
      const diagnostic = {
        ...label,
        message,
        details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" }],
      };
      const payload = proxy
        ? { ...carrierLabel, attempts: [{ ...label, details: { error: diagnostic } }] }
        : diagnostic;
      // Keep the carrier's status on the primary record even when it wraps an attempt.
      const responseBody = shape === "direct" || proxy ? payload : { error: payload };
      const error = Object.assign(new Error(message), {
        status: 503,
        headers: { "retry-after": "2" },
        response: {
          ...(envelope ?? { status: 503 }),
          [carrier]: shape === "serialized" ? JSON.stringify(responseBody) : responseBody,
        },
      });
      const projection = projected ? projectProviderError(error) : undefined;
      const fixture = await recoverAfterTransportDrop({
        ...(projection
          ? { assistant: buildEmbeddedRunnerAssistant(projection) }
          : promptError(error)),
        noTools: true,
        replaySafe: true,
        providerRetryMaxRetries: 1,
        providerRetryMaxDelayMs: 80_000,
      });
      expect(fixture.recovery.action).toBe("retry");
      if (projection) {
        await expect(fixture.recover()).resolves.toMatchObject({ action: "proceed" });
        expect.soft(projection.retryAfterMs).toBe(wait);
        expect(projection.errorBody).toContain('"retryDelay":"75s"');
      } else {
        await expect(fixture.recover()).rejects.toBe(error);
      }
      expect(sleepWithAbort).toHaveBeenCalledExactlyOnceWith(wait, undefined);
    },
  );

  it.each(
    (["error", "body", "data"] as const).flatMap((carrier) =>
      [false, true].flatMap((projected) =>
        [
          { source: "headers", stale: false, wait: 75_000 },
          { source: "headers", stale: true, wait: 2_000 },
          { source: "unlabelled companion", stale: false, wait: 75_000 },
          { source: "unlabelled companion", stale: true, wait: 2_000 },
          { source: "selected upstream", stale: false, wait: 75_000 },
          { source: "selected upstream", stale: true, wait: 2_000 },
        ].map((test) => Object.assign({ carrier, projected }, test)),
      ),
    ),
  )(
    "applies Google SDK envelope status to $source (stale $stale, response.$carrier, projected $projected)",
    async ({ source, stale, carrier, projected, wait }) => {
      const message = "Provider temporarily unavailable";
      const headline = { message };
      const timing = {
        details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" }],
      };
      const upstream = (detail: object) => ({
        attempts: [
          { ...googleQuota, details: { error: { ...headline, ...googleQuota, ...detail } } },
        ],
      });
      const primary = source === "selected upstream" ? upstream({}) : headline;
      const companion =
        source === "selected upstream"
          ? upstream(timing)
          : source === "headers"
            ? headline
            : { ...headline, ...timing };
      const error = Object.assign(new Error(message), {
        status: 503,
        headers: { "retry-after": "2" },
        ...(source !== "headers" && { errorBody: primary }),
        response: {
          ...(stale ? googleQuota : googleUnavailable),
          ...(source === "headers" && { headers: new Headers({ "retry-after": "75" }) }),
          [carrier]: carrier === "error" ? companion : { error: companion },
        },
      });
      const projection = projected ? projectProviderError(error) : undefined;
      const fixture = await recoverAfterTransportDrop({
        ...(projection
          ? { assistant: buildEmbeddedRunnerAssistant(projection) }
          : promptError(error)),
        noTools: true,
        replaySafe: true,
        providerRetryMaxRetries: 1,
        providerRetryMaxDelayMs: 80_000,
      });
      expect(fixture.recovery.action).toBe("retry");
      if (projection) {
        await expect(fixture.recover()).resolves.toMatchObject({ action: "proceed" });
        expect.soft(projection.retryAfterMs).toBe(wait);
        expect(projection.errorBody).toContain(message);
      } else {
        await expect(fixture.recover()).rejects.toBe(error);
      }
      expect(sleepWithAbort).toHaveBeenCalledExactlyOnceWith(wait, undefined);
    },
  );

  it.each(
    [false, true].flatMap((projected) =>
      [
        { name: "stale numeric response", status: 503, envelope: { status: 429 } },
        { name: "stale Google response", status: 503, envelope: googleQuota },
        {
          name: "stale diagnostic inside a matching response",
          status: 503,
          envelope: { status: 503 },
        },
        { name: "matching quota", status: 429, envelope: { status: 429 } },
      ].map((test) => Object.assign({ projected }, test)),
    ),
  )(
    "paces active recovery without treating $name as new quota (projected $projected)",
    async ({ status, envelope, projected }) => {
      const retry = status === 503;
      const quotaMessage = "Monthly usage limit reached";
      const error = Object.assign(new Error(retry ? "503 status code (no body)" : quotaMessage), {
        status,
        headers: { "retry-after": "2" },
        response: {
          ...envelope,
          error: {
            ...googleQuota,
            type: "usage_limit_reached",
            message: quotaMessage,
            authorization: "Bearer synthetic-provider-credential",
            zPadding: "provider detail ".repeat(55),
          },
        },
      });
      const scenario = {
        noTools: true,
        replaySafe: true,
        providerRetryMaxRetries: 1,
        providerRetryMaxDelayMs: 80_000,
      };
      if (projected) {
        const projection = projectProviderError(error);
        const { requests } = await countRequests({
          ...scenario,
          assistant: buildEmbeddedRunnerAssistant(projection),
        });
        expect.soft(requests).toBe(retry ? 2 : 1);
        expect.soft(projection.errorType).toBe(retry ? undefined : "usage_limit_reached");
        expect.soft(projection.errorCode).toBe(retry ? "503" : "429");
        expect(projection.errorBody).toContain(quotaMessage);
        expect(projection.errorBody).toContain("[truncated]");
        expect(projection.errorBody?.length).toBeLessThan(520);
        expect(JSON.stringify(projection)).not.toContain("synthetic-provider-credential");
      } else if (retry) {
        const fixture = await recoverAfterTransportDrop({ ...scenario, ...promptError(error) });
        expect(fixture.recovery.action).toBe("retry");
        await expect(fixture.recover()).rejects.toBe(error);
      } else {
        await expect(
          recoverAfterTransportDrop({ ...scenario, ...promptError(error) }),
        ).rejects.toBe(error);
      }
      if (retry) {
        expect(sleepWithAbort).toHaveBeenCalledExactlyOnceWith(2_000, undefined);
      } else {
        expect(sleepWithAbort).not.toHaveBeenCalled();
      }
    },
  );

  const pacingNow = Date.parse("2026-06-11T00:00:00.000Z");
  const shortWait = { "retry-after": "2" };
  const rejectedBatch = JSON.stringify([
    { param: "mode", message: 'Invalid value: "Retry after 75s"' },
  ]);
  const rejectedWindow = 'Invalid value for mode: "daily request limit"';
  const projectedWindow = (error: Error): TransportDropScenario => ({
    assistant: buildEmbeddedRunnerAssistant({ ...projectProviderError(error), content: [] }),
  });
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
    [2000, promptError(providerError(shortWait, rejectedWindow))],
    [
      2000,
      promptError(
        new APIError(
          429,
          { param: "mode", message: 'Invalid value: "daily request limit"' },
          undefined,
          new Headers(shortWait),
        ),
      ),
    ],
    [
      2000,
      projectedWindow(
        providerError(
          shortWait,
          'Invalid value for mode: "retry after 75 seconds ' + "x".repeat(4030) + '"',
        ),
      ),
    ],
    [2000, projectedWindow(providerError(shortWait, rejectedWindow))],
    [
      2000,
      {
        assistant: buildEmbeddedRunnerAssistant({
          stopReason: "error",
          errorMessage: `429 Too many requests: ${rejectedBatch}`,
          errorBody: rejectedBatch,
          retryAfterMs: 2000,
        }),
      },
      true,
    ],
    [
      2000,
      projectedWindow(
        new APIError(
          429,
          {
            type: "invalid_request_error",
            param: "mode",
            message: 'Invalid value: {"sample":"daily request limit"}',
          },
          undefined,
          new Headers(shortWait),
        ),
      ),
    ],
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
      const onTranscriptContinuation = vi.fn();
      await expect(
        recoverAfterTransportDrop({
          ...overCap,
          onTranscriptContinuation,
          errorMessage: message,
          ...promptError(providerError(undefined, message, status)),
        }),
      ).rejects.toMatchObject({ reason: status === 402 ? "billing" : "rate_limit" });
      const handoff = getAgentRunContext(runId)?.transcriptContinuation;
      expect(handoff).toBeDefined();
      expect(onTranscriptContinuation).toHaveBeenCalledOnce();
      expect(onTranscriptContinuation.mock.calls[0]?.[0]).toBe(handoff);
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

    const exhaustedAccount = {
      ...overCap,
      errorMessage: "HTTP 429: Monthly usage limit reached. Retry-After: 30 seconds",
      errorType: "usage_limit_reached",
      nextProfileAvailable: true,
    } satisfies TransportDropScenario;

    it("continues from settled tools on the next account after a usage limit", async () => {
      const fixture = await recoverAfterTransportDrop(exhaustedAccount);
      await expect(handleAssistantFailureAfterRecovery(fixture)).resolves.toMatchObject({
        action: "retry",
        lastRetryFailoverReason: "rate_limit",
      });
      expect(fixture.failoverRetryController.advanceAuthProfile).toHaveBeenCalledOnce();
      expect(fixture.failoverRetryController.maybeMarkAuthProfileFailure).toHaveBeenCalledOnce();
      expect(fixture.markOwnedTranscriptRetry).toHaveBeenCalledOnce();
      expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledExactlyOnceWith({
        transcript: fixture.attempt.messagesSnapshot,
        unsettledTail: false,
      });
      expect(sleepWithAbort).not.toHaveBeenCalled();
    });

    const followUp = { role: "user", content: "Include the totals.", timestamp: 1 } as const;
    const steer = { ...followUp, __openclaw: { steerTargetRunId: runId } };
    it("keeps a same-run steer with the settled tools when an account runs out", async () => {
      const fixture = await recoverAfterTransportDrop({
        ...exhaustedAccount,
        afterToolMessages: [steer],
      });
      await expect(handleAssistantFailureAfterRecovery(fixture)).resolves.toMatchObject({
        action: "retry",
        lastRetryFailoverReason: "rate_limit",
      });
      expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledExactlyOnceWith({
        transcript: fixture.attempt.messagesSnapshot,
        unsettledTail: false,
      });
      expect(fixture.attempt.messagesSnapshot).toContainEqual(steer);
    });

    it.each([
      { label: "a pending answer" },
      { label: "a pending answer before a billing rejection", billing: true },
      { label: "a pending answer before an authentication rejection", auth: true },
      { label: "a pending answer after a read", replaySafe: true },
      { label: "a pending attachment", text: "MEDIA:https://example.test/result.png" },
      { label: "a sent answer", sent: true },
      { label: "tool commentary", commentary: true },
    ])("retries the new input after $label", async (scenario) => {
      const text = ("text" in scenario && scenario.text) || "Here is the previous result.";
      const prior = buildEmbeddedRunnerAssistant({
        stopReason: "commentary" in scenario ? "toolUse" : "stop",
        content: [{ type: "text", text }],
      });
      const fixture = await recoverAfterTransportDrop({
        ...exhaustedAccount,
        ...("billing" in scenario
          ? { errorType: "billing", errorMessage: "HTTP 402: insufficient credits" }
          : "auth" in scenario
            ? { errorType: "authentication_error", errorMessage: "HTTP 401: Invalid API key" }
            : {}),
        replaySafe: "replaySafe" in scenario,
        assistantTexts: [text],
        afterToolMessages: [prior, steer],
        answerSegments: [
          {
            textEnd: 1,
            messageEnd: 2,
            finalMessageStart: 2,
            lastAssistant: prior,
            sourceReplyDeliveryState: "sent" in scenario ? "delivered" : "missing",
          },
        ],
      });
      const outcome = await handleAssistantFailureAfterRecovery(fixture);
      expect(outcome.action).toBe("retry");
      expect(fixture.failoverRetryController.advanceAuthProfile).toHaveBeenCalledOnce();
      expect(fixture.onTranscriptContinuation).toHaveBeenCalledOnce();
    });

    it("stops when the latest input has its own delivered answer", async () => {
      const fixture = await recoverAfterTransportDrop({
        ...exhaustedAccount,
        afterToolMessages: [steer],
        priorEffects: { sourceReplyDeliveryState: "delivered" },
      });
      const outcome = await handleAssistantFailureAfterRecovery(fixture);
      expect(outcome.action).toBe("proceed");
      expect(fixture.onTranscriptContinuation).not.toHaveBeenCalled();
      expect(fixture.failoverRetryController.advanceAuthProfile).not.toHaveBeenCalled();
      expect(fixture.continueFromCurrentTranscript).not.toHaveBeenCalled();
    });

    const ordinaryTurn = { ...followUp, __openclaw: { runId } };
    const otherSteer = { ...followUp, __openclaw: { steerTargetRunId: "other" } };
    it.each<[string, TransportDropScenario]>([
      ["a different turn", { afterToolMessages: [followUp, steer] }],
      ["an ordinary input tagged with the same run", { afterToolMessages: [ordinaryTurn] }],
      ["another run's steer", { afterToolMessages: [otherSteer] }],
      ["an incomplete tool batch", { afterToolMessages: [steer], missingToolResult: true }],
      ["an active tool", { afterToolMessages: [steer], activeCount: 1 }],
    ])("does not carry tool results across %s", async (_, scenario) => {
      const fixture = await recoverAfterTransportDrop({ ...exhaustedAccount, ...scenario });
      expect(fixture.recovery).toEqual({ action: "proceed" });
      expect(fixture.continueFromCurrentTranscript).not.toHaveBeenCalled();
      expect(getAgentRunContext(runId)?.transcriptContinuation).toBeUndefined();
    });

    it("records both exhausted accounts and hands off without trying a third", async () => {
      using decisions = vi.spyOn(log, "warn").mockImplementation(() => {});
      const fixture = await recoverAfterTransportDrop(exhaustedAccount);
      await expect(handleAssistantFailureAfterRecovery(fixture)).resolves.toMatchObject({
        action: "retry",
      });
      const recovery = await fixture.recover();
      await expect(
        handleAssistantFailureAfterRecovery({ ...fixture, recovery }, "rate_limit"),
      ).rejects.toMatchObject({ reason: "rate_limit", status: 429 });
      expect(fixture.failoverRetryController.advanceAuthProfile).toHaveBeenCalledOnce();
      expect(fixture.failoverRetryController.maybeMarkAuthProfileFailure).toHaveBeenCalledTimes(2);
      for (const decision of ["rotate_profile", "fallback_model"]) {
        expect(decisions).toHaveBeenCalledWith(
          "embedded run failover decision",
          expect.objectContaining({ decision, profileRotationCount: 1 }),
        );
      }
      expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledOnce();
      expect(getAgentRunContext(runId)?.transcriptContinuation).toEqual({ unsettledTail: false });
    });

    it("hands the same settled tools to the backup when no account remains", async () => {
      const fixture = await recoverAfterTransportDrop({
        ...exhaustedAccount,
        nextProfileAvailable: false,
      });
      await expect(handleAssistantFailureAfterRecovery(fixture)).rejects.toMatchObject({
        reason: "rate_limit",
        status: 429,
      });
      expect(fixture.failoverRetryController.advanceAuthProfile).toHaveBeenCalledOnce();
      expect(fixture.failoverRetryController.maybeMarkAuthProfileFailure).toHaveBeenCalledOnce();
      expect(getAgentRunContext(runId)?.transcriptContinuation).toEqual({ unsettledTail: false });
    });

    it.each([
      { errorMessage: "429 Organization-wide usage limit reached" },
      { errorMessage: "429 Organization-wide monthly usage limit reached" },
      { errorMessage: "429 Organization-wide monthly allowance exhausted" },
      { errorMessage: "429 Project monthly limit reached" },
      { errorMessage: "429 Organization spending limit exceeded" },
      { errorMessage: "429 Your organization has reached its monthly usage limit" },
      {
        errorMessage: "HTTP 429: Usage limit reached",
        errorBody: JSON.stringify({
          detail: "Your organization has reached its monthly usage limit",
        }),
      },
      {
        errorMessage: "HTTP 429: Usage limit reached",
        errorBody: JSON.stringify({ detail: "Organization-wide monthly usage limit reached" }),
      },
      {
        errorMessage: "HTTP 429: Usage limit reached",
        errorBody: JSON.stringify({ detail: "Organization-wide usage limit reached" }),
      },
      { content: [{ type: "text", text: "Partial answer" }] },
    ] satisfies TransportDropScenario[])("skips account rotation for %j", async (scenario) => {
      const fixture = await recoverAfterTransportDrop({ ...exhaustedAccount, ...scenario });
      await expect(handleAssistantFailureAfterRecovery(fixture)).rejects.toMatchObject({
        reason: "rate_limit",
      });
      expect(fixture.failoverRetryController.advanceAuthProfile).not.toHaveBeenCalled();
      expect(fixture.continueFromCurrentTranscript).not.toHaveBeenCalled();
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
        expect(fixture.onTranscriptContinuation).toHaveBeenCalledExactlyOnceWith(
          getAgentRunContext(runId)?.transcriptContinuation,
        );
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

  describe("temporary provider failure after settled tool work", () => {
    const runId = "run:transport-drop";
    const overloaded = {
      errorMessage: "503 server_is_overloaded; Retry-After: 320",
      diagnostics: [],
      content: [],
      fallbackConfigured: true,
      isFinalFallbackAttempt: false,
    } satisfies TransportDropScenario;
    const nvidiaRejection = (detail: string): TransportDropScenario => {
      const errorBody = JSON.stringify({ detail });
      return {
        assistant: buildEmbeddedRunnerAssistant({
          provider: "nvidia",
          stopReason: "error",
          errorMessage: `400 ${errorBody}`,
          errorBody,
        }),
      };
    };
    beforeEach(() => registerAgentRunContext(runId, {}));
    afterEach(() => clearAgentRunContext(runId));

    it.each<[string, TransportDropScenario, string]>([
      ["an overload with a long stated wait", {}, "overloaded"],
      [
        "an outage the provider reports as HTTP 400",
        nvidiaRejection("Function id 'sample': DEGRADED function cannot be invoked"),
        "server_error",
      ],
      [
        "a server error without retries",
        { errorMessage: "500 internal server error", retryAvailable: false },
        "server_error",
      ],
      [
        "a dropped connection without retries",
        { errorMessage: "WebSocket error", diagnostics: undefined, retryAvailable: false },
        "timeout",
      ],
      ...settledEffectsOwingReply.map(
        ([name, priorEffects]): [string, TransportDropScenario, string] => [
          name,
          { priorEffects },
          "overloaded",
        ],
      ),
    ])("hands the transcript to the next model after %s", async (_name, scenario, reason) => {
      const fixture = await recoverAfterTransportDrop({ ...overloaded, ...scenario });
      expect(fixture.recovery).toEqual({
        action: "proceed",
        settledToolContinuation: "model_fallback",
      });
      expect(getAgentRunContext(runId)?.transcriptContinuation).toBeDefined();
      expect(sleepWithAbort).not.toHaveBeenCalled();
      await expect(handleAssistantFailureAfterRecovery(fixture)).rejects.toMatchObject({
        name: "FailoverError",
        reason,
      });
    });

    it("continues from the recorded results when another account takes over", async () => {
      const fixture = await recoverAfterTransportDrop({
        ...overloaded,
        nextProfileAvailable: true,
      });
      await expect(handleAssistantFailureAfterRecovery(fixture)).resolves.toMatchObject({
        action: "retry",
      });
      expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledOnce();
    });

    it("hands off a thrown overload", async () => {
      await expect(
        recoverAfterTransportDrop({
          ...overloaded,
          ...promptError(providerError({ "retry-after": "320" }, "server_is_overloaded", 503)),
        }),
      ).rejects.toMatchObject({ reason: "overloaded" });
      expect(getAgentRunContext(runId)?.transcriptContinuation).toBeDefined();
    });

    it.each([
      { delivery: "owed", continuation: "model_fallback" },
      { delivery: "delivered", continuation: undefined },
    ] as const)(
      "after a short overload retry, respects a reply that is $delivery",
      async ({ delivery, continuation }) => {
        const fixture = await recoverAfterTransportDrop({
          ...overloaded,
          errorMessage: "503 server_is_overloaded; Retry-After: 2",
          providerRetryMaxRetries: 1,
          ...(delivery === "delivered" ? { resolveReplyDelivery: async () => delivery } : {}),
        });
        expect(fixture.recovery.action).toBe("retry");
        expect(getAgentRunContext(runId)?.transcriptContinuation).toBeUndefined();
        fixture.attempt.currentAttemptReplayMetadata = {
          hadPotentialSideEffects: false,
          replaySafe: true,
        };
        const retried = await fixture.recover();
        expect(retried.action).toBe("proceed");
        expect("settledToolContinuation" in retried && retried.settledToolContinuation).toBe(
          continuation ?? false,
        );
        expect(Boolean(getAgentRunContext(runId)?.transcriptContinuation)).toBe(
          continuation !== undefined,
        );
      },
    );

    it("moves on instead of using a configured long wait when a backup can continue", async () => {
      const longWait = { ...overloaded, providerRetryMaxDelayMs: 900_000 };
      expect((await recoverAfterTransportDrop(longWait)).recovery.action).toBe("proceed");
      const solo = await recoverAfterTransportDrop({ ...longWait, fallbackConfigured: false });
      expect(solo.recovery.action).toBe("retry");
    });

    it("keeps an ordinary replay after read-only tools", async () => {
      const fixture = await recoverAfterTransportDrop({ ...overloaded, replaySafe: true });
      expect(getAgentRunContext(runId)?.transcriptContinuation).toBeUndefined();
      await expect(handleAssistantFailureAfterRecovery(fixture)).rejects.toMatchObject({
        reason: "overloaded",
      });
    });

    it("does not hand off while this run's command is running", async () => {
      backgroundCommand(runId);
      expectNoContinuation(await recoverAfterTransportDrop(overloaded));
      expect(getAgentRunContext(runId)?.transcriptContinuation).toBeUndefined();
    });

    it.each<[string, TransportDropScenario]>([
      ...unsettledBatches,
      ...settledEffectsCoveringReply,
      ["Code Mode work is paused", { codeModeSuspended: true }],
      ["an answer was already written", { postToolAnswer: "The note was saved." }],
      ["this is the final fallback candidate", { isFinalFallbackAttempt: true }],
      ["no model fallback is configured", { fallbackConfigured: false }],
      ["the user stopped the run", { terminal: { kind: "aborted", source: "external" } }],
      ["the request is malformed", { errorMessage: "400 invalid request: bad schema" }],
      [
        "the same provider rejects a malformed request",
        nvidiaRejection("Invalid schema for function 'lookup': parameters must be an object"),
      ],
    ])("keeps the surfaced error when %s", async (_name, scenario) => {
      const fixture = await recoverAfterTransportDrop({ ...overloaded, ...scenario });
      expect(fixture.recovery).not.toHaveProperty("settledToolContinuation", "model_fallback");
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

    it("does not switch models once the reply was delivered, even after a retry", async () => {
      const fixture = await recoverAfterTransportDrop({
        ...silent,
        providerRetryMaxRetries: 0,
        resolveReplyDelivery: async () => "delivered",
      });
      expectNoContinuation(fixture);
      fixture.attempt.currentAttemptReplayMetadata = {
        hadPotentialSideEffects: false,
        replaySafe: true,
      };
      expect(await fixture.recover()).toEqual({ action: "proceed" });
      expect(getAgentRunContext(runId)?.transcriptContinuation).toBeUndefined();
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

  it("continues the latest input across a second refresh before any new tool starts", async () => {
    const prior = buildEmbeddedRunnerAssistant({
      stopReason: "stop",
      content: [{ type: "text", text: "The note was saved." }],
    });
    const { recovery } = await recoverAfterTransportDrop({
      noTools: true,
      replaySafe: true,
      errorCode: PREPARED_MODEL_RUNTIME_PUBLICATION_SUPERSEDED_CODE,
      errorMessage: "prepared model runtime publication was superseded",
      content: [],
      diagnostics: [],
      afterToolMessages: [prior, { role: "user", content: "Include the totals.", timestamp: 3 }],
      answerSegments: [{ textEnd: 1, messageEnd: 1, finalMessageStart: 1, lastAssistant: prior }],
    });
    expect(recovery.action).toBe("refresh_runtime");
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
