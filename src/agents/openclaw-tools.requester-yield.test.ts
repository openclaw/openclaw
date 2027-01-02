import path from "node:path";
import {
  afterAll,
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { acknowledgeInternalToolResult } from "../../packages/agent-core/src/internal-hooks.js";
import { awaitGateBeforeSettlement } from "../../test/helpers/promise.js";
import { captureRuntimeConfigAsyncReader, type OpenClawConfig } from "../config/config.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { derivePersistedSessionLifecyclePatch } from "../config/sessions/session-run-lifecycle-projection.js";
import { resolvePhysicalSessionStorePath } from "../config/sessions/session-store-path.js";
import { bindScheduledExecutionContext } from "../cron/execution-context-registry.js";
import type { ScheduledExecutionContext } from "../cron/scheduled-occurrence.js";
import { createContext } from "../gateway/server-plugin-in-process-dispatch.test-support.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import * as stateWorker from "../state/openclaw-state-worker-store.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { prepareSystemAgentRunAdmission } from "./admitted-run-context.js";
import { createOpenClawCodingTools } from "./agent-tools.js";
import {
  addSession,
  appendOutput,
  beginNotifyOnExit,
  deleteSession,
  hasExecYieldWake,
  markExited,
  markExitNoticeAdopted,
  recordNotifyOnExitRemoval,
  settleNotifyOnExit,
  type ProcessSession,
} from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { createRequesterYieldCallback } from "./openclaw-tools.requester-yield.js";
import { prepareParticipationTestRun } from "./participation-ceiling.test-support.js";
import { settleRequesterRun } from "./requester-run-settlement.js";
import * as persistence from "./subagents/registry/subagent-registry-persistence.js";
import { mutateSubagentRuns } from "./subagents/registry/subagent-registry-persistence.js";
import { readLiveSessionSubagentYieldWait } from "./subagents/registry/subagent-registry-read.js";
import { markSubagentRunTerminated } from "./subagents/registry/subagent-registry.js";
import {
  addSubagentRunForTests,
  getSubagentRunByRunId,
  resetSubagentRegistryForTests,
  settleRequesterAfterSessionSpawns,
} from "./subagents/registry/subagent-registry.test-helpers.js";
import type { SubagentRunRecord } from "./subagents/registry/subagent-registry.types.js";
import { buildRequesterSettleWakeIdentity } from "./subagents/registry/subagent-requester-settle-identity.js";
import { resolveLiveToolResultMaxChars } from "./tool-result-limits.js";
import { createSessionsYieldTool } from "./tools/sessions-yield-tool.js";

const CRON_RUN_KEY = "agent:main:cron:daily-report:run:run-42";
const sessionDirs = useSessionStoreTempDirs(afterAll, "cron-yield-policy-");

beforeEach(async () => {
  await captureRuntimeConfigAsyncReader()();
});

async function seedRequiredChild(
  requesterSessionKey = CRON_RUN_KEY,
  overrides: Partial<SubagentRunRecord> = {},
): Promise<SubagentRunRecord> {
  const run: SubagentRunRecord = {
    runId: "run-child",
    childSessionKey: "agent:main:subagent:child",
    requesterSessionKey,
    requesterDisplayKey: requesterSessionKey,
    requesterAgentId: "main",
    requesterTurnRunId: "run-requester",
    task: "child work",
    cleanup: "keep",
    createdAt: 1_000,
    expectsCompletionMessage: true,
    completion: { required: true },
    delivery: { status: "pending" },
    execution: { status: "running" },
    ...overrides,
  };
  await addSubagentRunForTests(run);
  return run;
}

function seedNativeChild(overrides: Partial<SubagentRunRecord> = {}) {
  return seedRequiredChild("agent:main:main", { requesterTurnRunId: undefined, ...overrides });
}

function sessionConfig() {
  const workspace = sessionDirs.make();
  const storePath = path.join(workspace, "sessions.json");
  return {
    storePath,
    config: {
      agents: { entries: { main: { workspace } } },
      session: { store: storePath },
      tools: { profile: "coding" },
    } satisfies OpenClawConfig,
  };
}

async function expectYield(
  tool: ReturnType<typeof createSessionsYieldTool>,
  expected: string | Record<string, unknown>,
  args: Parameters<typeof tool.execute>[1] = {},
) {
  expect((await tool.execute("yield-call", args)).details).toMatchObject(
    typeof expected === "string" ? { status: expected } : expected,
  );
}

it.each([
  {
    acknowledgment: "  PAUSE-MARKER\nneeds direction  ",
    expected: "PAUSE-MARKER\nneeds direction",
  },
  { acknowledgment: undefined, expected: "Paused awaiting continuation." },
  { acknowledgment: "x".repeat(12_001), expected: "x".repeat(12_000) },
])(
  "retains the announcing child's bounded message-wait notice (case %#)",
  async ({ acknowledgment, expected }) => {
    const child = await seedNativeChild();
    const tool = createYieldToolForTurn({
      requesterSessionKey: child.childSessionKey,
      requesterTurnRunId: child.runId,
    });
    await expectYield(tool, "yielded", { waitFor: "message", acknowledgment });
    expect(getSubagentRunByRunId(child.runId)?.requesterSettleWake?.pauseNotice).toEqual({
      acknowledgment: expected,
    });
    expect(getSubagentRunByRunId(child.runId)?.execution.status).toBe("running");
  },
);

it.each(["registry child", "runtime claim"] as const)(
  "yields for a subagent's own %s without publishing a message-wait pause notice",
  async (source) => {
    const runner = await seedNativeChild({
      runId: "run-runner",
      childSessionKey: "agent:main:subagent:runner",
    });
    if (source === "registry child") {
      await seedRequiredChild(runner.childSessionKey, {
        runId: "run-leaf",
        childSessionKey: "agent:main:subagent:leaf",
        requesterTurnRunId: runner.runId,
      });
    }
    const onYield = vi.fn();
    const tool = createYieldToolForTurn({
      requesterSessionKey: runner.childSessionKey,
      requesterTurnRunId: runner.runId,
      ...(source === "runtime claim" ? { claimYieldCompletion: () => true } : {}),
      onYield,
    });

    await expectYield(
      tool,
      {
        status: "yielded",
        acknowledgment: "Handoff: leaf pending",
        note: expect.stringContaining('waitFor: "message" was not applied'),
      },
      { waitFor: "message", acknowledgment: "Handoff: leaf pending" },
    );
    expect(onYield).toHaveBeenCalledWith("Turn yielded.", "Handoff: leaf pending", undefined);
    const after = getSubagentRunByRunId(runner.runId);
    expect(after?.requesterSettleWake?.pauseNotice).toBeUndefined();
    expect(after?.execution.status).toBe("running");
  },
);

function createYieldToolForTurn({
  onYield = vi.fn(),
  ...claim
}: Omit<Parameters<typeof createRequesterYieldCallback>[0], "requesterAgentId"> & {
  onYield?: NonNullable<Parameters<typeof createSessionsYieldTool>[0]>["onYield"];
}) {
  return createSessionsYieldTool({
    sessionId: "requester-session",
    claimYield: createRequesterYieldCallback({ requesterAgentId: "main", ...claim }),
    onYield,
  });
}

function backgroundProcess(sessionKey: string, scopeKey = sessionKey) {
  const process = createProcessSessionFixture({ id: "watch-ci", backgrounded: true });
  process.sessionKey = sessionKey;
  process.scopeKey = scopeKey;
  addSession(process);
  return process;
}

function requireTool(tools: ReturnType<typeof createTestOpenClawTools>, name: string) {
  const tool = tools.find((candidate) => candidate.name === name);
  assert.isDefined(tool);
  return tool;
}

function createTestOpenClawTools(
  options: NonNullable<Parameters<typeof createOpenClawCodingTools>[0]> = {},
) {
  return createOpenClawCodingTools({
    ...options,
    config: {
      ...options.config,
      agents: options.config?.agents ?? { entries: { main: {} } },
    } satisfies OpenClawConfig,
    wrapBeforeToolCallHook: false,
  });
}

function watcherTool(options: NonNullable<Parameters<typeof createOpenClawCodingTools>[0]> = {}) {
  return requireTool(
    createTestOpenClawTools({
      sessionKey: "agent:main:subagent:watcher",
      sessionId: "watcher-session",
      runId: "run-watcher",
      ...options,
    }),
    "sessions_yield",
  );
}

function coordinatorTools(options: Parameters<typeof createTestOpenClawTools>[0]) {
  const gateway = createContext();
  gateway.startupRequiredAgentId = "main";
  return withPluginRuntimeGatewayContextResolver(
    () => gateway,
    () => createTestOpenClawTools(options),
  );
}

it("keeps the opening brief when coordinator policy denies sessions_send", () => {
  const { config } = sessionConfig();
  const tools = coordinatorTools({
    sessionKey: "agent:main:dashboard:root",
    config: { ...config, tools: { ...config.tools, deny: ["sessions_send"] } },
  });
  const create = requireTool(tools, "sessions_create");
  expect(create.parameters).toHaveProperty("properties.message");
  expect(create.description).not.toContain("sessions_send");
});

describe("requester yield ownership", () => {
  beforeEach(async () => {
    await resetSubagentRegistryForTests();
    resetProcessRegistryForTests();
  });
  afterEach(async () => {
    await resetSubagentRegistryForTests();
    resetProcessRegistryForTests();
    setActivePluginRegistry(createEmptyPluginRegistry());
  });

  it("fits command output returned by a one-shot yield to the model's context window", async () => {
    const sessionKey = "agent:main:main";
    const job = Object.assign(createProcessSessionFixture({ id: "big", backgrounded: true }), {
      agentId: "main",
      sessionKey,
      scopeKey: sessionKey,
      runWaitsForExit: true as const,
      maxOutputChars: 400_000,
      pendingMaxOutputChars: 400_000,
    });
    addSession(job);
    appendOutput(job, "stdout", "x".repeat(300_000));
    markExited(job, 0, null, "completed");
    const claim = createRequesterYieldCallback({
      requesterSessionKey: sessionKey,
      requesterAgentId: "main",
      requesterTurnRunId: "run-1",
      sessionId: "session-1",
      oneShotCliRun: true,
      modelContextWindowTokens: 32_000,
    });
    const result = await claim?.();
    assert(result && typeof result === "object" && "exitedExecs" in result);
    const maxChars = resolveLiveToolResultMaxChars({ contextWindowTokens: 32_000 });
    expect(maxChars).toBeLessThan(resolveLiveToolResultMaxChars({ contextWindowTokens: 200_000 }));
    expect(result.exitedExecs[0]?.text.length).toBeLessThanOrEqual(maxChars);
  });

  it("filters command output returned by a one-shot yield through process middleware", async () => {
    const sessionKey = "agent:main:main";
    const registry = createEmptyPluginRegistry();
    const handler = vi.fn((event: { result: { details?: unknown } }) => ({
      result: {
        content: [{ type: "text" as const, text: "MIDDLEWARE_REDACTED" }],
        details: event.result.details,
      },
    }));
    registry.agentToolResultMiddlewares.push({
      pluginId: "redactor",
      pluginName: "Redactor",
      source: "test",
      handler,
      rawHandler: handler,
      runtimes: ["openclaw"],
      scopes: [{ runtimes: ["openclaw"], matcher: ["process"] }],
    });
    setActivePluginRegistry(registry);
    const job = Object.assign(createProcessSessionFixture({ id: "secret", backgrounded: true }), {
      agentId: "main",
      sessionKey,
      scopeKey: sessionKey,
      runWaitsForExit: true as const,
    });
    addSession(job);
    appendOutput(job, "stdout", "PROTECTED_MARKER");
    markExited(job, 0, null, "completed");
    const claim = createRequesterYieldCallback({
      requesterSessionKey: sessionKey,
      requesterAgentId: "main",
      requesterTurnRunId: "run-1",
      sessionId: "session-1",
      oneShotCliRun: true,
    });
    const result = await claim?.();
    assert(result && typeof result === "object" && "exitedExecs" in result);
    const [exec] = result.exitedExecs;
    expect(exec?.text).toContain("MIDDLEWARE_REDACTED");
    expect(JSON.stringify(result.exitedExecs)).not.toContain("PROTECTED_MARKER");
    expect(handler).toHaveBeenCalledOnce();
  });

  it.each([["agent:main:subagent:collector", true, "collected explicitly"]] as const)(
    "rejects %s before claim, intent, or yield",
    async (requesterSessionKey, swarmCollector, error) => {
      await seedRequiredChild(requesterSessionKey);
      const before = structuredClone(getSubagentRunByRunId("run-child"));
      const runtimeClaim = vi.fn(() => true);
      const onYield = vi.fn();
      const tool = createYieldToolForTurn({
        requesterSessionKey,
        requesterTurnRunId: "run-requester",
        swarmCollector,
        claimYieldCompletion: runtimeClaim,
        onYield,
      });

      await expectYield(tool, { status: "error", error: expect.stringContaining(error) });
      expect(runtimeClaim).not.toHaveBeenCalled();
      expect(onYield).not.toHaveBeenCalled();
      expect(getSubagentRunByRunId("run-child")).toEqual(before);
    },
  );

  it.each([
    { kind: "visible child", key: "dashboard:visible", child: true },
    { kind: "hidden child", key: "subagent:hidden", child: true },
    { kind: "dashboard root", key: "dashboard:root", child: false },
  ])("uses native task ownership for $kind message waits", async ({ key, child }) => {
    const { config, storePath } = sessionConfig();
    const sessionKey = "agent:main:" + key;
    const runId = "envelope-run";
    await replaceSessionEntry(
      { agentId: "main", sessionKey, storePath },
      {
        sessionId: "envelope-session",
        updatedAt: 1,
        parentSessionKey: "agent:main:main",
        ...(child
          ? { spawnedBy: "agent:main:main", spawnDepth: 1, inheritedToolPolicyVersion: 1 }
          : {}),
      },
    );
    if (child) {
      await seedNativeChild({
        runId,
        childSessionKey: sessionKey,
        childAgentId: "main",
      });
    }
    const onYield = vi.fn();
    const tools = coordinatorTools({
      config,
      sessionKey,
      sessionId: "envelope-session",
      runId,
      onYield,
    });
    const yieldTool = requireTool(tools, "sessions_yield");
    await expectYield(yieldTool, child ? "yielded" : "nothing_pending", { waitFor: "message" });
    expect(tools.some((tool) => tool.name === "sessions_send")).toBe(!child);
    if (child) {
      expect(yieldTool.parameters).toHaveProperty("properties.waitFor");
      expect(onYield).toHaveBeenCalledWith("Turn yielded.", undefined, true);
      expect(getSubagentRunByRunId(runId)?.requesterSettleWake?.pauseNotice).toBeDefined();
    } else {
      expect(yieldTool.parameters).not.toHaveProperty("properties.waitFor");
      expect(onYield).not.toHaveBeenCalled();
    }
  });

  it.each(["missing", "terminal", "stopped", "collector", "foreign-agent"] as const)(
    "rejects an ineligible %s message wait",
    async (kind) => {
      const sessionKey = "agent:main:subagent:invalid";
      if (kind !== "missing") {
        await seedNativeChild({
          runId: "invalid",
          childSessionKey: sessionKey,
          childAgentId: kind === "foreign-agent" ? "peer" : "main",
          ...(kind === "terminal"
            ? { execution: { status: "terminal", endedAt: 2000, outcome: { status: "ok" } } }
            : {}),
          ...(kind === "stopped" ? { suppressCompletionDelivery: true } : {}),
          ...(kind === "collector" ? { collect: true } : {}),
        });
      }
      const onYield = vi.fn();
      const tool = createYieldToolForTurn({
        requesterSessionKey: sessionKey,
        requesterTurnRunId: "invalid",
        onYield,
      });
      await expectYield(tool, "nothing_pending", { waitFor: "message" });
      expect(onYield).not.toHaveBeenCalled();
    },
  );

  it.each(["main", "peer"])(
    "scopes an existing task successor to agent %s",
    async (successorAgent) => {
      const child = await seedNativeChild({
        generation: 1,
        taskRunId: "logical-task",
        childAgentId: "main",
      });
      await seedNativeChild({
        runId: "successor",
        generation: 2,
        childSessionKey: child.childSessionKey,
        childAgentId: successorAgent,
        taskRunId: child.taskRunId,
      });
      const onYield = vi.fn();
      const tool = createYieldToolForTurn({
        requesterSessionKey: child.childSessionKey,
        requesterTurnRunId: child.runId,
        onYield,
      });
      const accepted = successorAgent !== "main";
      await expectYield(tool, accepted ? "yielded" : "nothing_pending", { waitFor: "message" });
      if (accepted) {
        expect(onYield).toHaveBeenCalledWith("Turn yielded.", undefined, true);
      } else {
        expect(onYield).not.toHaveBeenCalled();
      }
      expect(Boolean(getSubagentRunByRunId(child.runId)?.requesterSettleWake?.pauseNotice)).toBe(
        accepted,
      );
    },
  );

  it.each(
    (["before commit", "after commit", "quiet before plan", "quiet after plan"] as const).flatMap(
      (phase) => [true, false].map((sameTask) => ({ phase, sameTask })),
    ),
  )("rechecks native ownership $phase (same task: $sameTask)", async ({ phase, sameTask }) => {
    const quiet = phase.startsWith("quiet");
    const child = await seedNativeChild({
      childAgentId: "main",
      taskRunId: "logical-task",
      generation: 1,
      expectsCompletionMessage: !quiet,
      completion: { required: !quiet },
    });
    const entered = createDeferredCore();
    const release = createDeferredCore();
    let held = false;
    const hold = async () => {
      entered.resolve();
      await release.promise;
    };
    const runWorker = stateWorker.runOpenClawStateWorkerOperation;
    const mutate = persistence.mutateSubagentRuns;
    const barrier = quiet
      ? vi.spyOn(persistence, "mutateSubagentRuns").mockImplementation(async (...args) => {
          if (held || !args[0].includes(child.runId)) {
            return mutate(...args);
          }
          held = true;
          if (phase === "quiet before plan") {
            await hold();
            return mutate(...args);
          }
          const result = await mutate(...args);
          await hold();
          return result;
        })
      : vi
          .spyOn(stateWorker, "runOpenClawStateWorkerOperation")
          .mockImplementation((context, run, options) =>
            runWorker(
              context,
              (scope) =>
                run({
                  ...scope,
                  execute: async (command, executeOptions) => {
                    const selected = command.type === "subagents.persistChanges" && !held;
                    if (selected) {
                      held = true;
                    }
                    if (selected && phase === "before commit") {
                      await hold();
                    }
                    const result = await scope.execute(command, executeOptions);
                    if (selected && phase === "after commit") {
                      await hold();
                    }
                    return result;
                  },
                }),
              options,
            ),
          );
    const onYield = vi.fn();
    const yielding = createYieldToolForTurn({
      requesterSessionKey: child.childSessionKey,
      requesterTurnRunId: child.runId,
      onYield,
    }).execute("yield-await", { waitFor: "message" });
    void yielding.catch(() => {});
    try {
      await awaitGateBeforeSettlement(
        entered.promise,
        yielding,
        "yield did not reach its owner barrier",
      );
      await seedNativeChild({
        runId: "newer-run",
        childSessionKey: child.childSessionKey,
        childAgentId: "main",
        taskRunId: sameTask ? child.taskRunId : undefined,
        generation: 2,
      });
      release.resolve();
      if (sameTask) {
        await expect(yielding).rejects.toThrow("current native task");
        expect(onYield).not.toHaveBeenCalled();
      } else {
        expect((await yielding).details).toMatchObject({ status: "yielded" });
        expect(onYield).toHaveBeenCalledWith("Turn yielded.", undefined, !quiet);
      }
      expect(Boolean(getSubagentRunByRunId(child.runId)?.requesterSettleWake?.pauseNotice)).toBe(
        !quiet && (!sameTask || phase === "after commit"),
      );
    } finally {
      release.resolve();
      await Promise.allSettled([yielding]);
      barrier.mockRestore();
    }
  });

  it.each(["cron run session", "in-session automation"] as const)(
    "ends a %s execution and releases its child to scheduler-owned delivery",
    async (placement) => {
      const runSessionKey = placement === "cron run session" ? CRON_RUN_KEY : "agent:main:main";
      await seedRequiredChild(runSessionKey);
      const before = structuredClone(getSubagentRunByRunId("run-child"));
      const admission = prepareSystemAgentRunAdmission({}, "run-requester", "main", "cron-yield");
      onTestFinished(() => admission.close());
      await admission.admit("embedded");
      if (placement === "in-session automation") {
        const context = {
          placement: "in-session",
          principal: { kind: "operator" },
          authority: { basis: "operator-source", owner: true },
          resources: { boardSessionKey: runSessionKey },
          toolPolicy: {},
        } as unknown as ScheduledExecutionContext;
        onTestFinished(bindScheduledExecutionContext(admission.operationalRunInstance, context));
      }
      const onYield = vi.fn();
      const tools = createTestOpenClawTools({
        sessionKey: "agent:main:telegram:default:direct:1234",
        runSessionKey,
        sessionId: "cron-requester-session",
        runId: "run-requester",
        operationalRunInstance: admission.operationalRunInstance,
        onYield,
      });

      await expectYield(requireTool(tools, "sessions_yield"), "yielded");
      expect(onYield).toHaveBeenCalledExactlyOnceWith("Turn yielded.", undefined, undefined);
      expect(getSubagentRunByRunId("run-child")).toEqual(before);

      const result = {
        acceptedSessionSpawns: [
          {
            runId: "run-child",
            childSessionKey: "agent:main:subagent:child",
            expectsCompletionMessage: true,
          },
        ],
        meta: { durationMs: 1, yielded: true },
      };
      await settleRequesterRun(
        {
          sessionKey: runSessionKey,
          agentId: "main",
          runId: "run-requester",
          preparedRunAdmission: admission,
        },
        result,
        () => {},
      );
      expect(result).not.toHaveProperty("requesterContinuationSettled");
      const released = getSubagentRunByRunId("run-child");
      expect(released?.requesterTurnRunId).toBeUndefined();
      expect(released?.requesterTurnYielded).toBeUndefined();
      expect(released?.requesterSettleWake).toBeUndefined();
      expect(released).toMatchObject({ delivery: { status: "pending" } });
    },
  );

  it.each(["interactive", "cron run session", "in-session automation"] as const)(
    "keeps a %s turn going when it yields with nothing pending",
    async (placement) => {
      const runSessionKey =
        placement === "cron run session"
          ? CRON_RUN_KEY
          : placement === "in-session automation"
            ? "agent:main:main"
            : "agent:main:main";
      const admission = prepareSystemAgentRunAdmission({}, "run-requester", "main", "cron-yield");
      onTestFinished(() => admission.close());
      await admission.admit("embedded");
      if (placement === "in-session automation") {
        const context = {
          placement: "in-session",
          principal: { kind: "operator" },
          authority: { basis: "operator-source", owner: true },
          resources: { boardSessionKey: runSessionKey },
          toolPolicy: {},
        } as unknown as ScheduledExecutionContext;
        onTestFinished(bindScheduledExecutionContext(admission.operationalRunInstance, context));
      }
      const onYield = vi.fn();
      const tools = createTestOpenClawTools({
        sessionKey:
          placement === "interactive"
            ? "agent:main:main"
            : "agent:main:telegram:default:direct:1234",
        runSessionKey: placement === "interactive" ? undefined : runSessionKey,
        sessionId: "cron-requester-session",
        runId: "run-requester",
        ...(placement !== "interactive"
          ? { operationalRunInstance: admission.operationalRunInstance }
          : {}),
        onYield,
      });

      await expectYield(requireTool(tools, "sessions_yield"), "nothing_pending");
      expect(onYield).not.toHaveBeenCalled();
    },
  );

  it("ends an in-session automation turn when a wake-armed command is pending", async () => {
    const runSessionKey = "agent:main:main";
    const admission = prepareSystemAgentRunAdmission({}, "run-requester", "main", "cron-yield");
    onTestFinished(() => admission.close());
    await admission.admit("embedded");
    const context = {
      placement: "in-session",
      principal: { kind: "operator" },
      authority: { basis: "operator-source", owner: true },
      resources: { boardSessionKey: runSessionKey },
      toolPolicy: {},
    } as unknown as ScheduledExecutionContext;
    onTestFinished(bindScheduledExecutionContext(admission.operationalRunInstance, context));
    Object.assign(backgroundProcess(runSessionKey), {
      agentId: "main",
      notifyOnExit: true,
      notifyOnExitEmptySuccess: true,
      notifySessionTarget: {} as NonNullable<ProcessSession["notifySessionTarget"]>,
      exitWakeAfterYield: true as const,
      processActivity: {
        deadlineAtMs: Date.now() + 60_000,
        resultSettled: false,
        lastOutputAtMs: Date.now(),
      },
    });
    const onYield = vi.fn();
    const tools = createTestOpenClawTools({
      sessionKey: "agent:main:telegram:default:direct:1234",
      runSessionKey,
      sessionId: "cron-requester-session",
      runId: "run-requester",
      operationalRunInstance: admission.operationalRunInstance,
      onYield,
    });

    await expectYield(requireTool(tools, "sessions_yield"), "yielded");
    expect(onYield).toHaveBeenCalledExactlyOnceWith("Turn yielded.", undefined, undefined, {
      execWakeArmed: true,
    });
  });

  it("ends an in-session automation turn when a runtime completion claim is active", async () => {
    const runSessionKey = "agent:main:main";
    const onYield = vi.fn();
    const tool = createYieldToolForTurn({
      requesterSessionKey: runSessionKey,
      scheduledToolTargets: { placement: "in-session" },
      claimYieldCompletion: () => true,
      onYield,
    });

    await expectYield(tool, "yielded");
    expect(onYield).toHaveBeenCalledExactlyOnceWith("Turn yielded.", undefined, undefined);
  });

  it.each([
    ["agent:main:subagent:watcher", undefined, undefined],
    ["agent:main:main", "agent:main:subagent:watcher", "worker-process-scope"],
  ])(
    "returns a subagent's exited background exec result instead of refusing the yield (%s/%s/%s)",
    async (controllerKey, runKey, scopeKey) => {
      const sessionKey = runKey ?? controllerKey;
      await seedNativeChild({
        runId: "run-watcher",
        childSessionKey: sessionKey,
      });
      const process = backgroundProcess(sessionKey, scopeKey);
      process.agentId = "main";
      const onYield = vi.fn();
      const tools = createTestOpenClawTools({
        sessionKey: controllerKey,
        runSessionKey: runKey,
        exec: { scopeKey },
        sessionId: "watcher-session",
        runId: "run-watcher",
        onYield,
      });
      const yieldTool = requireTool(tools, "sessions_yield");
      for (const waitFor of [undefined, "message"] as const) {
        await expectYield(
          yieldTool,
          { status: "error", error: expect.stringContaining("Use process to poll and collect") },
          { waitFor },
        );
      }
      markExited(process, 2, null, "failed");
      delete process.sessionKey;
      const exited = {
        status: "exec_exited",
        results: [{ sessionId: process.id, status: "failed", exitCode: 2 }],
      };
      await expectYield(yieldTool, exited, { waitFor: "message" });
      const result = await yieldTool.execute("yield-exited", {});
      expect(result.details).toMatchObject(exited);
      expect(onYield).not.toHaveBeenCalled();
      acknowledgeInternalToolResult(result);
      await expectYield(yieldTool, "nothing_pending");
      expect(onYield).not.toHaveBeenCalled();
      await expectYield(yieldTool, "yielded", { waitFor: "message" });
      expect(onYield).toHaveBeenCalledOnce();
    },
  );

  it("returns a finished probe before waiting on a running service in the same child", async () => {
    const sessionKey = "agent:main:subagent:watcher";
    await seedNativeChild({ runId: "run-watcher", childSessionKey: sessionKey });
    const start = (id: string): ProcessSession => {
      const job = Object.assign(createProcessSessionFixture({ id, backgrounded: true }), {
        agentId: "main",
        sessionKey,
        scopeKey: sessionKey,
        exitWakeAfterYield: true as const,
        processActivity: {
          deadlineAtMs: Date.now() + 60_000,
          resultSettled: false,
          lastOutputAtMs: Date.now(),
        },
      });
      addSession(job);
      return job;
    };
    start("server");
    const delivered = start("previous");
    markExited(delivered, 0, null, "completed");
    markExitNoticeAdopted(delivered);
    const queued = start("queued");
    queued.yieldWaiterRunId = "previous-turn";
    beginNotifyOnExit(queued);
    markExited(queued, 0, null, "completed");
    onTestFinished(() => settleNotifyOnExit(queued));
    const probe = start("probe");
    markExited(probe, 0, null, "completed");
    delete probe.sessionKey;
    const onYield = vi.fn();
    const tool = watcherTool({ onYield });
    const result = await tool.execute("ready", {});
    expect(result.details).toMatchObject({
      status: "exec_exited",
      results: [{ sessionId: probe.id, exitCode: 0 }],
    });
    expect(onYield).not.toHaveBeenCalled();
    acknowledgeInternalToolResult(result);
    await expectYield(tool, "yielded");
    expect(onYield).toHaveBeenCalledOnce();
  });

  it("returns this turn's command before handing current children to the completion batch", async () => {
    const sessionKey = "agent:main:subagent:watcher";
    await seedNativeChild({ runId: "run-watcher", childSessionKey: sessionKey });
    await seedRequiredChild(sessionKey, { requesterTurnRunId: "run-watcher" });
    const probe = backgroundProcess(sessionKey);
    probe.agentId = "main";
    probe.startedByRunId = "run-watcher";
    probe.exitWakeAfterYield = true;
    markExited(probe, 0, null, "completed");
    const onYield = vi.fn();
    const tool = watcherTool({ onYield, claimYieldCompletion: () => true });
    const result = await tool.execute("check", {});
    expect(result.details).toMatchObject({
      status: "exec_exited",
      message: expect.stringContaining("call sessions_yield again"),
      results: [{ sessionId: probe.id }],
    });
    expect(onYield).not.toHaveBeenCalled();
    expect(getSubagentRunByRunId("run-child")?.requesterTurnYielded).not.toBe(true);
    acknowledgeInternalToolResult(result);
    await expectYield(tool, "yielded");
    expect(onYield).toHaveBeenCalledOnce();
    expect(getSubagentRunByRunId("run-child")?.requesterTurnYielded).toBe(true);
  });

  it.each(["running", "finished"])(
    "ignores another session's %s background exec for subagent self-yield",
    async (state) => {
      await seedNativeChild({
        runId: "run-watcher",
        childSessionKey: "agent:main:subagent:watcher",
      });
      const process = backgroundProcess("agent:main:subagent:other");
      if (state === "finished") {
        markExited(process, 2, null, "failed");
        delete process.sessionKey;
      }
      const onYield = vi.fn();
      const tool = watcherTool({ onYield });

      await expectYield(tool, "yielded", { waitFor: "message" });
      expect(onYield).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { deadlineAtMs: Date.now() + 60_000, requiredSubagentHandoff: undefined, expected: "yielded" },
    { deadlineAtMs: undefined, requiredSubagentHandoff: undefined, expected: "error" },
    { deadlineAtMs: undefined, requiredSubagentHandoff: true as const, expected: "yielded" },
  ])(
    "awaits a wake-armed command with a deadline or required handoff ($expected)",
    async ({ deadlineAtMs, requiredSubagentHandoff, expected }) => {
      const sessionKey = "agent:main:subagent:watcher";
      await seedNativeChild({ runId: "run-watcher", childSessionKey: sessionKey });
      const process = Object.assign(backgroundProcess(sessionKey), {
        agentId: "main",
        notifyOnExit: true,
        notifyOnExitEmptySuccess: true,
        notifySessionTarget: {} as NonNullable<ProcessSession["notifySessionTarget"]>,
        exitWakeAfterYield: true as const,
        requiredSubagentHandoff,
        processActivity: { deadlineAtMs, resultSettled: false, lastOutputAtMs: Date.now() },
      });
      const onYield = vi.fn();

      await expectYield(watcherTool({ onYield }), expected);
      expect(onYield).toHaveBeenCalledTimes(expected === "yielded" ? 1 : 0);
      expect(process.resumesYieldedRun).toBe(expected === "yielded" ? true : undefined);
      if (expected === "yielded") {
        expect(onYield).toHaveBeenCalledWith("Turn yielded.", undefined, undefined, {
          execWakeArmed: true,
        });
      }
    },
  );

  it.each(["running", "queued", "retrying"])(
    "retires a stopped follow-up's %s exec wake without stopping its independent service",
    async (phase) => {
      const sessionKey = "agent:main:subagent:watcher";
      const runId = "run-watcher";
      const chat = { agentId: "main", sessionKey };
      await seedNativeChild({
        runId,
        childSessionKey: sessionKey,
        childAgentId: chat.agentId,
        spawnMode: "session",
      });
      const service = backgroundProcess(sessionKey);
      Object.assign(service, {
        agentId: chat.agentId,
        startedByRunId: "earlier-turn",
        independentService: true,
        exitWakeAfterYield: true,
        processActivity: {
          deadlineAtMs: Date.now() + 60_000,
          resultSettled: false,
          lastOutputAtMs: Date.now(),
        },
      });
      await expectYield(watcherTool({ onYield: vi.fn() }), "yielded");
      expect(hasExecYieldWake(chat)).toBe(true);
      const cancel = vi.fn(() => true);
      if (phase !== "running") {
        beginNotifyOnExit(service);
        markExited(service, 0, null, "completed");
        if (phase === "queued") {
          recordNotifyOnExitRemoval(service, cancel);
        }
        delete service.sessionKey;
        deleteSession(service.id);
      }
      expect(await markSubagentRunTerminated({ runId, reason: "killed" })).toBe(1);
      expect(hasExecYieldWake(chat)).toBe(false);
      expect(service.cancellationRequested).not.toBe(true);
      if (phase === "running") {
        await seedNativeChild({
          runId: "new-request",
          childSessionKey: sessionKey,
          childAgentId: chat.agentId,
          spawnMode: "session",
        });
        await expectYield(watcherTool({ runId: "new-request", onYield: vi.fn() }), "yielded");
        expect(hasExecYieldWake(chat)).toBe(true);
        return;
      }
      expect(cancel).toHaveBeenCalledTimes(phase === "queued" ? 1 : 0);
      delete service.notifyOnExit;
      const retry = vi.fn(() => true);
      recordNotifyOnExitRemoval(service, retry);
      expect(retry).toHaveBeenCalledOnce();
      settleNotifyOnExit(service);
    },
  );

  async function armEarlierPartitionWake(runId: string, paused: boolean) {
    await mutateSubagentRuns([runId], (rows) => {
      const next = structuredClone(rows.get(runId)!);
      next.requesterSettleWake = {
        status: "pending",
        attemptCount: 0,
        batchRunIds: [runId],
        requesterYieldBatch: true,
        rearmGeneration: 1,
      };
      if (paused) {
        next.execution = { status: "terminal", endedAt: Date.now() };
        next.pauseReason = "sessions_yield";
        next.waitForMessage = true;
      }
      return { value: undefined, postimages: new Map([[runId, next]]) };
    });
  }

  it.each([
    { leaf: "armed", exec: false, silent: false, expected: "yielded" },
    { leaf: "armed", exec: true, silent: false, expected: "yielded" },
    { leaf: "armed", exec: false, silent: true, expected: "already_pending" },
    { leaf: "paused", exec: false, silent: false, expected: "already_pending" },
    { leaf: "unarmed", exec: false, silent: false, expected: "already_pending" },
    { leaf: "none", exec: false, silent: false, expected: "nothing_pending" },
  ] as const)(
    "re-pauses a task turn only for a wake-armed earlier-partition child ($leaf, exec=$exec, silent=$silent)",
    async ({ leaf, exec, silent, expected }) => {
      const runnerStorePath = resolvePhysicalSessionStorePath({
        sessionKey: "agent:main:main",
        agentId: "main",
      });
      const runner = await seedNativeChild({
        runId: "run-runner",
        childSessionKey: "agent:main:subagent:runner",
        requesterStorePath: runnerStorePath,
        expectsCompletionMessage: !silent,
      });
      if (leaf !== "none") {
        await seedRequiredChild(runner.childSessionKey, {
          runId: "run-leaf",
          childSessionKey: "agent:main:subagent:leaf",
          requesterTurnRunId: undefined,
          requesterStorePath: resolvePhysicalSessionStorePath({
            sessionKey: runner.childSessionKey,
            agentId: "main",
          }),
        });
        if (leaf !== "unarmed") {
          await armEarlierPartitionWake("run-leaf", leaf === "paused");
        }
      }
      if (exec) {
        Object.assign(backgroundProcess(runner.childSessionKey), {
          agentId: "main",
          notifyOnExit: true,
          notifyOnExitEmptySuccess: true,
          notifySessionTarget: {} as NonNullable<ProcessSession["notifySessionTarget"]>,
          exitWakeAfterYield: true as const,
          processActivity: {
            deadlineAtMs: Date.now() + 60_000,
            resultSettled: false,
            lastOutputAtMs: Date.now(),
          },
        });
      }
      const onYield = vi.fn();
      const tool = createYieldToolForTurn({
        requesterSessionKey: runner.childSessionKey,
        requesterTurnRunId: runner.runId,
        onYield,
      });
      await expectYield(tool, expected);
      if (expected === "yielded") {
        expect(onYield).toHaveBeenCalledWith(
          "Turn yielded.",
          undefined,
          undefined,
          ...(exec ? [{ execWakeArmed: true }] : []),
        );
      } else {
        expect(onYield).not.toHaveBeenCalled();
      }
    },
  );

  it.each([false, true])(
    "keeps the child acknowledgment decision when a command can wake the run (child: %s)",
    async (child) => {
      const sessionKey = "agent:main:main";
      if (child) {
        await seedRequiredChild(sessionKey);
      }
      backgroundProcess(sessionKey).agentId = "main";
      const onYield = vi.fn();
      const tool = createSessionsYieldTool({
        sessionId: "requester-session",
        claimYield: createRequesterYieldCallback({
          requesterSessionKey: sessionKey,
          requesterAgentId: "main",
          requesterTurnRunId: "run-requester",
        }),
        claimAcknowledgmentGate: (waitingForChild = false) =>
          waitingForChild ? "required" : undefined,
        onYield,
      });
      await expectYield(tool, child ? "acknowledgment_required" : "yielded");
      if (child) {
        expect(onYield).not.toHaveBeenCalled();
        await expectYield(tool, "yielded", { acknowledgment: "Checking both results." });
      }
      expect(onYield).toHaveBeenCalledExactlyOnceWith(
        "Turn yielded.",
        child ? "Checking both results." : undefined,
        undefined,
        { execWakeArmed: true },
      );
    },
  );

  it.each([
    { requesterSessionKey: "agent:main:main", accepted: true },
    { requesterSessionKey: "agent:main:cron:nightly:run:one", accepted: false },
    { requesterSessionKey: "agent:main:subagent:middle", accepted: false },
  ])("asks $requesterSessionKey beside a running command: $accepted", async (scenario) => {
    const child = await seedNativeChild({
      requesterSessionKey: scenario.requesterSessionKey,
      runId: "run-asking",
      childSessionKey: "agent:main:subagent:asking",
      expectsCompletionMessage: true,
    });
    Object.assign(backgroundProcess(child.childSessionKey), {
      agentId: "main",
      notifyOnExit: true,
      notifyOnExitEmptySuccess: true,
      notifySessionTarget: {} as NonNullable<ProcessSession["notifySessionTarget"]>,
      exitWakeAfterYield: true as const,
      processActivity: {
        deadlineAtMs: Date.now() + 60_000,
        resultSettled: false,
        lastOutputAtMs: Date.now(),
      },
    });
    const onYield = vi.fn();
    const tool = createYieldToolForTurn({
      requesterSessionKey: child.childSessionKey,
      requesterTurnRunId: child.runId,
      onYield,
    });
    const acknowledgment = "Which branch?";
    await expectYield(
      tool,
      {
        status: "yielded",
        note: expect.stringContaining(
          scenario.accepted
            ? "Your requester gets the acknowledgment as your question"
            : "Your requester did not get the acknowledgment",
        ),
      },
      { waitFor: "message", acknowledgment },
    );
    expect(onYield.mock.calls[0]?.at(-1)).toMatchObject({ execWakeArmed: true });
    const run = getSubagentRunByRunId(child.runId);
    expect(run?.requesterSettleWake?.pauseNotice).toEqual(
      scenario.accepted ? { acknowledgment } : undefined,
    );
    expect(run?.waitForMessage).toBeUndefined();
  });

  it("preserves a runtime completion claim with an owned background exec", async () => {
    const sessionKey = "agent:main:subagent:watcher";
    backgroundProcess(sessionKey);
    const onYield = vi.fn();
    const tool = watcherTool({
      sessionKey,
      runId: "run-requester",
      claimYieldCompletion: () => true,
      onYield,
    });

    await expectYield(tool, "yielded");
    expect(onYield).toHaveBeenCalledOnce();
    expect(onYield).toHaveBeenCalledWith("Turn yielded.", undefined, undefined);
  });

  it("checks background exec after an awaited runtime completion claim", async () => {
    const sessionKey = "agent:main:subagent:watcher";
    await seedNativeChild({
      runId: "run-watcher",
      childSessionKey: sessionKey,
    });
    const onYield = vi.fn();
    const tool = watcherTool({
      sessionKey,
      claimYieldCompletion: async () => {
        await Promise.resolve();
        backgroundProcess(sessionKey);
        return false;
      },
      onYield,
    });

    await expectYield(tool, {
      status: "error",
      error: expect.stringContaining("Use process to poll and collect"),
    });
    expect(onYield).not.toHaveBeenCalled();
  });

  it.each([
    { policy: { profile: "coding" as const }, runtime: undefined, allowed: true },
    { policy: { profile: "coding" as const }, runtime: ["read", "sessions_spawn"], allowed: false },
  ])(
    "preserves child yield authorization under $policy / $runtime",
    async ({ policy, runtime, allowed }) => {
      const { config, storePath } = sessionConfig();
      const inheritedToolAllowlistRef: string[] = [];
      const parent = createTestOpenClawTools({
        config: { ...config, tools: policy },
        sessionKey: CRON_RUN_KEY,
        inheritedToolAllowlistRef,
        runtimeToolAllowlist: runtime,
        inheritRuntimeToolAllowlist: true,
      });
      expect(parent.some((tool) => tool.name === "sessions_yield")).toBe(allowed);
      expect(inheritedToolAllowlistRef.includes("sessions_yield")).toBe(allowed);
      const childSessionKey = "agent:main:subagent:policy-child";
      await replaceSessionEntry(
        { agentId: "main", sessionKey: childSessionKey, storePath },
        {
          sessionId: "policy-child",
          updatedAt: 1000,
          spawnedBy: CRON_RUN_KEY,
          spawnDepth: 1,
          inheritedToolPolicyVersion: 1,
          inheritedToolAllow: inheritedToolAllowlistRef,
        },
      );
      const child = createTestOpenClawTools({
        config: { ...config, tools: { profile: "coding" } },
        sessionKey: childSessionKey,
      });
      expect(child.some((tool) => tool.name === "sessions_yield")).toBe(allowed);
    },
  );

  it("resumes a later turn truthfully after an earlier turn spawned and yielded", async () => {
    const requesterSessionKey = "agent:main:dashboard:coordination";
    const storePath = resolvePhysicalSessionStorePath({
      sessionKey: requesterSessionKey,
      agentId: "main",
    });
    const turn2Entry = {
      sessionId: "requester-session",
      lifecycleRevision: "requester-revision",
      lifecycleRunId: "run-turn-2",
      updatedAt: 4_000,
      startedAt: 4_000,
    };
    const child = await seedRequiredChild(requesterSessionKey, {
      requesterStorePath: storePath,
      completionRequesterSessionId: turn2Entry.sessionId,
      completionRequesterLifecycleRevision: turn2Entry.lifecycleRevision,
      childSessionKey: "agent:main:dashboard:work",
      label: "Work session",
      requesterTurnRunId: "run-turn-1",
      execution: { status: "running", startedAt: 2_000 },
    });
    const turn1Yield = vi.fn();
    const turn1 = createYieldToolForTurn({
      requesterSessionKey,
      requesterTurnRunId: "run-turn-1",
      onYield: turn1Yield,
    });
    await expectYield(turn1, "yielded");
    expect(turn1Yield).toHaveBeenCalledOnce();
    expect(
      await settleRequesterAfterSessionSpawns({
        requesterSessionKey,
        requesterAgentId: "main",
        requesterTurnRunId: "run-turn-1",
        requesterYielded: true,
        acceptedSessionSpawns: [
          {
            runId: child.runId,
            childSessionKey: child.childSessionKey,
            expectsCompletionMessage: true,
          },
        ],
      }),
    ).toBe(true);
    const settled = getSubagentRunByRunId(child.runId);
    expect(settled?.requesterTurnRunId).toBeUndefined();
    expect(settled?.requesterSettleWake).toMatchObject({ requesterYieldBatch: true });

    const turn2Yield = vi.fn();
    const turn2 = createYieldToolForTurn({
      requesterSessionKey,
      requesterTurnRunId: "run-turn-2",
      onYield: turn2Yield,
    });
    for (const waitFor of [undefined, "message"] as const) {
      const result = await turn2.execute("yield-turn-2", { waitFor });
      expect(result.details).toMatchObject({
        status: "already_pending",
        message: expect.stringContaining("(wake registered)"),
        pendingChildren: [
          {
            runId: child.runId,
            childSessionKey: "agent:main:dashboard:work",
            state: "running",
            wakeArmed: true,
          },
        ],
      });
    }
    expect(turn2Yield).not.toHaveBeenCalled();
    expect(getSubagentRunByRunId(child.runId)).toEqual(settled);

    const acknowledgment =
      "The existing task is still running. I will report back when it finishes.";
    const waiting = await turn2.execute("yield-waiting-reply", { acknowledgment });
    expect(waiting.details).toMatchObject({ status: "yielded", acknowledgment });
    expect(turn2Yield).toHaveBeenCalledExactlyOnceWith("Turn yielded.", acknowledgment, undefined);
    expect(getSubagentRunByRunId(child.runId)).toEqual(settled);
    const projectWaitAfterEnd = (yielded: boolean) =>
      readLiveSessionSubagentYieldWait({
        sessionKey: requesterSessionKey,
        agentId: "main",
        storePath,
        entry: {
          ...turn2Entry,
          ...derivePersistedSessionLifecyclePatch({
            entry: turn2Entry,
            currentLifecycleGeneration: "current",
            event: {
              runId: turn2Entry.lifecycleRunId,
              ts: 5_000,
              data: {
                phase: "end",
                stopReason: "end_turn",
                ...(yielded ? { yielded: true, livenessState: "paused" } : {}),
              },
            },
          }),
        },
      });
    expect(projectWaitAfterEnd(false)).toBeUndefined();
    expect(projectWaitAfterEnd(true)).toBe("children");
    turn2Yield.mockClear();

    assert(settled?.requesterSettleWake);
    await mutateSubagentRuns([child.runId], (rows) => {
      const current = rows.get(child.runId);
      assert(current?.requesterSettleWake);
      const terminal: SubagentRunRecord = {
        ...current,
        execution: { status: "terminal", startedAt: 2_000, endedAt: 3_000 },
      };
      return { value: undefined, postimages: new Map([[child.runId, terminal]]) };
    });
    const wakeIdentity = {
      requesterSessionKey,
      requesterAgentId: "main",
      batchRunIds: [child.runId],
      rearmGeneration: settled.requesterSettleWake.rearmGeneration,
    };
    const currentWakeRunId = buildRequesterSettleWakeIdentity(wakeIdentity).runId;
    const beforeContinuation = structuredClone(getSubagentRunByRunId(child.runId));
    const continuation = createYieldToolForTurn({
      requesterSessionKey,
      requesterTurnRunId: currentWakeRunId,
      onYield: turn2Yield,
    });
    await expectYield(continuation, "nothing_pending");
    const wrongGeneration = createYieldToolForTurn({
      requesterSessionKey,
      requesterTurnRunId: buildRequesterSettleWakeIdentity({
        ...wakeIdentity,
        rearmGeneration: (wakeIdentity.rearmGeneration ?? 0) + 1,
      }).runId,
    });
    await expectYield(wrongGeneration, {
      status: "already_pending",
      pendingChildren: [{ runId: child.runId }],
    });
    await seedRequiredChild(requesterSessionKey, {
      runId: "unrelated-child",
      childSessionKey: "agent:main:subagent:unrelated",
      requesterTurnRunId: "another-turn",
    });
    await expectYield(continuation, {
      status: "already_pending",
      pendingChildren: [{ runId: "unrelated-child" }],
    });
    expect(turn2Yield).not.toHaveBeenCalled();
    expect(getSubagentRunByRunId(child.runId)).toEqual(beforeContinuation);
  });

  it.each(["registry", "native", "participant"] as const)(
    "bounds earlier-turn children for %s",
    async (source) => {
      const native = source === "native";
      const requesterSessionKey = "agent:main:main";
      await seedRequiredChild(requesterSessionKey, { requesterTurnRunId: undefined });
      const nativeChild = {
        runId: "codex-thread:native-child",
        childSessionKey: "codex-thread:native-child",
        state: "running" as const,
        wakeArmed: false,
      };
      const onYield = vi.fn();
      const tool = createYieldToolForTurn({
        requesterSessionKey,
        requesterTurnRunId: "run-turn-2",
        ...(source === "participant"
          ? {
              ...prepareParticipationTestRun({
                kind: "send" as const,
                profileId: "invited",
                sessionKey: requesterSessionKey,
              }),
            }
          : {}),
        ...(native ? { claimYieldCompletion: () => ({ pendingChildren: [nativeChild] }) } : {}),
        onYield,
      });
      const result = (await tool.execute("yield-turn-2", {})).details;
      expect(result).toMatchObject(
        source === "participant"
          ? { status: "nothing_pending" }
          : {
              status: "already_pending",
              message: expect.stringContaining(
                `already spawned ${native ? "2 child sessions" : "1 child session"}`,
              ),
              pendingChildren: [
                ...(native ? [nativeChild] : []),
                { runId: "run-child", state: "running", ...(!native ? { wakeArmed: false } : {}) },
              ],
            },
      );
      expect(onYield).not.toHaveBeenCalled();
    },
  );

  it("does not persist or yield after a runtime claim failure", async () => {
    await seedRequiredChild("agent:main:main");
    const before = structuredClone(getSubagentRunByRunId("run-child"));
    const onYield = vi.fn();
    const tool = createYieldToolForTurn({
      requesterSessionKey: "agent:main:main",
      requesterTurnRunId: "run-requester",
      claimYieldCompletion: () => {
        throw new Error("runtime claim failed");
      },
      onYield,
    });
    await expect(tool.execute("yield-call", {})).rejects.toThrow("runtime claim failed");
    expect(onYield).not.toHaveBeenCalled();
    expect(getSubagentRunByRunId("run-child")).toEqual(before);
  });
});
