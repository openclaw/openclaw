import path from "node:path";
import {
  afterEach,
  assert,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import {
  getAgentEventLifecycleGeneration,
  withAgentRunLifecycleGeneration,
} from "../infra/agent-events.js";
import {
  clearAgentRunContext,
  getAgentRunContext,
  registerAgentRunContext,
} from "../infra/agent-run-registry.js";
import {
  onTrustedInternalDiagnosticEvent,
  resetDiagnosticEventsForTest,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "../infra/diagnostic-events.js";
import {
  createDiagnosticTraceContext,
  type DiagnosticTraceContext,
  runWithDiagnosticSpanParent,
  runWithDiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import { registerDiagnosticTracePropagationBridge } from "../infra/diagnostic-trace-propagation.js";
import { captureGuardedFetchRequestAuthority } from "../infra/net/fetch-request-authority.js";
import { withBeforeAgentReplyObserver } from "../plugins/before-agent-reply.js";
import { readClaimingHookAdmission } from "../plugins/hook-claim-admission.js";
import type { HookRunner } from "../plugins/hooks.js";
import { withSessionTurn } from "../sessions/session-controller.admission.js";
import { reserveSessionControllerSource } from "../sessions/session-controller.mailbox.js";
import { hasReplyOperationExecutionStarted } from "../sessions/session-controller.state.js";
import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { createTestUserTurnTranscriptTarget } from "../sessions/user-turn-transcript.test-support.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { wrapRunWithTestPreparedAdmission } from "./admitted-run-context.test-support.js";
import {
  getOrCreateSessionMcpRuntime,
  unopenedMcpConfig,
} from "./agent-bundle-mcp-manager.test-support.js";
import { testing as cliBackendsTesting } from "./cli-backends.test-support.js";
import type { CliOutput } from "./cli-output-contracts.js";
import { CliAuthProfilePreparationError } from "./cli-runner/auth-profile-preparation-error.js";
import { cliBackendLog } from "./cli-runner/log.js";
import { FailoverError } from "./failover-error.js";

const {
  hasHooksMock,
  replyMock,
  beforeRunMock,
  executeMock,
  prepareMock,
  closeSessionMock,
  closeLoopbackMock,
  retireMock,
  authStoreMock,
  authFailureMock,
  authSuccessMock,
} = vi.hoisted(() => ({
  hasHooksMock: vi.fn<(hookName: string) => boolean>(() => false),
  replyMock: vi.fn<HookRunner["runBeforeAgentReply"]>(async () => undefined),
  beforeRunMock: vi.fn<HookRunner["runBeforeAgentRun"]>(async () => undefined),
  executeMock: vi.fn<(_context: unknown, _cliSessionIdToUse?: string) => Promise<CliOutput>>(
    async () => ({ text: "" }),
  ),
  prepareMock: vi.fn(),
  closeSessionMock: vi.fn(),
  closeLoopbackMock: vi.fn(),
  retireMock: vi.fn(),
  authStoreMock: vi.fn(),
  authFailureMock: vi.fn(),
  authSuccessMock: vi.fn(),
}));

vi.mock("../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: vi.fn(() => ({
    hasHooks: hasHooksMock,
    runBeforeAgentReply: replyMock,
    runBeforeAgentRun: beforeRunMock,
  })),
}));

vi.mock("./cli-runner/prepare.runtime.js", () => ({
  prepareCliRunContext: prepareMock,
}));

vi.mock("./cli-runner/execute.runtime.js", () => ({
  executePreparedCliRun: executeMock,
}));

vi.mock("./cli-runner/cli-live-session-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./cli-runner/cli-live-session-registry.js")>()),
  closeCliLiveSession: closeSessionMock,
  getCliLiveSessionGeneration: vi.fn(() => undefined),
  acceptsCliLiveSession: vi.fn(() => false),
}));

vi.mock("../gateway/mcp-http.js", () => ({
  closeMcpLoopbackServer: closeLoopbackMock,
}));

vi.mock("./agent-bundle-mcp-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-bundle-mcp-tools.js")>()),
  retireSessionMcpRuntime: retireMock,
}));

const runParams = {
  sessionId: "test-session",
  sessionKey: "test-session-key",
  agentId: "main",
  sessionFile: "/tmp/test-session.jsonl",
  workspaceDir: "/tmp/test-workspace",
  prompt: "__openclaw_memory_core_short_term_promotion_dream__",
  provider: "codex-cli",
  model: "gpt-5.5",
  timeoutMs: 30_000,
  runId: "test-run-id",
} as const;

