import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createCronRegressionState } from "../../test/helpers/cron/service-regression-fixtures.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import { bindScheduledExecutionContext } from "../cron/execution-context-registry.js";
import { buildScheduledExecutionContext } from "../cron/execution-context.js";
import { resolveCronPayloadOutcome } from "../cron/isolated-agent/helpers.js";
import {
  resolveCronAgentErrorClassification,
  resolveCronAgentTerminalOutcome,
  resolveCronRunErrorReason,
} from "../cron/run-error-reason.js";
import type { DeferredCronNotifications } from "../cron/service/state.js";
import { runPostPersistCronNotifications } from "../cron/service/store.js";
import { applyJobResult } from "../cron/service/timer-outcomes.js";
import { isRunnableJob } from "../cron/service/timer-runnable.js";
import { resolveTransientCronRetryDecision } from "../cron/service/timer-trigger.js";
import {
  getAgentEventLifecycleGeneration,
  withAgentRunLifecycleGeneration,
} from "../infra/agent-events.js";
import {
  onTrustedInternalDiagnosticEvent,
  resetDiagnosticEventsForTest,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "../infra/diagnostic-events.js";
import { captureGuardedFetchRequestAuthority } from "../infra/net/fetch-request-authority.js";
import { withBeforeAgentReplyObserver } from "../plugins/before-agent-reply.js";
import { readClaimingHookAdmission } from "../plugins/hook-claim-admission.js";
import type { HookRunner } from "../plugins/hooks.js";
import { createHookRunnerWithRegistry } from "../plugins/hooks.test-fixtures.js";
import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { createTestUserTurnTranscriptTarget } from "../sessions/user-turn-transcript.test-support.js";
import {
  createDreamingHookFixture,
  DREAMING_TEST_DECLARATION,
} from "../test-utils/dreaming-hook.test-support.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "./admitted-run-context.js";
import { wrapRunWithTestPreparedAdmission } from "./admitted-run-context.test-support.js";
import {
  getOrCreateSessionMcpRuntime,
  unopenedMcpConfig,
} from "./agent-bundle-mcp-manager.test-support.js";
import { testing as cliBackendsTesting } from "./cli-backends.test-support.js";
import type { CliOutput } from "./cli-output-contracts.js";
import { CliAuthProfilePreparationError } from "./cli-runner/auth-profile-preparation-error.js";
import { cliBackendLog } from "./cli-runner/log.js";
import { classifyEmbeddedAgentRunResultForModelFallback } from "./embedded-agent-runner/result-fallback-classifier.js";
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

vi.mock("./cli-runner/cli-live-session-registry.js", () => ({
  closeCliLiveSession: closeSessionMock,
  getCliLiveSessionGeneration: vi.fn(() => undefined),
  hasCliLiveSession: vi.fn(() => false),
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
  it.each([
    [
      "auth",
      Object.assign(new Error("No key at /private/other-agent/auth.sqlite"), {
        code: "missing-provider-auth",
      }),
      "auth",
    ],
    ["timeout", new Error("request timed out at /private/other-agent/auth.sqlite"), undefined],
    ["429", new Error("HTTP 429 rate limit at /private/other-agent/auth.sqlite"), undefined],
  ] as const)(
    "keeps real Dreaming %s failures out of model and cron retries",
    async (label, error, reason) => {
      await withOpenClawTestState({ label: `dreaming-${label}` }, async (state) => {
        const complete = vi.fn(async () => {
          throw error;
        });
        const fixture = await createDreamingHookFixture(state.workspaceDir, complete);
        const { config } = fixture;
        const { runner } = createHookRunnerWithRegistry([
          { hookName: "before_agent_reply", handler: fixture.handler },
        ]);
        hasHooksMock.mockImplementation((name) => name === "before_agent_reply");
        replyMock.mockImplementation(runner.runBeforeAgentReply);
        const runId = `dreaming-${label}`;
        const admission = prepareSystemAgentRunAdmission(config, runId, "main", "dreaming-test");
        const scheduled = buildScheduledExecutionContext(
          {
            id: "dreaming",
            declarationKey: DREAMING_TEST_DECLARATION,
            sessionTarget: "isolated",
            payload: { kind: "agentTurn", message: runParams.prompt },
          },
          {
            trigger: "cron",
            occurrence: { runId, executionRevision: "1" },
            agentId: "main",
            runSessionKey: "agent:main:cron:dreaming",
            agentMainSessionKey: "agent:main:main",
            agentSandboxMode: "off",
          },
        );
        if (scheduled.status !== "ready") {
          throw new Error("fixture admission failed");
        }
        const unbind = bindScheduledExecutionContext(admission.operationalRunInstance, {
          ...scheduled.facts,
          assertCurrent: () => admission.assertCurrent(),
        });
        try {
          const { runCliAgent: run } = await import("./cli-runner.js");
          const result = await run({
            ...runParams,
            runId,
            config,
            workspaceDir: state.workspaceDir,
            trigger: "cron",
            jobId: "dreaming",
            preparedRunAdmission: admission,
          });
          const outcome = resolveCronPayloadOutcome({
            payloads: result.payloads ?? [],
            runLevelError: result.meta.error,
          });
          expect(complete, JSON.stringify(fixture.logger.error.mock.calls)).toHaveBeenCalledOnce();
          expect(outcome.hasFatalErrorPayload, JSON.stringify(result)).toBe(true);
          expect(JSON.stringify(result)).not.toContain("/private/other-agent");
          expect(complete).toHaveBeenCalledOnce();
          expect(
            classifyEmbeddedAgentRunResultForModelFallback({
              result,
              provider: runParams.provider,
              model: runParams.model,
            }),
          ).toBeNull();
          const terminal = resolveCronAgentTerminalOutcome({
            phase: "end",
            data: result.meta,
            signal: new AbortController().signal,
          });
          const classification = resolveCronAgentErrorClassification(
            terminal,
            result.meta.error?.reason,
          );
          expect(
            resolveTransientCronRetryDecision({
              error: outcome.embeddedRunError,
              errorClassification: classification,
              consecutiveErrors: 1,
            }),
          ).toMatchObject({ retryable: false });
          const startedAt = Date.now();
          const enqueueSessionEvent = vi.fn();
          const job = makeCronJob({
            id: "dreaming",
            delivery: { mode: "none" },
            schedule: { kind: "every", everyMs: 3_600_000, anchorMs: startedAt },
          });
          const cron = createCronRegressionState({
            storePath: path.join(state.workspaceDir, "cron-test.sqlite"),
            nowMs: () => startedAt + 10,
            enqueueSessionEvent,
            runIsolatedAgentJob: async () => {
              throw new Error("Unexpected scheduler retry");
            },
          });
          const deferredNotifications: DeferredCronNotifications = [];
          applyJobResult(
            cron,
            job,
            {
              status: outcome.hasFatalErrorPayload ? "error" : "ok",
              error: outcome.embeddedRunError,
              errorClassification: classification,
              errorReason: resolveCronRunErrorReason(
                outcome.embeddedRunError,
                runParams.provider,
                classification,
              ),
              startedAt,
              endedAt: startedAt + 10,
            },
            { deferredNotifications },
          );
          expect(job.enabled).toBe(true);
          expect(job.state.nextRunAtMs).toBe(startedAt + 3_600_000);
          for (const elapsed of [30_000, 60_000, 300_000, 900_000, 3_599_999]) {
            expect(isRunnableJob({ job, nowMs: startedAt + elapsed })).toBe(false);
          }
          expect(isRunnableJob({ job, nowMs: startedAt + 3_600_000 })).toBe(true);
          expect(complete).toHaveBeenCalledOnce();
          await runPostPersistCronNotifications(cron, deferredNotifications);
          expect(enqueueSessionEvent).toHaveBeenCalledTimes(reason === "auth" ? 1 : 0);
          if (reason === "auth") {
            expect(enqueueSessionEvent.mock.calls[0]?.[0]).toContain(
              "It stays scheduled and runs again by itself once an account is signed in.",
            );
          }
          expect(job.state.lastErrorReason).toBe(reason);
        } finally {
          unbind();
          admission.close();
        }
      });
    },
  );

  it.each(["conversation", "token only", "unbound declaration"] as const)(
    "does not sweep for an admitted %s job",
    async (source) => {
      await withOpenClawTestState({ label: "dreaming-identity" }, async (state) => {
        const complete = vi.fn(async () => ({ text: "unexpected diary" }));
        const fixture = await createDreamingHookFixture(state.workspaceDir, complete);
        const otherWorkspace = state.path("other-workspace");
        await fs.mkdir(otherWorkspace);
        await fs.writeFile(path.join(otherWorkspace, "KEEP"), "unrelated workspace");
        fixture.config.agents!.entries!.other = { workspace: otherWorkspace };
        const { runner } = createHookRunnerWithRegistry([
          { hookName: "before_agent_reply", handler: fixture.handler },
        ]);
        hasHooksMock.mockImplementation((name) => name === "before_agent_reply");
        replyMock.mockImplementation(runner.runBeforeAgentReply);
        executeMock.mockResolvedValue({ text: "ordinary automation reply" });
        const runId = `dreaming-identity-${source}`;
        const admission = prepareSystemAgentRunAdmission(
          fixture.config,
          runId,
          "main",
          "dreaming-identity",
        );
        const scheduled = buildScheduledExecutionContext(
          {
            id: "colliding-job",
            declarationKey: source === "token only" ? undefined : DREAMING_TEST_DECLARATION,
            sessionTarget: "isolated",
            payload: { kind: "agentTurn", message: runParams.prompt },
            ...(source === "conversation"
              ? {
                  sourceConversation: {
                    sessionKey: "agent:main:conversation",
                    sessionId: "conversation",
                  },
                }
              : {}),
            ...(source === "unbound declaration"
              ? { owner: { agentId: "main", sessionKey: "agent:main:conversation" } }
              : {}),
          },
          {
            trigger: "cron",
            occurrence: { runId, executionRevision: "1" },
            agentId: "main",
            runSessionKey: "agent:main:cron:colliding",
            agentMainSessionKey: "agent:main:main",
            agentSandboxMode: "off",
            parentRow: { sessionId: "conversation", archived: false, sandboxRequired: false },
            requesterCheck: { owner: true },
          },
        );
        if (scheduled.status !== "ready") {
          throw new Error("fixture admission failed");
        }
        const unbind = bindScheduledExecutionContext(admission.operationalRunInstance, {
          ...scheduled.facts,
          assertCurrent: () => admission.assertCurrent(),
        });
        try {
          const { runCliAgent: run } = await import("./cli-runner.js");
          const result = await run({
            ...runParams,
            runId,
            config: fixture.config,
            workspaceDir: state.workspaceDir,
            trigger: "cron",
            jobId: "colliding-job",
            preparedRunAdmission: admission,
          });
          expect(result.payloads?.[0]?.text).toBe("ordinary automation reply");
          expect(complete).not.toHaveBeenCalled();
          expect(await fixture.readDreams()).toBe("");
          expect(await fs.readdir(otherWorkspace)).toEqual(["KEEP"]);
          expect(JSON.stringify(result)).not.toContain(otherWorkspace);
        } finally {
          unbind();
          admission.close();
        }
      });
    },
  );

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

    const handedOff = vi.fn();
    const beforePrompt = async () => {
      await Promise.resolve();
      handedOff();
    };
    await expect(
      runCliAgent({ userTurnTranscriptRecorder: recorder, beforePrompt }),
    ).resolves.toMatchObject({ meta: { livenessState: "blocked" } });
    expect(handedOff).toHaveBeenCalledBefore(beforeRunMock);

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

  it("lets before_agent_reply claim cron runs before the CLI subprocess is invoked", async () => {
    const logInfoSpy = vi.spyOn(cliBackendLog, "info").mockImplementation(() => undefined);
    hasHooksMock.mockImplementation((hookName) => hookName === "before_agent_reply");
    replyMock.mockResolvedValue({
      handled: true,
      reply: { text: "dreaming claimed via cli runner" },
    });
    const onExecutionPhase = vi.fn();

    try {
      const result = await runCliAgent({
        trigger: "cron",
        jobId: "cron-job-123",
        chatId: "native-chat-123",
        onExecutionPhase,
      });

      expect(replyMock).toHaveBeenCalledTimes(1);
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
