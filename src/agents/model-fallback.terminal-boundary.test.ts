import { ACPX_STALE_HANDLE, AcpRuntimeError } from "@openclaw/acp-core/runtime/errors";
import { AgentProfilesError } from "agentprofiles";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { captureSessionEventConfigPolicy } from "../auto-reply/reply/session-event-policy.js";
import {
  SessionDeliveryGenerationRevokedError,
  SessionDeliveryGenerationUnavailableError,
} from "../config/sessions/session-delivery-generation-errors.js";
import { SessionEntryChangedDuringReadError } from "../config/sessions/session-entry-read-errors.js";
import {
  decodeSessionTranscriptWorkerReadError,
  encodeSessionTranscriptWorkerError,
  sessionHistoryCleanupError,
} from "../config/sessions/session-history-worker-errors.js";
import {
  SessionEntryLifecycleUpsertConflictError,
  SqliteSessionMutationConflictError,
  SqliteTranscriptMutationConflictError,
} from "../config/sessions/session-mutation-conflict-error.js";
import { SessionTranscriptReadFenceError } from "../config/sessions/session-transcript-read-fence-error.js";
import { SessionWorkStartChangedError } from "../config/sessions/work-start-error.js";
import { createSuiteLogPathTracker } from "../logging/log-test-helpers.js";
import { flushLogger, resetLogger, setLoggerOverride } from "../logging/logger.js";
import { loggingState } from "../logging/state.js";
import { createDiagnosticLogRecordCapture } from "../logging/test-helpers/diagnostic-log-capture.js";
import { createError, identifyError } from "../state/openclaw-state-worker-error-identity.js";
import { WorkerNodeLostError } from "../worker/worker-node-loss.js";
import {
  AgentRunTerminalOutcomeError,
  findAgentRunTerminalOutcome,
} from "./agent-run-terminal-error.js";
import {
  FailoverError,
  findCliTerminalStopError,
  findCliTimeoutError,
  resolveModelFallbackError,
} from "./failover-error.js";
import {
  AgentHarnessModelRequestPolicyError,
  AgentHarnessPreflightError,
  recordAgentHarnessPreflightOwner,
  SessionControllerAdmissionRequiredError,
} from "./harness/errors.js";
import {
  type ModelFallbackStepHandler,
  runFallbackAttempt,
  shouldDiscardDeferredSessionSuspension,
} from "./model-fallback-attempt.js";
import { runWithModelFallback } from "./model-fallback-runner.js";
import { recordModelFallbackStop as recordLightweightStop } from "./model-fallback-stop.js";
import { prepareCandidateModelProfile } from "./model-profile-selection.js";
import {
  PreparedModelRuntimePluginGenerationSupersededError,
  PreparedModelRuntimePublicationSupersededError,
} from "./prepared-model-runtime-admission-errors.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
  createSessionPlacementSettlementClosedAbortError,
  isSessionPlacementSettlementClosedError,
  createAgentRunSupersededAbortError,
} from "./run-termination.js";