type ProductionRunCliAgent = typeof import("./cli-runner.js").runCliAgent;
type TestRunCliAgent = (
  params?: Partial<Omit<Parameters<ProductionRunCliAgent>[0], "admittedRunContext">>,
) => ReturnType<ProductionRunCliAgent>;
let runCliAgent: TestRunCliAgent;
let authProfiles: typeof import("./auth-profiles.js");

async function captureRejectedClaudeRun(
  params: NonNullable<Parameters<typeof runCliAgent>[0]>,
): Promise<{ error: unknown; events: DiagnosticEventPayload[] }> {
  const events: DiagnosticEventPayload[] = [];
  const unsubscribe = onTrustedInternalDiagnosticEvent((event) => {
    if ("runId" in event && event.runId === params.runId) {
      events.push(event);
    }
  });
  let error: unknown;
  try {
    await runCliAgent(params);
  } catch (caught) {
    error = caught;
  } finally {
    await waitForDiagnosticEventsDrained();
    unsubscribe();
  }
  return { error, events };
}

async function makeStubContext(params: Parameters<ProductionRunCliAgent>[0]) {
  const admittedRunContext =
    params.admittedRunContext ?? (await params.preparedRunAdmission?.admit("embedded"));
  if (!admittedRunContext) {
    throw new Error("CLI runner fixture requires prepared execution admission");
  }
  const { preparedRunAdmission: _preparedRunAdmission, ...admittedParams } = params;
  return {
    params: { ...admittedParams, admittedRunContext },
    started: Date.now(),
    startedMonotonicMs: performance.now(),
    workspaceDir: params.workspaceDir,
    modelId: params.model,
    normalizedModel: params.model,
    systemPrompt: "",
    systemPromptReport: {},
    authEpochVersion: 0,
    backendResolved: {},
    preparedBackend: { backend: { sessionMode: "none" } },
    executionTarget: { kind: "process" },
    reusableCliSession: { mode: "none" },
  };
}

function prepareProfile(provider: string) {
  const profileId = `${provider}:selected`;
  const store = {
    version: 1,
    profiles: { [profileId]: { type: "api_key", provider, key: "secret" } },
  } as const;
  prepareMock.mockImplementationOnce(async (params) => ({
    ...(await makeStubContext(params)),
    effectiveAuthProfileId: profileId,
    authProfileStore: store,
    agentDir: "/tmp/agent",
  }));
  return { profileId, store };
}

beforeEach(() => {
  hasHooksMock.mockReset().mockReturnValue(false);
  replyMock.mockReset().mockResolvedValue(undefined);
  beforeRunMock.mockReset().mockResolvedValue(undefined);
  executeMock.mockReset().mockResolvedValue({ text: "" });
  prepareMock.mockReset();
  prepareMock.mockImplementation(async (params) => await makeStubContext(params));
  closeSessionMock.mockReset();
  closeLoopbackMock.mockReset();
  retireMock.mockReset().mockResolvedValue(true);
  authStoreMock.mockReset();
  authFailureMock.mockReset().mockResolvedValue(undefined);
  authSuccessMock.mockReset().mockResolvedValue(undefined);
  vi.spyOn(authProfiles, "loadAuthProfileStoreForRuntimeAsync").mockImplementation(authStoreMock);
  vi.spyOn(authProfiles, "markAuthProfileFailure").mockImplementation(authFailureMock);
  vi.spyOn(authProfiles, "markAuthProfileSuccess").mockImplementation(authSuccessMock);
});

beforeAll(async () => {
  const cliRunner = await import("./cli-runner.js");
  const run = wrapRunWithTestPreparedAdmission(cliRunner.runCliAgent);
  runCliAgent = (params) => run({ ...runParams, ...params });
  authProfiles = await import("./auth-profiles.js");
});

afterEach(() => {
  vi.mocked(authProfiles.loadAuthProfileStoreForRuntimeAsync).mockRestore();
  vi.mocked(authProfiles.markAuthProfileFailure).mockRestore();
  vi.mocked(authProfiles.markAuthProfileSuccess).mockRestore();
  cliBackendsTesting.resetDepsForTest();
  vi.clearAllMocks();
  resetDiagnosticEventsForTest();
});