const { providerHook } = vi.hoisted(() => ({
  providerHook: vi.fn<() => "overloaded" | undefined>(),
}));
vi.mock("../plugins/provider-failover.js", () => ({
  classifyProviderFailoverSignalWithPlugin: providerHook,
}));
beforeEach(() => {
  providerHook.mockReset().mockImplementation(() => {
    throw new Error("unexpected provider policy consultation");
  });
});
const fallbackOptions = {
  cfg: undefined,
  provider: "fixture-provider",
  model: "fixture-model",
  manifestPlugins: [],
  fallbacksOverride: ["fixture-next/fixture-model"],
};
function maxTurns() {
  return new FailoverError("recorded terminal stop", { reason: "unknown", code: "cli_max_turns" });
}
function recordedStop() {
  const error = Object.freeze(new Error("401 invalid API key"));
  recordLightweightStop(error);
  return error;
}
function cyclicRecordedStop() {
  const wrapper = { cause: undefined as unknown, errors: [{ error: recordedStop() }] };
  wrapper.cause = wrapper;
  return wrapper;
}
function withOpaqueCause(errors: unknown[]) {
  return Object.defineProperty({ errors }, "cause", {
    get() {
      throw new Error("opaque cause");
    },
  });
}
async function expectTerminalStop(
  error: unknown,
  options: Partial<Parameters<typeof runWithModelFallback>[0]> = {},
  run = vi.fn().mockRejectedValue(error),
) {
  const onError = vi.fn();
  const onFallbackStep = vi.fn();
  await expect(
    runWithModelFallback({ ...fallbackOptions, run, onError, onFallbackStep, ...options }),
  ).rejects.toBe(error);
  expect(run).toHaveBeenCalledOnce();
  expect(onError).not.toHaveBeenCalled();
  expect(onFallbackStep).not.toHaveBeenCalled();
  expect(providerHook).not.toHaveBeenCalled();
}

describe("explicit profile failures in the real fallback loop", () => {
  const config = { agents: { defaults: { modelProfile: "openclaw/qwen-3-8-flash" } } };
  const primary = "qwen3.8-flash";

  it("stops on an incompatible profile without trying a later compatible candidate", async () => {
    providerHook.mockReturnValue(undefined);
    const attempted: string[] = [];
    let profileError: unknown;
    const result = await runWithModelFallback({
      cfg: config,
      provider: "qwen",
      model: primary,
      manifestPlugins: [],
      skipAuthProfileRuntime: true,
      fallbacksOverride: ["openai/gpt-5.4", "qwen/compatible-fallback"],
      run: async (provider, model) => {
        attempted.push(`${provider}/${model}`);
        try {
          prepareCandidateModelProfile({ config, provider, modelId: model, runtime: "openclaw" });
        } catch (error) {
          profileError = error;
          throw error;
        }
        if (model === primary) {
          throw new FailoverError("fixture overload", { reason: "overloaded" });
        }
        return "must not run";
      },
    }).catch((error: unknown) => error);
    expect(profileError).toBeInstanceOf(AgentProfilesError);
    expect(result).toBe(profileError);
    expect(result).toMatchObject({ message: "Explicit profile does not apply" });
    expect(attempted).toEqual([`qwen/${primary}`, "openai/gpt-5.4"]);
    expect(providerHook).not.toHaveBeenCalled();
  });

  it("still falls back after a transport failure when the explicit profile applies", async () => {
    const attempted: string[] = [];
    const result = await runWithModelFallback({
      cfg: config,
      provider: "qwen",
      model: primary,
      manifestPlugins: [],
      skipAuthProfileRuntime: true,
      fallbacksOverride: ["qwen/compatible-fallback"],
      run: async (provider, model) => {
        attempted.push(`${provider}/${model}`);
        const prepared = prepareCandidateModelProfile({
          config,
          provider,
          modelId: model,
          runtime: "openclaw",
        });
        expect(prepared.modelProfile.resolved.profileId).toBe("openclaw/qwen-3-8-flash");
        if (model === primary) {
          throw new FailoverError("fixture overload", { reason: "overloaded" });
        }
        return "fallback answer";
      },
    });
    expect(result.result).toBe("fallback answer");
    expect(attempted).toEqual([`qwen/${primary}`, "qwen/compatible-fallback"]);
  });
});

class PolicyRefusal extends AgentHarnessPreflightError {}
const transcriptConflict = () => new SqliteTranscriptMutationConflictError("conflicting-session");
function transportedSessionReadFailure() {
  const failure = encodeSessionTranscriptWorkerError(
    sessionHistoryCleanupError(
      new SessionEntryChangedDuringReadError(),
      new Error("reader cleanup failed"),
      "worker retirement",
    ),
  );
  if (!failure) {
    throw new Error("Expected a serializable session read failure");
  }
  return decodeSessionTranscriptWorkerReadError(failure);
}
it.each([
  [
    "session event config authority",
    () => {
      const policy = captureSessionEventConfigPolicy({}, "main");
      try {
        policy.assertCurrent({ tools: { deny: ["exec"] } }, []);
      } catch (cause) {
        return new Error("Session target preparation outlived its attempt", {
          cause: new Error("This agent run is no longer active. Start a new turn to retry.", {
            cause,
          }),
        });
      }
      throw new Error("Expected policy refusal");
    },
    false,
  ],
  ...[SessionDeliveryGenerationUnavailableError, SessionDeliveryGenerationRevokedError].map(
    (Failure) =>
      [
        Failure.name,
        () =>
          new Error("Session target preparation outlived its attempt", {
            cause: new Error("This agent run is no longer active. Start a new turn to retry.", {
              cause: new Failure(),
            }),
          }),
        false,
      ] as const,
  ),
  [
    "unscoped preflight",
    () =>
      new PolicyRefusal("handoff refused", {
        cause: new FailoverError("529 overloaded", { reason: "overloaded", status: 529 }),
      }),
    false,
  ],
  ["missing controller admission", () => new SessionControllerAdmissionRequiredError(), false],
  [
    "superseded publication",
    () => new PreparedModelRuntimePublicationSupersededError("publication failed"),
    false,
  ],
  ["transcript conflict", transcriptConflict, false],
  ["session read failure through worker cleanup transport", transportedSessionReadFailure, false],
  [
    "transcript admission identity change",
    () =>
      new SessionTranscriptReadFenceError(
        "Current-turn transcript admission identity changed: fixture",
      ),
    false,
  ],
  [
    "session reader invalidation",
    () =>
      new SessionWorkStartChangedError(
        "Session reader operation is no longer current. Retry the turn.",
      ),
    false,
  ],
  [
    "wrapped serialized session invalidation",
    () =>
      new Error("503 overloaded", {
        cause: { code: "SESSION_WORK_START_INVALIDATED", message: "Session work invalidated" },
      }),
    false,
  ],
  [
    "local ACP tool ownership fence",
    () =>
      new AcpRuntimeError("ACP_TURN_FAILED", "ACP session tool ownership changed.", {
        detailCode: "ACPX_TOOL_OWNERSHIP_CHANGED",
      }),
    false,
  ],
  [
    "local ACP stale handle fence",
    () =>
      new AcpRuntimeError("ACP_TURN_FAILED", "ACP handle no longer owns this runtime record.", {
        detailCode: ACPX_STALE_HANDLE,
      }),
    false,
  ],
  [
    "local ACP generation superseded fence",
    () =>
      new AcpRuntimeError("ACP_TURN_FAILED", "ACP runtime operation was superseded by reset.", {
        detailCode: "ACPX_GENERATION_SUPERSEDED",
      }),
    false,
  ],
  [
    "local ACP process lease conflict fence",
    () =>
      new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "ACP process lease belongs to another owner", {
        detailCode: "ACPX_PROCESS_LEASE_CONFLICT",
      }),
    false,
  ],
  [
    "wrapped transcript conflict",
    () => new Error("worker operation failed", { cause: transcriptConflict() }),
    false,
  ],
  [
    "wrapped deployment denial",
    () => new Error("run failed", { cause: new AgentHarnessModelRequestPolicyError() }),
    true,
  ],
  ["cyclic recorded stop", cyclicRecordedStop, true],
  ["recorded supersession", createAgentRunSupersededAbortError, true],
  ["node loss with unknown tool effects", () => new WorkerNodeLostError(), true],
] as const)("does not replay %s", async (_name, make, terminal) => {
  const error = make();
  if (terminal) {
    expect(resolveModelFallbackError(error)).toEqual({ kind: "terminal", error });
  }
  await expectTerminalStop(error);
});