describe("runCliAgent before_agent_reply seam", () => {
  it.each(["run abort", "caller revocation"] as const)(
    "stops an in-flight reply hook from admitting work after %s",
    async (reason) => {
      await withOpenClawTestState({ label: "cli-hook-abort" }, async (state) => {
        const target = {
          agentId: "main",
          sessionKey: "agent:main:cron:hook-abort",
          sessionId: "hook-run",
          storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
        };
        const entry = {
          sessionId: target.sessionId,
          lifecycleRevision: "generation",
          updatedAt: 1,
        };
        replaceSessionEntrySync(target, entry);
        const entered = createDeferred();
        const resume = createDeferred();
        const abort = new AbortController();
        const failure = new DOMException(reason, "AbortError");
        let callerCurrent = true;
        const nextWorkspace = vi.fn();
        hasHooksMock.mockImplementation((hookName) => hookName === "before_agent_reply");
        replyMock.mockImplementation(async (_event, context) => {
          const admission = readClaimingHookAdmission(context);
          admission?.assertCurrent?.();
          entered.resolve();
          await resume.promise;
          admission?.assertCurrent?.();
          nextWorkspace();
          return { handled: true, reply: { text: "hook result" } };
        });
        const operation = runCliAgent({
          ...target,
          sessionTarget: target,
          sessionEntry: entry,
          workspaceDir: state.workspaceDir,
          trigger: "cron",
          abortSignal: abort.signal,
          assertCurrent: () => {
            if (!callerCurrent) {
              throw failure;
            }
          },
        });
        const outcome = operation.catch((error: unknown) => error);
        try {
          await awaitGateBeforeSettlement(entered.promise, operation, "Hook did not start");
          if (reason === "run abort") {
            abort.abort(failure);
          } else {
            callerCurrent = false;
          }
          resume.resolve();
          await outcome;
          expect(nextWorkspace).not.toHaveBeenCalled();
          await expect(operation).rejects.toBe(failure);
          expect(prepareMock).not.toHaveBeenCalled();
          expect(executeMock).not.toHaveBeenCalled();
        } finally {
          resume.resolve();
          await outcome;
        }
      });
    },
  );

  it.each(["current root", "reassigned root", "ordinary session"] as const)(
    "holds early hook authority for %s and releases handled turns",
    async (scenario) => {
      await withOpenClawTestState({ label: "cli-before-reply-authority" }, async (state) => {
        const target = {
          agentId: "main",
          sessionKey:
            scenario === "ordinary session"
              ? "agent:main:ordinary-hook"
              : "agent:main:cron:hook-authority",
          sessionId: "hook-run-1",
          storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
        };
        const entry = {
          sessionId: target.sessionId,
          lifecycleRevision: "hook-generation-1",
          updatedAt: 1,
        };
        replaceSessionEntrySync(target, entry);
        let heldRequest: (() => void) | undefined;
        let heldClaim: (() => void) | undefined;
        const effect = vi.fn();
        hasHooksMock.mockImplementation((hookName) => hookName === "before_agent_reply");
        replyMock.mockImplementation(async (_event, context) => {
          heldRequest = captureGuardedFetchRequestAuthority();
          heldClaim = readClaimingHookAdmission(context)?.assertCurrent;
          expect(heldRequest).toBeTypeOf("function");
          expect(heldClaim).toBeTypeOf("function");
          heldRequest?.();
          heldClaim?.();
          effect();
          return { handled: true, reply: { text: "hook result" } };
        });
        const operation = withBeforeAgentReplyObserver(
          {
            beforeDispatch: async () => {
              if (scenario === "reassigned root") {
                replaceSessionEntrySync(target, {
                  ...entry,
                  sessionId: "hook-run-2",
                  lifecycleRevision: "hook-generation-2",
                });
              }
            },
            afterDispatch: async (result) => result,
          },
          () =>
            runCliAgent({
              ...target,
              sessionFile: target.sessionKey,
              sessionTarget: target,
              sessionEntry: entry,
              workspaceDir: state.workspaceDir,
              provider: "fixture-cli",
              trigger: "cron",
              runId: `before-reply-${scenario.replaceAll(" ", "-")}`,
              config: { agents: { defaults: { workspace: state.workspaceDir } } },
            }),
        );
        if (scenario === "reassigned root") {
          await expect(operation).rejects.toThrow("original session generation no longer accepts");
          expect(replyMock).not.toHaveBeenCalled();
          expect(effect).not.toHaveBeenCalled();
        } else {
          expect((await operation).payloads).toEqual([{ text: "hook result" }]);
          expect(effect).toHaveBeenCalledOnce();
          expect(heldRequest).toThrow("The guarded request ended.");
          expect(heldClaim).toThrow("The guarded request ended.");
        }
        expect(prepareMock).not.toHaveBeenCalled();
        expect(executeMock).not.toHaveBeenCalled();
      });
    },
  );

  it.each([
    ["its session entry", { privateSession: true }, {}, true],
    ["the dispatching run", {}, { privateSession: true }, true],
    ["neither", {}, {}, undefined],
  ] as const)(
    "tells before_agent_reply the session is private from %s",
    async (_source, entry, run, expected) => {
      hasHooksMock.mockImplementation((hookName) => hookName === "before_agent_reply");
      replyMock.mockResolvedValue({ handled: true, reply: { text: "hook result" } });

      await runCliAgent({
        trigger: "user",
        sessionEntry: { sessionId: runParams.sessionId, updatedAt: 1, ...entry },
        ...run,
      });

      expect(replyMock).toHaveBeenCalledOnce();
      expect(replyMock.mock.calls[0]?.[1]?.privateSession).toBe(expected);
    },
  );

  it.each([
    "earlier message",
    "unrelated tool",
    "no message trace",
    "sessions_send",
    "inter-session input",
    "tracing off",
  ] as const)("uses the Claude CLI user turn's trace with %s", async (scenario) => {
    const message = scenario === "no message trace" ? undefined : createDiagnosticTraceContext();
    const ambient = createDiagnosticTraceContext();
    const runId = "cli-user-turn";
    const input = runWithDiagnosticTraceContext(message, () =>
      reserveSessionControllerSource(runParams.sessionKey, {
        policy: { mode: "followup" },
        protocolRunId: runId,
      }),
    );
    if (scenario !== "tracing off") {
      onTestFinished(
        registerDiagnosticTracePropagationBridge({
          prepareEvent: () => {},
          resolveTraceContext: () => undefined,
        }),
      );
    }
    executeMock.mockResolvedValueOnce({ text: "ok" });
    const harness: DiagnosticTraceContext[] = [];
    onTestFinished(
      onTrustedInternalDiagnosticEvent((event) => {
        if (event.type === "harness.run.started" && event.runId === runId && event.trace) {
          harness.push(event.trace);
        }
      }),
    );
    await withSessionTurn(
      { sessionId: runParams.sessionId, sessionKey: runParams.sessionKey, controllerInput: input },
      async (operation) => {
        assert(operation);
        const launch = () =>
          runCliAgent({
            provider: "claude-cli",
            trigger: "user",
            runId,
            replyOperation: operation,
            inputProvenance:
              scenario === "sessions_send"
                ? { kind: "external_user", sourceTool: "sessions_send" }
                : scenario === "inter-session input"
                  ? { kind: "inter_session" }
                  : undefined,
          });
        return scenario === "unrelated tool"
          ? runWithDiagnosticSpanParent(ambient, "01", launch)
          : runWithDiagnosticTraceContext(ambient, launch);
      },
    );
    await waitForDiagnosticEventsDrained();
    expect(harness).toHaveLength(1);
    const [trace] = harness;
    assert(trace);
    if (
      scenario === "sessions_send" ||
      scenario === "inter-session input" ||
      scenario === "tracing off"
    ) {
      expect(trace).toMatchObject({ traceId: ambient.traceId, parentSpanId: ambient.spanId });
    } else if (message) {
      expect(trace).toMatchObject({ traceId: message.traceId, parentSpanId: message.spanId });
    } else {
      expect(trace.traceId).not.toBe(ambient.traceId);
      expect(trace.parentSpanId).toBeUndefined();
    }
  });

  it("links a restarted Claude CLI harness and captures its own span for the next restart", async () => {
    const runId = "cli-resume";
    const restartTraceparent = "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-1111111111111111-01";
    registerAgentRunContext(runId, { restartTraceparent });
    onTestFinished(() => clearAgentRunContext(runId));
    let harnessSpanId: string | undefined;
    let link: string | undefined;
    onTestFinished(
      onTrustedInternalDiagnosticEvent(
        (event, _metadata, data) => {
          if (event.type === "harness.run.started" && event.runId === runId) {
            harnessSpanId = event.trace?.spanId;
            link = data.restartTraceparent;
          }
        },
        { include: ["harness.run.started"] },
      ),
    );
    onTestFinished(
      registerDiagnosticTracePropagationBridge({
        resolveTraceContext(trace) {
          return harnessSpanId && trace.spanId === harnessSpanId
            ? {
                traceId: "b".repeat(32),
                spanId: "2".repeat(16),
                traceFlags: "01",
                exportEligible: true,
              }
            : undefined;
        },
      }),
    );
    executeMock.mockResolvedValueOnce({ text: "ok" });
    await runCliAgent({ provider: "claude-cli", runId, trigger: "event" });
    expect(link).toBe(restartTraceparent);
    expect(getAgentRunContext(runId)?.harnessTraceparent).toBe(
      "00-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-2222222222222222-01",
    );
  });

  it("attributes terminal run and harness spans to the resolved execution owner", async () => {
    const runId = "run-owner-attribution";
    const events: DiagnosticEventPayload[] = [];
    setDiagnosticsEnabledForProcess(true);
    prepareMock.mockImplementationOnce(
      async (params) => await makeStubContext({ ...params, agentId: "main" }),
    );
    executeMock.mockResolvedValueOnce({ text: "ok" });
    const unsubscribe = onTrustedInternalDiagnosticEvent((event) => {
      if ("runId" in event && event.runId === runId) {
        events.push(event);
      }
    });
    try {
      await runCliAgent({
        sessionId: "owner-session",
        sessionKey: "agent:main:main",
        agentId: "worker",
        sessionFile: "/tmp/test-owner-session.jsonl",
        workspaceDir: "/tmp/test-owner-workspace",
        prompt: "visible ask",
        provider: "claude-cli",
        model: "sonnet-4.6",
        runId,
      });
      await waitForDiagnosticEventsDrained();
    } finally {
      unsubscribe();
    }
    for (const type of ["harness.run.started", "run.started"]) {
      expect(events.find((event) => event.type === type)).toMatchObject({ agentId: "worker" });
    }
    for (const type of ["run.completed", "harness.run.completed"]) {
      expect(events.find((event) => event.type === type)).toMatchObject({ agentId: "main" });
    }
  });

  it("waits for execution-start work and rechecks cancellation before preparing the runtime", async () => {
    const entered = createDeferred();
    const release = createDeferred();
    const abort = new AbortController();
    const failure = new Error("run cancelled during execution-start work");
    const operation = runCliAgent({
      abortSignal: abort.signal,
      onExecutionStarted: async () => {
        entered.resolve();
        await release.promise;
      },
    });
    const outcome = operation.catch((error: unknown) => error);
    try {
      await entered.promise;
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(prepareMock).not.toHaveBeenCalled();
    } finally {
      abort.abort(failure);
      release.resolve();
      await outcome;
    }
    expect(await outcome).toBe(failure);
    expect(prepareMock).not.toHaveBeenCalled();
    expect(executeMock).not.toHaveBeenCalled();
  });

  it("settles a typed selected-profile preparation failure before fallback", async () => {
    const provider = "claude-cli";
    const profileId = `${provider}:selected`;
    const store = {
      version: 1,
      profiles: { [profileId]: { type: "oauth", provider } },
    };
    authStoreMock.mockResolvedValue(store);
    prepareMock.mockRejectedValueOnce(
      new CliAuthProfilePreparationError({
        message: "selected profile needs login",
        profileId,
        provider,
        agentDir: "/tmp/agent",
      }),
    );

    await expect(runCliAgent({ provider })).rejects.toMatchObject({
      name: "CliAuthProfilePreparationError",
      reason: "auth",
      profileId,
    });

    expect(authStoreMock).toHaveBeenCalledWith("/tmp/agent", expect.any(Object));
    expect(authFailureMock).toHaveBeenCalledWith(
      expect.objectContaining({ store, profileId, reason: "auth" }),
    );
  });

  it("records only success when fresh-session recovery succeeds and clears stale health", async () => {
    const profileId = "google-gemini-cli:selected";
    const store = {
      version: 1,
      profiles: {
        [profileId]: { type: "oauth", provider: "google-gemini-cli", access: "secret" },
      },
      usageStats: {
        [profileId]: { cooldownUntil: Date.now() + 60_000, cooldownReason: "session_expired" },
      },
    };
    prepareMock.mockImplementationOnce(async (params) => {
      const context = await makeStubContext(params);
      return {
        ...context,
        effectiveAuthProfileId: profileId,
        authProfileStore: store,
        agentDir: "/tmp/agent",
        openClawHistoryPrompt: "history",
        reusableCliSession: { mode: "reuse", sessionId: "stale-session" },
        params: {
          ...context.params,
          onBeforeFreshCliSessionRetry: vi.fn(async () => true),
        },
      };
    });
    executeMock
      .mockRejectedValueOnce(
        new FailoverError("stale session", {
          reason: "session_expired",
          provider: "google-gemini-cli",
        }),
      )
      .mockResolvedValueOnce({ text: "recovered" });

    await expect(runCliAgent({ provider: "google-gemini-cli" })).resolves.toBeDefined();

    expect(executeMock).toHaveBeenCalledTimes(2);
    expect(authFailureMock).not.toHaveBeenCalled();
    expect(authSuccessMock).toHaveBeenCalledOnce();
    expect(authSuccessMock).toHaveBeenCalledWith({
      store,
      profileId,
      modelId: runParams.model,
      provider: "google-gemini-cli",
      agentDir: "/tmp/agent",
    });
  });

  it("does not settle auth health when before_agent_run blocks before backend execution", async () => {
    prepareProfile("codex-cli");
    const transcript = await import("./cli-runner/cli-run-transcript.js");
    const persistBlock = vi.spyOn(transcript, "persistCliRunBlock").mockResolvedValue(undefined);
    onTestFinished(() => persistBlock.mockRestore());
    const recorder = createUserTurnTranscriptRecorder({
      input: { text: runParams.prompt },
      target: createTestUserTurnTranscriptTarget({
        sessionId: runParams.sessionId,
        sessionKey: runParams.sessionKey,
      }),
    });
    hasHooksMock.mockImplementation((hookName) => hookName === "before_agent_run");
    beforeRunMock.mockResolvedValueOnce({
      pluginId: "policy-plugin",
      decision: { outcome: "block", reason: "test policy", message: "Blocked by policy." },
    });

    const onCommandStart = vi.fn(async () => {});
    const handedOff = vi.fn();
    const beforePrompt = async () => {
      await Promise.resolve();
      handedOff();
    };
    await expect(
      runCliAgent({ userTurnTranscriptRecorder: recorder, beforePrompt, onCommandStart }),
    ).resolves.toMatchObject({ meta: { livenessState: "blocked" } });
    expect(handedOff).toHaveBeenCalledBefore(beforeRunMock);
    expect(onCommandStart).toHaveBeenCalledBefore(beforeRunMock);

    expect(executeMock).not.toHaveBeenCalled();
    expect(authFailureMock).not.toHaveBeenCalled();
    expect(authSuccessMock).not.toHaveBeenCalled();
  });

  it("does not settle selected-profile health for a pre-provider timeout", async () => {
    const error = new FailoverError("pre-provider timeout", {
      reason: "timeout",
      cliTimeout: {
        mode: "no-output",
        timeoutSeconds: 30,
        observedActivity: false,
        activeToolCount: 0,
        backgroundTaskCount: 0,
      },
    });
    prepareProfile("claude-cli");
    executeMock.mockRejectedValueOnce(error);

    await expect(runCliAgent({ provider: "claude-cli" })).rejects.toBe(error);
    expect(authFailureMock).not.toHaveBeenCalled();
    expect(authSuccessMock).not.toHaveBeenCalled();
  });

  it.each([
    ["send", "CLI process failed"],
    ["resolve", "CLI backend returned an empty response."],
    ["cleanup", "managed session cleanup failed"],
  ] as const)("classifies the %s failure phase", async (phase, message) => {
    if (phase === "send") {
      executeMock.mockRejectedValueOnce(new Error(message));
    } else {
      executeMock.mockResolvedValueOnce({ text: phase === "resolve" ? "" : "real Claude reply" });
      if (phase === "cleanup") {
        closeSessionMock.mockRejectedValueOnce(new Error(message));
      }
    }
    const { error, events } = await captureRejectedClaudeRun({
      provider: "claude-cli",
      modelProvider: "anthropic",
      model: "claude-opus-4-7",
      runId: `claude-${phase}-error`,
      cleanupCliLiveSessionOnRunEnd: phase !== "resolve",
      trigger: "cron",
      terminalReplyExpectation: "required",
    });
    expect(error).toMatchObject({ message });
    if (phase === "resolve") {
      expect(error).toMatchObject({
        name: "FailoverError",
        reason: "empty_response",
        provider: "claude-cli",
        model: "claude-opus-4-7",
        sessionId: runParams.sessionId,
      });
    } else {
      expect(closeSessionMock).toHaveBeenCalledOnce();
    }
    expect(events.find((event) => event.type === "harness.run.error")).toMatchObject({
      type: "harness.run.error",
      phase,
    });
  });

  it("rejects stale lifecycle ownership before CLI preparation", async () => {
    await expect(runCliAgent({ lifecycleGeneration: "stale-generation" })).rejects.toMatchObject({
      name: "AbortError",
      message: "Agent run belongs to a stale gateway lifecycle",
    });

    expect(prepareMock).not.toHaveBeenCalled();
    expect(executeMock).not.toHaveBeenCalled();
  });

  it("records execution when Stop interrupts a Claude reply hook before provider launch", async () => {
    const abort = new AbortController();
    const reason = new DOMException("stopped during hook", "AbortError");
    hasHooksMock.mockImplementation((name) => name === "before_agent_reply");
    await withSessionTurn(
      { sessionId: runParams.sessionId, sessionKey: runParams.sessionKey },
      async (operation) => {
        assert(operation);
        const dispatched = vi.fn();
        replyMock.mockImplementationOnce(async () => {
          dispatched(hasReplyOperationExecutionStarted(operation));
          abort.abort(reason);
          return undefined;
        });
        await expect(
          runCliAgent({
            provider: "claude-cli",
            trigger: "user",
            replyOperation: operation,
            abortSignal: abort.signal,
          }),
        ).rejects.toBe(reason);
        expect(dispatched).toHaveBeenCalledExactlyOnceWith(true);
        expect(executeMock).not.toHaveBeenCalled();
      },
    );
  });

  it("lets before_agent_reply claim cron runs before the CLI subprocess is invoked", async () => {
    const logInfoSpy = vi.spyOn(cliBackendLog, "info").mockImplementation(() => undefined);
    hasHooksMock.mockImplementation((hookName) => hookName === "before_agent_reply");
    replyMock.mockResolvedValue({
      handled: true,
      reply: { text: "dreaming claimed via cli runner" },
    });
    const onExecutionPhase = vi.fn();
    const admitted = vi.fn();
    const onCommandStart = vi.fn(async () => {
      await Promise.resolve();
      admitted();
    });

    try {
      const result = await runCliAgent({
        trigger: "cron",
        jobId: "cron-job-123",
        chatId: "native-chat-123",
        onExecutionPhase,
        onCommandStart,
      });

      expect(replyMock).toHaveBeenCalledTimes(1);
      expect(onCommandStart).toHaveBeenCalledOnce();
      expect(admitted).toHaveBeenCalledBefore(replyMock);
      expect(result.meta.providerStarted).toBe(false);
      expect(onExecutionPhase).toHaveBeenCalledOnce();
      expect(onExecutionPhase).toHaveBeenCalledWith({
        phase: "before_agent_reply",
        provider: runParams.provider,
        model: runParams.model,
      });
      const [event, context] = replyMock.mock.calls.at(0) ?? [];
      expect(event).toEqual({ cleanedBody: runParams.prompt });
      expect(context).toMatchObject({
        jobId: "cron-job-123",
        agentId: runParams.agentId,
        sessionId: runParams.sessionId,
        sessionKey: runParams.sessionKey,
        workspaceDir: runParams.workspaceDir,
        trigger: "cron",
      });
      const hookContext = context as Record<string, unknown> | undefined;
      expect(hookContext?.chatId).toBeUndefined();
      expect(hookContext?.channel).toBeUndefined();
      expect(prepareMock).not.toHaveBeenCalled();
      expect(executeMock).not.toHaveBeenCalled();
      expect(result.payloads?.[0]?.text).toBe("dreaming claimed via cli runner");
      expect(result.meta.agentMeta?.sessionId).toBe("");
      expect(result.meta.agentMeta?.clearCliSessionBinding).toBeUndefined();

      const syntheticTurnLog = logInfoSpy.mock.calls
        .map(([message]) => message)
        .find((message) => message.startsWith("cli synthetic turn:"));
      expect(syntheticTurnLog).toContain("provider=codex-cli");
      expect(syntheticTurnLog).toContain("model=<synthetic>");
      expect(syntheticTurnLog).toContain("requestedModel=gpt-5.5");
      expect(syntheticTurnLog).toContain("outBytes=31 outHash=96317e453543");
      expect(syntheticTurnLog).not.toContain("dreaming claimed via cli runner");
    } finally {
      logInfoSpy.mockRestore();
    }
  });

  it("clears stateless CLI bindings when a scheduled hook claims", async () => {
    cliBackendsTesting.setDepsForTest({
      resolvePluginSetupCliBackend: () => undefined,
      resolveRuntimeCliBackends: () => [
        {
          id: "codex-cli",
          pluginId: "test-codex-cli",
          config: {
            command: "codex",
            args: ["exec"],
            output: "text",
            input: "arg",
            sessionMode: "none",
          },
        },
      ],
    });
    hasHooksMock.mockImplementation((hookName) => hookName === "before_agent_reply");
    replyMock.mockResolvedValue({ handled: true });

    const result = await runCliAgent({
      trigger: "cron",
      sessionKey: "agent:main:cron:scheduled",
      config: {},
    });

    expect(replyMock.mock.calls[0]?.[1]).toMatchObject({
      sessionKey: "agent:main:cron:scheduled",
    });
    expect(result.payloads).toEqual([]);
    expect(result.meta).toMatchObject({
      agentMeta: { sessionId: "", clearCliSessionBinding: true },
      finalAssistantRawText: "",
      finalAssistantVisibleText: "",
      terminalReply: { disposition: "silent" },
      providerStarted: false,
    });
    const { resolveDiagnosticModelResponse } = await import("./diagnostic-model-response.js");
    expect(resolveDiagnosticModelResponse(result)).toBeUndefined();
    expect(prepareMock).not.toHaveBeenCalled();
    expect(executeMock).not.toHaveBeenCalled();
  });

  it("dispatches a declining hook once when model fallback re-enters the CLI runner", async () => {
    hasHooksMock.mockImplementation((hookName) => hookName === "before_agent_reply");
    replyMock.mockResolvedValue(undefined);
    executeMock.mockResolvedValue({ text: "real reply" });
    const onExecutionPhase = vi.fn();

    await withAgentRunLifecycleGeneration(getAgentEventLifecycleGeneration(), async () => {
      await runCliAgent({ trigger: "user", onExecutionPhase });
      await runCliAgent({
        trigger: "user",
        model: "fallback-model",
        onExecutionPhase,
      });
    });

    expect(replyMock).toHaveBeenCalledTimes(1);
    expect(
      onExecutionPhase.mock.calls.filter(([event]) => event.phase === "before_agent_reply"),
    ).toHaveLength(1);
    expect(onExecutionPhase).toHaveBeenCalledWith({
      phase: "runtime_plugins",
      provider: runParams.provider,
      model: runParams.model,
    });
    expect(prepareMock).toHaveBeenCalledTimes(2);
    expect(executeMock).toHaveBeenCalledTimes(2);
  });

  it("reports confirmed CLI messaging delivery evidence without leaking it to later invocations", async () => {
    executeMock.mockResolvedValueOnce({
      text: "sent",
      didSendViaMessagingTool: true,
      messagingToolSentTargets: [
        {
          tool: "message",
          provider: "telegram",
          to: "chat123",
        },
      ],
    });
    executeMock.mockResolvedValueOnce({ text: "later" });

    const firstResult = await runCliAgent();
    expect(firstResult.didSendViaMessagingTool).toBe(true);
    expect(firstResult.messagingToolSentTargets).toEqual([
      expect.objectContaining({
        tool: "message",
        provider: "telegram",
        to: "chat123",
      }),
    ]);

    const laterResult = await runCliAgent();
    expect(laterResult.didSendViaMessagingTool).toBeUndefined();
    expect(laterResult.messagingToolSentTargets).toBeUndefined();
  });

  it("does not retire a newer MCP runtime after its stable session key is rebound", async () => {
    const { setSessionMcpRuntimeScheduler } = await import("./agent-bundle-mcp-manager-api.js");
    const scheduler = createTestGatewayScheduler();
    onTestFinished(() => scheduler.stop());
    await setSessionMcpRuntimeScheduler(scheduler);
    const mcpTools = await vi.importActual<typeof import("./agent-bundle-mcp-tools.js")>(
      "./agent-bundle-mcp-tools.js",
    );
    const sessionKey = "agent:main:rebound-cli-cleanup";
    const originalSessionId = "rebound-cli-cleanup-original";
    const successorSessionId = "rebound-cli-cleanup-successor";
    const runtimeParams = {
      sessionKey,
      workspaceDir: runParams.workspaceDir,
      cfg: unopenedMcpConfig,
    };
    retireMock.mockImplementation(mcpTools.retireSessionMcpRuntime);
    executeMock.mockResolvedValue({ text: "real reply" });

    try {
      await getOrCreateSessionMcpRuntime({
        ...runtimeParams,
        sessionId: originalSessionId,
      });
      const successorRuntime = await getOrCreateSessionMcpRuntime({
        ...runtimeParams,
        sessionId: successorSessionId,
      });
      expect(mcpTools.peekSessionMcpRuntime({ sessionKey })).toBe(successorRuntime);

      await runCliAgent({
        sessionId: originalSessionId,
        sessionKey,
        cleanupBundleMcpOnRunEnd: true,
      });

      expect(mcpTools.peekSessionMcpRuntime({ sessionId: originalSessionId })).toBeUndefined();
      expect(mcpTools.peekSessionMcpRuntime({ sessionId: successorSessionId })).toBe(
        successorRuntime,
      );
      expect(mcpTools.peekSessionMcpRuntime({ sessionKey })).toBe(successorRuntime);
      expect(closeLoopbackMock).not.toHaveBeenCalled();
    } finally {
      await mcpTools.retireSessionMcpRuntime({ sessionId: originalSessionId, reason: "test-end" });
      await mcpTools.retireSessionMcpRuntime({ sessionId: successorSessionId, reason: "test-end" });
    }
  });

  it("preserves delivery after failed MCP retirement", async () => {
    executeMock.mockResolvedValue({
      text: "",
      didSendViaMessagingTool: true,
      didDeliverSourceReplyViaMessageTool: true,
    });
    retireMock.mockImplementation(async ({ onError }: { onError?: (error: unknown) => void }) => {
      onError?.(new Error("session mcp retire failed"));
      return false;
    });
    const result = runCliAgent({ cleanupBundleMcpOnRunEnd: true });
    await expect(result).resolves.toMatchObject({ didSendViaMessagingTool: true });
  });
});