it.each(
  [SqliteSessionMutationConflictError, SessionEntryLifecycleUpsertConflictError].map(
    (Conflict) => ({ name: Conflict.name, Conflict }),
  ),
)("does not replay transported $name through generated wrappers", async ({ Conflict }) => {
  const providerFailure = () => new FailoverError("provider overloaded", { reason: "overloaded" });
  const wrappers = [
    (cause: unknown) => new Error("503 overloaded", { cause }),
    (error: unknown) => ({ error }),
    (error: unknown) => new AggregateError([providerFailure(), error], "worker cleanup failed"),
    (error: unknown) => new AggregateError([error, providerFailure()], "worker cleanup failed"),
  ];
  const paths = [
    [],
    ...wrappers.map((wrap) => [wrap]),
    ...wrappers.flatMap((first) => wrappers.map((second) => [first, second])),
  ];
  for (const path of paths) {
    const conflict = new Conflict("fixture");
    const transported = createError(
      structuredClone({ ...identifyError(conflict), message: conflict.message }),
    );
    await expectTerminalStop(path.reduce<unknown>((error, wrap) => wrap(error), transported));
  }
});

it("retains closed ownership when async disposal also fails", async () => {
  const closed = createSessionPlacementSettlementClosedAbortError();
  const produceError = async () => {
    await using lease = {
      [Symbol.asyncDispose]: async () => {
        throw new Error("cleanup failed");
      },
    };
    void lease;
    throw closed;
  };
  const error: unknown = await produceError().catch((caught: unknown) => caught);
  expect(isSessionPlacementSettlementClosedError(error)).toBe(true);
  expect(shouldDiscardDeferredSessionSuspension({ error })).toBe(true);
  await expectTerminalStop(error);
});

it("honors a recorded CLI max-turn stop without consulting provider policy", async () => {
  const run = vi.fn().mockRejectedValue(maxTurns());
  await expect(runWithModelFallback({ ...fallbackOptions, run })).rejects.toMatchObject({
    code: "cli_max_turns",
    reason: "unknown",
  });
  expect(run).toHaveBeenCalledOnce();
  expect(providerHook).not.toHaveBeenCalled();
});

it("honors cancellation before advancing past a captured harness preflight failure", async () => {
  const controller = new AbortController();
  const error = new AgentHarnessPreflightError("harness failed after cancellation", {
    scope: "harness",
  });
  recordAgentHarnessPreflightOwner(error, "fixture-harness");
  const run = vi.fn(async () => {
    controller.abort();
    throw error;
  });
  await expectTerminalStop(error, { abortSignal: controller.signal }, run);
});

it("honors cancellation in the failure callback before starting another candidate", async () => {
  const controller = new AbortController();
  const cancellation = new Error("caller canceled between attempts");
  const run = vi
    .fn()
    .mockRejectedValueOnce(new FailoverError("provider overloaded", { reason: "overloaded" }))
    .mockResolvedValueOnce("unexpected fallback");
  const onError = vi.fn(() => {
    controller.abort(cancellation);
  });
  await expect(
    runWithModelFallback({ ...fallbackOptions, abortSignal: controller.signal, run, onError }),
  ).rejects.toBe(cancellation);
  expect(run).toHaveBeenCalledOnce();
  expect(onError).toHaveBeenCalledOnce();
  expect(providerHook).not.toHaveBeenCalled();
});

it("preserves recovery when its fallback observer rejects", async () => {
  const run = vi
    .fn()
    .mockRejectedValueOnce(new FailoverError("provider overloaded", { reason: "overloaded" }))
    .mockResolvedValueOnce("recovered");
  const onError = vi.fn();
  const onFallbackStep = vi.fn<ModelFallbackStepHandler>(() =>
    Promise.reject(new Error("fallback observer failed")),
  );
  await expect(
    runWithModelFallback({ ...fallbackOptions, run, onError, onFallbackStep }),
  ).resolves.toMatchObject({ outcome: "completed", result: "recovered" });
  expect(run).toHaveBeenCalledTimes(2);
  expect(onError).toHaveBeenCalledOnce();
  expect(onFallbackStep.mock.calls.map(([step]) => step.fallbackStepFinalOutcome)).toEqual([
    "next_fallback",
    "succeeded",
  ]);
});

it("still falls back on a genuine provider failure wrapped in AcpRuntimeError", async () => {
  providerHook.mockReturnValue(undefined);
  const run = vi
    .fn()
    .mockRejectedValueOnce(
      new AcpRuntimeError("ACP_TURN_FAILED", "Internal error: HTTP 503 service unavailable"),
    )
    .mockResolvedValueOnce("recovered-from-fallback");
  await expect(runWithModelFallback({ ...fallbackOptions, run })).resolves.toMatchObject({
    outcome: "completed",
    provider: "fixture-next",
    model: "fixture-model",
    result: "recovered-from-fallback",
  });
  expect(run).toHaveBeenCalledTimes(2);
});

it("still classifies a genuine provider failure through its hook", async () => {
  providerHook.mockReturnValue("overloaded");
  const result = await runFallbackAttempt({
    run: async () => {
      throw new Error("fixture provider refusal");
    },
    provider: "fixture-provider",
    model: "fixture-model",
    attempts: [],
    attempt: 1,
    total: 2,
  });
  expect(result).toMatchObject({
    error: {
      name: "FailoverError",
      reason: "overloaded",
      provider: "fixture-provider",
      model: "fixture-model",
    },
  });
  expect(providerHook).toHaveBeenCalledOnce();
});

it.each(["throw", "reject"] as const)(
  "propagates a result classifier %s without provider fallback",
  async (kind) => {
    const failure = new Error("result classifier failed");
    const run = vi.fn().mockResolvedValue("provider-result");
    const classifyResult = vi.fn(() => {
      if (kind === "throw") {
        throw failure;
      }
      return Promise.reject(failure);
    });
    await expect(
      runFallbackAttempt({
        run,
        classifyResult,
        provider: "fixture-provider",
        model: "fixture-model",
        attempts: [],
        attempt: 1,
        total: 2,
      }),
    ).rejects.toBe(failure);
    expect(run).toHaveBeenCalledOnce();
    expect(classifyResult).toHaveBeenCalledExactlyOnceWith({
      result: "provider-result",
      provider: "fixture-provider",
      model: "fixture-model",
      attempt: 1,
      total: 2,
    });
    expect(providerHook).not.toHaveBeenCalled();
  },
);

describe.each([
  { name: "max turns", find: findCliTerminalStopError, make: maxTurns },
  {
    name: "CLI timeout",
    find: findCliTimeoutError,
    make: () =>
      new FailoverError("timeout", {
        reason: "timeout",
        cliTimeout: {
          mode: "overall",
          timeoutSeconds: 1,
          observedActivity: true,
          activeToolCount: 0,
          backgroundTaskCount: 0,
        },
      }),
  },
])("$name finder", ({ find, make }) => {
  it("preserves depth-first error, cause, then aggregate order through cycles", () => {
    const first = make();
    const second = make();
    const third = make();
    const wrapper = { error: { cause: first }, cause: second, errors: [third] };
    expect(find(wrapper)).toBe(first);
    const cycle = { error: undefined as unknown, cause: wrapper, errors: [third] };
    cycle.error = cycle;
    expect(find(cycle)).toBe(first);
    expect(find({ cause: null, errors: [null, { error: third }] })).toBe(third);
  });
});

it.each([false, true])(
  "preserves an opaque settlement closure with timeout=%s",
  async (withTimeout) => {
    const timeout = new AgentRunTerminalOutcomeError(new Error("timeout"), {
      status: "timeout",
      reason: "hard_timeout",
    });
    const wrapper = withOpaqueCause([
      createSessionPlacementSettlementClosedAbortError(),
      ...(withTimeout ? [timeout] : []),
    ]);
    expect(isSessionPlacementSettlementClosedError(wrapper)).toBe(true);
    if (withTimeout) {
      expect(findAgentRunTerminalOutcome(wrapper)).toBe(timeout.terminalOutcome);
    }
    expect(shouldDiscardDeferredSessionSuspension({ error: wrapper })).toBe(true);
    await expectTerminalStop(wrapper);
  },
);

describe("terminal fallback diagnostics", () => {
  const stopLogs = createSuiteLogPathTracker("openclaw-chain-stop-");
  beforeAll(() => stopLogs.setup());
  afterAll(() => stopLogs.cleanup());
  async function withStopDiagnostics(
    run: (
      capture: ReturnType<typeof createDiagnosticLogRecordCapture>,
      warn: ReturnType<typeof vi.fn>,
    ) => Promise<void>,
  ) {
    const capture = createDiagnosticLogRecordCapture(),
      previous = loggingState.rawConsole,
      warn = vi.fn();
    loggingState.rawConsole = { log: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
    setLoggerOverride({
      level: "warn",
      consoleLevel: "warn",
      consoleStyle: "compact",
      file: stopLogs.nextPath(),
    });
    try {
      await run(capture, warn);
    } finally {
      await capture.flush();
      await flushLogger();
      capture.cleanup();
      loggingState.rawConsole = previous;
      setLoggerOverride(null);
      resetLogger();
    }
  }
  it.each([
    () =>
      new AgentRunTerminalOutcomeError(new Error("private timeout detail"), {
        status: "timeout",
        reason: "hard_timeout",
        timeoutPhase: "provider",
        providerStarted: true,
      }),
    () => createAgentRunDirectAbortError("rpc"),
  ])("does not replay a terminal timeout or direct abort", async (make) => {
    await expectTerminalStop(make());
  });
  it.each(["direct", "cause", "aggregate"] as const)(
    "reports a superseded plugin generation through %s without retrying or logging private details",
    async (wrapper) => {
      await withStopDiagnostics(async (capture, warn) => {
        const rejection = new PreparedModelRuntimePluginGenerationSupersededError(
          "private-agent-directory",
          "generation_mismatch",
        );
        const error =
          wrapper === "cause"
            ? new Error("lane task error", { cause: rejection })
            : wrapper === "aggregate"
              ? new AggregateError([rejection], "lane task error")
              : rejection;
        await expectTerminalStop(error);
        await capture.flush();
        const records = capture.records.filter(
          (record) => record.attributes?.event === "model_fallback_chain_stopped",
        );
        expect(records).toHaveLength(1);
        expect(records[0]?.attributes).toMatchObject({
          reason: "local_runtime_coordination",
          pluginGenerationFailure: "generation_mismatch",
        });
        expect(warn).toHaveBeenCalledOnce();
        expect(String(warn.mock.calls[0]?.[0])).toContain(
          "pluginGenerationFailure=generation_mismatch",
        );
        expect(JSON.stringify([records, warn.mock.calls])).not.toContain("private-agent-directory");
      });
    },
  );
  it("omits unexpected plugin failure values from stop diagnostics", async () => {
    await withStopDiagnostics(async (capture, warn) => {
      const error = new PreparedModelRuntimePluginGenerationSupersededError(
        "private-agent-directory",
        "owner_missing",
      );
      Object.assign(error, { pluginGenerationFailure: "private-error-detail" });
      await expectTerminalStop(error);
      await capture.flush();
      expect(warn).toHaveBeenCalledOnce();
      expect(JSON.stringify([capture.records, warn.mock.calls])).not.toContain(
        "private-error-detail",
      );
    });
  });
  it("preserves an idle-breaker result without reporting fallback success or trying another model", async () => {
    await withStopDiagnostics(async (capture) => {
      const terminalResult = { modelFallbackStopReason: "idle_timeout_circuit_breaker" };
      const run = vi
        .fn()
        .mockRejectedValueOnce(new FailoverError("fixture failure", { reason: "format" }))
        .mockResolvedValueOnce(terminalResult);
      const result = await runWithModelFallback({
        ...fallbackOptions,
        fallbacksOverride: ["fixture-next/fixture-model", "fixture-last/fixture-model"],
        run,
        classifyResult: () => ({ stopReason: "idle_timeout_circuit_breaker" }),
      });
      expect(run).toHaveBeenCalledTimes(2);
      expect(result.result).toBe(terminalResult);
      await capture.flush();
      const records = capture.records.filter(
        (record) =>
          record.attributes?.event === "model_fallback_chain_stopped" ||
          record.attributes?.event === "model_fallback_decision",
      );
      expect(records).toHaveLength(2);
      expect(records[0]?.attributes?.decision).toBe("candidate_failed");
      expect(records[1]?.attributes).toMatchObject({
        event: "model_fallback_chain_stopped",
        reason: "idle_timeout_circuit_breaker",
        candidateProvider: "fixture-next",
        candidateModel: "fixture-model",
      });
    });
  });
  it.each([
    ["rpc", () => createAgentRunDirectAbortError("rpc")],
    ["user-stop", () => createAgentRunDirectAbortError("user-stop")],
    ["watchdog", () => createAgentRunDirectAbortError("watchdog")],
    ["restart", () => createAgentRunRestartAbortError()],
    ["superseded", () => createAgentRunSupersededAbortError()],
    ["timeout", () => new DOMException("private cancellation detail", "TimeoutError")],
    ["external_signal", () => new Error("private cancellation detail")],
  ] as const)("retains safe caller abort provenance: %s", async (abortCause, makeReason) => {
    await withStopDiagnostics(async (capture, warn) => {
      const controller = new AbortController();
      const error = new Error("private startup failure");
      error.name = "CodexAppServerStartupError";
      const run = vi.fn(async () => {
        controller.abort(makeReason());
        throw error;
      });
      await expectTerminalStop(error, { abortSignal: controller.signal }, run);
      await capture.flush();
      const records = capture.records.filter(
        (record) => record.attributes?.event === "model_fallback_chain_stopped",
      );
      expect(records).toHaveLength(1);
      expect(records[0]?.attributes).toMatchObject({
        reason: "caller_signal_aborted",
        abortCause,
        errorName: "CodexAppServerStartupError",
      });
      expect(warn).toHaveBeenCalledOnce();
      expect(String(warn.mock.calls[0]?.[0])).toContain(`abortCause=${abortCause}`);
      expect(JSON.stringify([records, warn.mock.calls])).not.toContain("private");
    });
  });
  it("sanitizes compact stop diagnostics without exposing error details", async () => {
    await withStopDiagnostics(async (capture, warn) => {
      const provider = "fixture\nprovider\u001b[31m",
        model = "fixture\rmodel\u007f";
      const error = new Error("private diagnostic message", { cause: new Error("private cause") });
      error.name = "Fault\nName\u001b[0m";
      await expect(
        runFallbackAttempt({
          run: async () => {
            throw error;
          },
          provider,
          model,
          attempts: [],
          attempt: 1,
          total: 2,
          abortSignal: AbortSignal.abort(),
        }),
      ).rejects.toBe(error);
      await capture.flush();
      const records = capture.records.filter(
        (record) => record.attributes?.event === "model_fallback_chain_stopped",
      );
      expect(records).toHaveLength(1);
      expect(records[0]?.attributes).toMatchObject({
        candidateProvider: provider,
        candidateModel: model,
        errorName: error.name,
      });
      expect(warn).toHaveBeenCalledOnce();
      const line = String(warn.mock.calls[0]?.[0]);
      expect(line).toContain("candidate=fixtureprovider/fixturemodel errorName=FaultName");
      expect(line).not.toContain("\n");
      expect(line).not.toContain("\r");
      expect(line).not.toContain(error.message);
      expect(line).not.toContain("private cause");
      expect(JSON.stringify(records)).not.toContain("private diagnostic message");
    });
  });
});
