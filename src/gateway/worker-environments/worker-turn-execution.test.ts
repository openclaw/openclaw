import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  WORKER_LAUNCH_V2_PROTOCOL_FEATURE,
  WORKER_LOCAL_MCP_PROTOCOL_FEATURE,
  WORKER_EXECUTION_CONTEXT_PROTOCOL_FEATURE,
} from "../../../packages/gateway-protocol/src/schema/worker-admission.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { resolveAgentDir } from "../../agents/agent-scope.js";
import {
  gateAgentToolExecution,
  markAgentToolExecutionUnavailable,
} from "../../agents/agent-tool-availability.js";
import { copyAgentToolMetadata } from "../../agents/agent-tool-metadata.js";
import * as agentTools from "../../agents/agent-tools.async.js";
import { buildRuntimeContextCustomMessage } from "../../agents/embedded-agent-runner/run/runtime-context-prompt.js";
import { projectRuntimeContextFragments } from "../../agents/internal-runtime-context.js";
import { isRecordedModelFallbackStop } from "../../agents/model-fallback-stop.js";
import { prepareCandidateModelProfile } from "../../agents/model-profile-selection.js";
import { acquireAgentRunPreparedModelRuntime } from "../../agents/prepared-model-runtime.js";
import { SessionTranscriptMessageCommittedError } from "../../agents/sessions/session-manager-message-error.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import {
  makeAgentAssistantMessage,
  makeAgentUserMessage,
} from "../../agents/test-helpers/agent-message-fixtures.js";
import { createStubTool } from "../../agents/test-helpers/agent-tool-stubs.js";
import {
  CORE_WORKER_LAUNCH_TOOL_NAMES,
  resolveCoreToolExecutionLocation,
} from "../../agents/tool-catalog.js";
import { RUN_GRANTED_TOOLS_HEADING } from "../../agents/tool-search-directory.js";
import {
  patchSessionEntryCore,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { setActiveNodeContexts } from "../../infra/active-node-context.js";
import { resolveNodeWorkerLaunchToolNames } from "../../infra/node-runner-inventory.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { withScheduledNoticePrompt } from "../../infra/scheduled-notice.js";
import * as workerAdmission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { bindGatewayContextResolver } from "../../plugins/runtime/gateway-context-binding.js";
import { waitForSessionRunEnd } from "../../sessions/session-controller.native-runtime.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { observeMainThreadSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import { createNodeSession } from "../node-invoke-plugin-policy.test-helpers.js";
import { NodeRegistry } from "../node-registry.js";
import { createGatewayRequestContext } from "../server-request-context.js";
import { makeContextParams } from "../server-request-context.test-support.js";
import { projectWorkerSessionTurnClaim } from "./placement-record.js";
import { getWorkerTurnToolSurface } from "./placement-turn-claim-events.js";
import { WorkerRunnerCapacityError, type WorkerTunnelHandle } from "./tunnel-contract.js";
import { registerWorkerTurnInferenceTests } from "./worker-turn-execution.inference.suite.js";
import {
  acknowledgeCompletedWorkerTurn,
  createWorkerTurnTunnel,
  readLaunchCapabilities,
  reconcileUnchangedLocalWorkspace,
  credential,
  SESSION_ID,
  attachedEnvironment,
  cleanupWorkerTurnLauncherTest,
  createWorkerSessionTurnPlacementProvider,
  placements,
  mockWorkerMcpQuestionAnswer,
  registerWorkerMcpTestTools,
  openSessionManager,
  readWorkerTurnTranscriptStorageRows,
  root,
  seedActivePlacement,
  sessionTarget,
  setupWorkerTurnLauncherTest,
  turn,
  unusedEnvironments,
  type WorkerTurnEnvironmentService,
} from "./worker-turn-launcher.test-support.js";
import * as workerPrompt from "./worker-turn-prompt.js";
import { settledTurn } from "./worker-turn-settled.test-support.js";

afterAll(closeStateDatabaseForTest);

function installWorkerMcpTestPolicy(allowSearch = true) {
  const registry = createEmptyPluginRegistry();
  registry.nodeInvokePolicies.push({
    pluginId: "managed-mcp",
    source: "test",
    pluginConfig: { allowSearch },
    policy: {
      commands: ["mcp.tools.call.v1"],
      allowLocalMcpTool: ({ server, tool, pluginConfig }) => {
        if (pluginConfig?.allowSearch && server === "workspace" && tool === "local_search") {
          return true;
        }
        throw new Error("tool needs Gateway admission");
      },
      handle: (ctx) => ctx.invokeNode(),
    },
  });
  setActivePluginRegistry(registry);
}

function unusedTunnel<T extends Partial<WorkerTunnelHandle>>(overrides: T) {
  return createWorkerTurnTunnel({
    runWorkspaceCommand: vi.fn(),
    syncWorkspace: vi.fn(),
    reconcileWorkspace: vi.fn(reconcileUnchangedLocalWorkspace),
    stop: vi.fn(),
    launchTurn: vi.fn(),
    ...overrides,
  });
}

function turnProvider(
  environments: Partial<WorkerTurnEnvironmentService>,
  options: Omit<
    Parameters<typeof createWorkerSessionTurnPlacementProvider>[0],
    "placements" | "environments"
  > = {},
) {
  return createWorkerSessionTurnPlacementProvider({
    placements,
    environments: { ...unusedEnvironments(), get: attachedEnvironment, ...environments },
    ...options,
  });
}

function credentialedProvider(
  tunnel: WorkerTunnelHandle,
  options: Parameters<typeof turnProvider>[1] = {},
) {
  return turnProvider(
    {
      acquireTurnCredential: async () => credential(),
      startTunnel: async () => tunnel,
    },
    options,
  );
}

function preparePolicyRuntime(input: ReturnType<typeof turn>) {
  return acquireAgentRunPreparedModelRuntime({
    config: input.config,
    agentId: input.agentId,
    agentDir: resolveAgentDir(input.config, input.agentId),
    workspaceDir: input.workspaceDir,
    runtimePluginSelections: [{ provider: input.provider, modelId: input.model }],
  });
}

type TurnProvider = ReturnType<typeof turnProvider>;
type ExecuteArgs = Parameters<TurnProvider["executeTurn"]>;
function execute(
  provider: TurnProvider,
  input: ExecuteArgs[1],
  runLocal: ExecuteArgs[2] = vi.fn(),
  assertCurrent?: ExecuteArgs[4],
) {
  return provider.executeTurn(
    { ...sessionTarget, runId: input.runId },
    input,
    runLocal,
    undefined,
    assertCurrent,
  );
}

function expectNoCalls(...mocks: unknown[]) {
  for (const mock of mocks) {
    expect(mock).not.toHaveBeenCalled();
  }
}

function pausedTurn(runId: string) {
  const input = turn(runId);
  const abort = new AbortController();
  const entered = createDeferred();
  const release = createDeferred();
  return { input, abort, entered, release };
}

async function invalidateTurn(change: string, abort: AbortController) {
  const placement = placements.get(SESSION_ID);
  const claim = placement && projectWorkerSessionTurnClaim(placement);
  assert(claim, "expected admitted worker claim");
  if (change === "cancel") {
    abort.abort(new Error("fixture cancelled"));
  } else if (change === "claim") {
    await placements.releaseTurn(claim);
  } else if (change === "session") {
    await patchSessionEntryCore(sessionTarget, () => ({ sessionId: "replacement-session" }));
  }
}

function expectStopped(outcome: unknown, stop: Error, change: string, ...mocks: unknown[]) {
  if (change === "current") {
    expect(outcome).toBe(stop);
    for (const mock of mocks) {
      expect(mock).toHaveBeenCalledOnce();
    }
  } else {
    expect(outcome).toBeInstanceOf(Error);
    expectNoCalls(...mocks);
  }
}

const captureFailure = (error: unknown) => error;

describe("worker turn execution", () => {
  beforeEach(setupWorkerTurnLauncherTest);
  afterEach(() => cleanupWorkerTurnLauncherTest({ reuseReadWorkers: true }));
  afterEach(resetGlobalHookRunner);

  it("omits runtime context from the launch plan for a raw model turn", async () => {
    await seedActivePlacement();
    const input = turn("worker-raw-model");
    onTestFinished(() => input.preparedRunAdmission.close());
    const launchTurn = vi.fn<NonNullable<WorkerTunnelHandle["launchTurn"]>>(async () => {
      throw new WorkerRunnerCapacityError();
    });
    const provider = credentialedProvider(unusedTunnel({ launchTurn }));
    await expect(
      execute(provider, { ...input, modelRun: true, disableTools: true }),
    ).rejects.toBeInstanceOf(WorkerRunnerCapacityError);
    expect(launchTurn).toHaveBeenCalledOnce();
    expect(launchTurn.mock.calls[0]![0].plan.assignment).not.toHaveProperty("runtimeContext");
  });

  it.each([
    { modelProfile: "openclaw/small", bootstrapMaxChars: undefined, bounded: true },
    { modelProfile: "openclaw/small", bootstrapMaxChars: 6_000, bounded: false },
    { modelProfile: "openclaw/base", bootstrapMaxChars: undefined, bounded: false },
  ])(
    "applies the selected workspace budget before worker launch ($modelProfile, ceiling=$bootstrapMaxChars)",
    async ({ modelProfile, bootstrapMaxChars, bounded }) => {
      await seedActivePlacement();
      const soul = "Worker identity.\n" + "x".repeat(5_000);
      await writeFile(path.join(root, "SOUL.md"), soul);
      const preparePrompt = vi.spyOn(workerPrompt, "prepareWorkerTurnPrompt");
      const launchTurn = vi.fn<NonNullable<WorkerTunnelHandle["launchTurn"]>>(async () => {
        throw new WorkerRunnerCapacityError();
      });
      const input = turn("worker-profile-budget");
      try {
        const config = {
          ...input.config,
          agents: {
            defaults: {
              ...input.config.agents.defaults,
              workspace: root,
              modelProfile,
              bootstrapMaxChars,
            },
          },
        };
        await expect(
          execute(credentialedProvider(unusedTunnel({ launchTurn })), { ...input, config }),
        ).rejects.toBeInstanceOf(WorkerRunnerCapacityError);
        const { assignment } = launchTurn.mock.calls[0]![0].plan;
        const preparation = preparePrompt.mock.results.at(-1);
        assert(preparation?.type === "return");
        const prepared = await preparation.value;
        const file = prepared.systemPromptReport?.injectedWorkspaceFiles?.find(
          (entry) => entry.name === "SOUL.md",
        );
        expect(assignment.systemPrompt).toContain("Worker identity.");
        expect(assignment).not.toHaveProperty("preparedModelProfile");
        expect(file).toMatchObject({ rawChars: soul.length, truncated: bounded });
        if (bounded) {
          expect(file?.injectedChars).toBeLessThanOrEqual(2_000);
          expect(assignment.systemPrompt).not.toContain(soul);
        } else {
          expect(assignment.systemPrompt).toContain(soul);
        }
      } finally {
        preparePrompt.mockRestore();
        input.preparedRunAdmission.close();
      }
    },
  );

  it("reports published worker guidance without offering sessions_yield", async () => {
    await seedActivePlacement();
    const authorize = vi.spyOn(placements, "authorizeWorkerTurnTools");
    const preparePrompt = vi.spyOn(workerPrompt, "prepareWorkerTurnPrompt");
    const launchTurn = vi.fn<NonNullable<WorkerTunnelHandle["launchTurn"]>>(async () => {
      throw new WorkerRunnerCapacityError();
    });
    const provider = credentialedProvider(unusedTunnel({ launchTurn }));
    const input = turn("worker-yield-withheld");
    try {
      await expect(execute(provider, input)).rejects.toBeInstanceOf(WorkerRunnerCapacityError);
      const authorized = authorize.mock.calls[0]?.[1];
      expect(authorized).toContain("sessions_spawn");
      expect(authorized).not.toContain("sessions_yield");
      const launch = launchTurn.mock.calls[0]?.[0];
      assert(launch);
      const publishedPrompt = launch.plan.assignment.systemPrompt;
      assert(typeof publishedPrompt === "string");
      expect(publishedPrompt).not.toContain("sessions_yield");
      expect(publishedPrompt).toContain(
        `permission mode is ${input.permissionMode ?? "configured defaults"}`,
      );
      const prepared = await preparePrompt.mock.results.at(-1)?.value;
      expect(prepared?.systemPromptReport?.systemPrompt).toMatchObject({
        chars: publishedPrompt.trim().length,
        hash: createHash("sha256").update(publishedPrompt.trim()).digest("hex"),
      });
    } finally {
      preparePrompt.mockRestore();
      authorize.mockRestore();
      input.preparedRunAdmission.close();
    }
  });

  it.each([true, false])(
    "keeps worker Code Mode guidance aligned with callable tools (%s)",
    async (enabled) => {
      await seedActivePlacement();
      const input = turn("worker-code-mode-shell");
      onTestFinished(() => input.preparedRunAdmission.close());
      const launchTurn = vi.fn<NonNullable<WorkerTunnelHandle["launchTurn"]>>(async () => {
        throw new WorkerRunnerCapacityError();
      });
      const handles = [
        "exec",
        "edit",
        "apply_patch",
        "ask_user",
        "skills_read",
        "skills_search",
        "nodes",
      ].map((name) => {
        const tool = createStubTool(name);
        return enabled ? tool : markAgentToolExecutionUnavailable(tool);
      });
      const provider = turnProvider({
        acquireTurnCredential: async () => credential(),
        startTunnel: async () => unusedTunnel({ launchTurn }),
        createGatewayTools: async () => [createStubTool("read"), ...handles],
      });
      await expect(
        execute(provider, {
          ...input,
          config: { ...input.config, tools: { codeMode: true } },
        }),
      ).rejects.toBeInstanceOf(WorkerRunnerCapacityError);
      const system = launchTurn.mock.calls[0]?.[0].plan.assignment.systemPrompt;
      assert(typeof system === "string");
      expect(system).toContain("Run JavaScript Code Mode");
      expect(system.includes("Use the shell tool")).toBe(enabled);
      expect(system.includes("## Exec Approvals")).toBe(enabled);
      expect(system.includes("Use exec or SSH")).toBe(enabled);
      for (const guidance of [
        "for file changes instead of shell/Python",
        "Use ask_user with `requiredAction`",
        "await skills.search(",
        "await skills.read(",
        "nodes: paired Gateway nodes",
      ]) {
        expect(system.includes(guidance), guidance).toBe(enabled);
      }
    },
  );

  it("measures and sends unchanged snapshots when launch fitting drops their only carrier", async () => {
    await seedActivePlacement();
    const input = turn("worker-snapshots");
    onTestFinished(() => input.preparedRunAdmission.close());
    const snapshots = [
      {
        kind: "runtime-instruction" as const,
        text: `${RUN_GRANTED_TOOLS_HEADING}\n- skill_library (core): Manage skills`,
      },
      { kind: "conversation-data" as const, text: "## Active Subagents\nnone" },
    ];
    const manager = await openSessionManager();
    await manager.appendMessageAsync(makeAgentUserMessage({ content: "Earlier request" }));
    await manager.appendMessageAsync(
      buildRuntimeContextCustomMessage(projectRuntimeContextFragments(snapshots), snapshots)!,
    );
    await manager.appendMessageAsync(
      makeAgentAssistantMessage({ content: [{ type: "text", text: "Done" }] }),
    );
    await manager.appendMessageAsync(makeAgentUserMessage({ content: "Recent request" }));
    const measureLaunchTurn = vi.fn<NonNullable<WorkerTunnelHandle["measureLaunchTurn"]>>(
      ({ assignment }) =>
        assignment.initialMessages.some((message) => message.role === "custom") ? Infinity : 1,
    );
    const launchTurn = vi.fn<NonNullable<WorkerTunnelHandle["launchTurn"]>>(async () => {
      throw new WorkerRunnerCapacityError();
    });
    const provider = turnProvider({
      acquireTurnCredential: async () => credential(),
      startTunnel: async () => unusedTunnel({ measureLaunchTurn, launchTurn }),
      createGatewayTools: async () => [
        createStubTool("sessions_spawn"),
        { ...createStubTool("skill_library"), description: "Manage skills" },
      ],
    });
    await expect(
      execute(provider, {
        ...input,
        config: {
          ...input.config,
          tools: { codeMode: false, toolSearch: { enabled: true, mode: "tools" } },
        },
      }),
    ).rejects.toBeInstanceOf(WorkerRunnerCapacityError);
    const first = measureLaunchTurn.mock.calls[0]![0].assignment;
    expect(first.initialMessages.some((message) => message.role === "custom")).toBe(true);
    expect(first.runtimeContext).not.toContainEqual(snapshots[0]);
    expect(first.runtimeContext).not.toContainEqual(snapshots[1]);
    const { assignment } = launchTurn.mock.calls[0]![0].plan;
    expect(assignment.initialMessages).toHaveLength(1);
    expect(assignment.runtimeContext).toEqual(expect.arrayContaining(snapshots));
    expect(measureLaunchTurn.mock.calls.at(-1)![0].assignment.runtimeContext).toEqual(
      assignment.runtimeContext,
    );
  });

  it("withholds the worker prompt when the scheduled notice handoff fails", async () => {
    await seedActivePlacement();
    const input = turn("notice-handoff");
    const launchTurn = vi.fn();
    const provider = credentialedProvider(unusedTunnel({ launchTurn }));
    const refused = new Error("Notice inbox is busy");
    const beforePrompt = vi.fn<() => Promise<void>>().mockRejectedValue(refused);
    try {
      await expect(
        withScheduledNoticePrompt(input.runId, beforePrompt, () => execute(provider, input)),
      ).rejects.toBe(refused);
      expect(launchTurn).not.toHaveBeenCalled();
    } finally {
      input.preparedRunAdmission.close();
    }
  });

  it.each([
    { throws: false, revokeAtCommit: false },
    { throws: true, revokeAtCommit: false },
    { throws: false, revokeAtCommit: true },
  ])("redacts blocked input before launch (%j)", async ({ throws, revokeAtCommit }) => {
    await seedActivePlacement();
    const input = turn("blocked-input");
    const recorder =
      throws || revokeAtCommit
        ? createUserTurnTranscriptRecorder({
            target: () => ({ ...sessionTarget, sessionEntry: undefined }),
            input: { text: input.prompt },
          })
        : undefined;
    let sql: ReturnType<typeof observeHostDataSql> | undefined;
    const handler = async () => {
      expect((await openSessionManager()).getEntries()).toEqual([]);
      sql = observeHostDataSql();
      if (throws) {
        throw new Error("synthetic policy failure");
      }
      return {
        outcome: "block" as const,
        reason: "synthetic policy",
        message: "Request blocked.",
      };
    };
    await using runtime = await preparePolicyRuntime(input);
    const registry = runtime.snapshot.pluginRegistry;
    assert(registry);
    const registration = {
      pluginId: "policy",
      hookName: "before_agent_run" as const,
      handler,
      source: "test",
    };
    registry.typedHooks.push(registration);
    initializeGlobalHookRunner(registry);
    const tunnel = unusedTunnel({});
    const environments = {
      ...unusedEnvironments(),
      get: attachedEnvironment,
      acquireTurnCredential: vi.fn(async () => credential()),
      startTunnel: vi.fn(async () => tunnel),
    };
    const provider = turnProvider(environments);
    const runLocal = vi.fn();
    const onUserMessagePersisted = vi.fn();
    let current = true;
    let reachedCommit = false;
    const revoked = new Error("synthetic authority closed");
    const admission = probe.admission(workerAdmission, (request, grant, admit) => {
      if (
        request.stage === "commit" &&
        isRecord(request.facts) &&
        isRecord(request.facts.publication) &&
        request.facts.publication.kind === "session-entry-patch-committed"
      ) {
        reachedCommit = true;
        current = !revokeAtCommit;
      }
      admit(request, grant);
    });
    try {
      const execution = execute(
        provider,
        {
          ...input,
          pluginGeneration: runtime.pluginGeneration,
          userTurnTranscriptRecorder: recorder,
          onUserMessagePersisted,
        },
        runLocal,
        () => {
          if (!current) {
            throw revoked;
          }
        },
      );
      if (revokeAtCommit) {
        await expect(execution).rejects.toThrow(revoked);
        expect(reachedCommit).toBe(true);
        expect(sql?.queries).toEqual([]);
        sql?.restore();
        expect((await openSessionManager()).getEntries()).toEqual([]);
        expectNoCalls(onUserMessagePersisted, tunnel.launchTurn, runLocal);
        return;
      }
      const result = await execution;
      expect(sql?.queries).toEqual([]);
      sql?.restore();
      expect(result.meta).toMatchObject({
        error: { kind: "hook_block" },
        livenessState: "blocked",
      });
      expectNoCalls(tunnel.launchTurn, runLocal);
      const messages = (await openSessionManager()).buildSessionContext().messages;
      expect(messages).toEqual([
        expect.objectContaining({
          role: "user",
          content: [{ type: "text", text: result.payloads?.[0]?.text }],
          idempotencyKey: `hook-block:before_agent_run:user:${input.runId}`,
          __openclaw: {
            beforeAgentRunBlocked: {
              blockedBy: throws ? "before_agent_run" : "policy",
              blockedAt: expect.any(Number),
            },
          },
        }),
      ]);
      expect(JSON.stringify(readWorkerTurnTranscriptStorageRows())).not.toContain(input.prompt);
      expect(onUserMessagePersisted).toHaveBeenCalledExactlyOnceWith(messages[0]);
      expect(placements.get(SESSION_ID)?.turnClaim).toBeNull();
    } finally {
      sql?.restore();
      admission.mockRestore();
      registry.typedHooks.splice(registry.typedHooks.indexOf(registration), 1);
      input.preparedRunAdmission.close();
    }
  });

  it("fences a passing gate when run authority closes during its await", async () => {
    await seedActivePlacement();
    const entered = createDeferred();
    const release = createDeferred();
    const input = turn("revoked-gate");
    await using runtime = await preparePolicyRuntime(input);
    const registry = runtime.snapshot.pluginRegistry;
    assert(registry);
    const registration = {
      pluginId: "policy",
      hookName: "before_agent_run" as const,
      source: "test",
      handler: async () => {
        entered.resolve();
        await release.promise;
        return { outcome: "pass" as const };
      },
    };
    registry.typedHooks.push(registration);
    initializeGlobalHookRunner(registry);
    const tunnel = unusedTunnel({});
    const environments = {
      ...unusedEnvironments(),
      get: attachedEnvironment,
      acquireTurnCredential: vi.fn(async () => credential()),
      startTunnel: vi.fn(async () => tunnel),
    };
    const provider = turnProvider(environments);
    let current = true;
    const execution = execute(
      provider,
      { ...input, pluginGeneration: runtime.pluginGeneration },
      vi.fn(),
      () => {
        if (!current) {
          throw new Error("synthetic authority closed");
        }
      },
    );
    const outcome = execution.catch((error: unknown) => error);
    try {
      await awaitGateBeforeSettlement(entered.promise, execution, "turn skipped its input gate");
      current = false;
      release.resolve();
      expect(await outcome).toMatchObject({ message: "synthetic authority closed" });
      expect((await openSessionManager()).getEntries()).toEqual([]);
      expect(tunnel.launchTurn).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await outcome;
      registry.typedHooks.splice(registry.typedHooks.indexOf(registration), 1);
      input.preparedRunAdmission.close();
    }
  });

  it.each(["authority", "acknowledgement"] as const)(
    "retains the committed user receipt when %s fails before worker launch",
    async (failure) => {
      await seedActivePlacement();
      const input = turn(`user-commit-${failure}`);
      const expectedFailure = new Error(`synthetic ${failure} failure`);
      let current = true;
      let committedMessageId: string | undefined;
      const open = SessionManager.openAsync.bind(SessionManager);
      const opened = vi
        .spyOn(SessionManager, "openAsync")
        .mockImplementationOnce(async (...args) => {
          const manager = await open(...args);
          const append = manager.appendMessageAsync.bind(manager);
          vi.spyOn(manager, "appendMessageAsync").mockImplementation(async (...appendArgs) => {
            committedMessageId = await append(...appendArgs);
            if (failure === "authority") {
              current = false;
            }
            return committedMessageId;
          });
          return manager;
        });
      const launchTurn = vi.fn<NonNullable<WorkerTunnelHandle["launchTurn"]>>();
      const onUserMessagePersisted = vi.fn(() => {
        if (failure === "acknowledgement") {
          throw expectedFailure;
        }
      });
      const runLocal = vi.fn();
      const tunnel = unusedTunnel({ launchTurn });
      const provider = credentialedProvider(tunnel);
      try {
        const outcome = await execute(
          provider,
          { ...input, onUserMessagePersisted },
          runLocal,
          () => {
            if (!current) {
              throw expectedFailure;
            }
          },
        ).catch(captureFailure);
        expect(outcome).toBeInstanceOf(SessionTranscriptMessageCommittedError);
        expect(outcome).toMatchObject({
          committedMessageId,
          committedTarget: sessionTarget,
          cause: expectedFailure,
        });
        expect(isRecordedModelFallbackStop(outcome)).toBe(true);
        expect(committedMessageId).toBeDefined();
        const entries = (await openSessionManager()).getEntries();
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({ id: committedMessageId, message: { role: "user" } });
        expect(onUserMessagePersisted).toHaveBeenCalledTimes(failure === "authority" ? 0 : 1);
        expectNoCalls(launchTurn, runLocal);
      } finally {
        opened.mockRestore();
        input.preparedRunAdmission.close();
      }
    },
  );

  it.each([
    "local",
    "local-without-questions",
    "policy",
    "legacy",
    "v1-worker",
    "completion-handoff",
  ] as const)(
    "grants only the admitted same-node MCP tool to a capable placement (%s)",
    async (scenario) => {
      const supported = scenario !== "legacy";
      const local = ["local", "local-without-questions", "policy"].includes(scenario);
      await seedActivePlacement();
      const environment = attachedEnvironment();
      environment.nodeDeviceId = "local-node";
      environment.bootstrapReceipt!.protocolFeatures.push(
        scenario === "v1-worker" ? "worker-local-mcp-v1" : WORKER_LOCAL_MCP_PROTOCOL_FEATURE,
      );
      registerWorkerMcpTestTools({ localActionHasAction: scenario !== "policy" });
      if (scenario === "policy") {
        onTestFinished(resetPluginRuntimeStateForTest);
        installWorkerMcpTestPolicy();
      }
      const authorize = vi.spyOn(placements, "authorizeWorkerTurnTools");
      const node = createNodeSession({ nodeId: "local-node" });
      const nodeRegistry = new NodeRegistry();
      vi.spyOn(nodeRegistry, "get").mockImplementation((id) =>
        id === node.nodeId ? node : undefined,
      );
      const gateway = createGatewayRequestContext(makeContextParams({ nodeRegistry }));
      const input = turn("admit-local-mcp");
      const admitted = await input.preparedRunAdmission.admit("worker", environment.environmentId);
      bindGatewayContextResolver(admitted, () => gateway);
      const ask = (id: string) =>
        nodeRegistry.mcpElicitation.receive(
          node,
          {
            id,
            requestId: randomUUID(),
            params: { message: "Continue?", requestedSchema: { type: "object", properties: {} } },
          },
          async () => true,
        );
      const register = vi.spyOn(nodeRegistry.mcpElicitation, "register");
      const userInput = mockWorkerMcpQuestionAnswer(input);
      const launchTurn = vi.fn<NonNullable<WorkerTunnelHandle["launchTurn"]>>(
        async ({ plan, assertCurrent }) => {
          const grant = plan.assignment.toolAuthority.mcpTools?.[0];
          if (grant && scenario === "local") {
            await expect(ask(grant.id)).resolves.toEqual({ action: "accept" });
            vi.spyOn(placements, "isWorkerTurnToolAuthorized").mockReturnValueOnce(false);
            await expect(ask(grant.id)).rejects.toThrow("lost its turn authority");
          } else if (grant) {
            await expect(ask(grant.id)).rejects.toThrow("grant is unavailable");
          }
          if (scenario === "policy") {
            expect(() => assertCurrent?.()).not.toThrow();
            installWorkerMcpTestPolicy(false);
            expect(() => assertCurrent?.()).toThrow("Worker MCP policy changed");
          }
          throw new WorkerRunnerCapacityError();
        },
      );
      const provider = turnProvider({
        get: () => environment,
        acquireTurnCredential: async () => credential(),
        startTunnel: async () =>
          unusedTunnel({
            launchTurn,
            readLaunchCapabilities: async () => ({
              ...(await readLaunchCapabilities()),
              localMcp: supported,
            }),
          }),
      });
      const handoff = scenario === "completion-handoff";
      const child = { sessionKey: "agent:main:subagent:child", sessionId: "child-session" };
      if (handoff) {
        await replaceSessionEntry(
          { ...sessionTarget, sessionKey: child.sessionKey },
          {
            sessionId: child.sessionId,
            updatedAt: Date.now(),
            spawnedBy: input.sessionKey,
            spawnDepth: 1,
            subagentRole: "orchestrator",
            subagentControlScope: "children",
            inheritedToolPolicyVersion: 1,
            inheritedToolAllow: ["remote_search"],
          },
        );
      }
      try {
        await expect(
          execute(provider, {
            ...input,
            ...(handoff && {
              inputProvenance: {
                kind: "inter_session",
                sourceTool: "subagent_announce",
                sourceSessionKey: child.sessionKey,
              },
              trustedInternalHandoff: {
                kind: "subagent-completion",
                sourceSessionKey: child.sessionKey,
                sourceSessionId: child.sessionId,
                targetSessionKey: input.sessionKey,
                targetSessionId: input.sessionId,
                provider: input.provider,
                model: input.model,
              },
            }),
            toolsAllow: ["local_search", "local_action", "remote_search"],
            config: {
              ...input.config,
              mcp: { apps: { enabled: !["local-without-questions", "policy"].includes(scenario) } },
              tools: {
                profile: "full",
                gatewayPolicy: {
                  allow: ["local_search", "local_action", "remote_search"],
                  ...(scenario !== "policy" && { actions: { local_action: ["read"] } }),
                },
              },
              session: { store: sessionTarget.storePath },
            },
          }),
        ).rejects.toBeInstanceOf(WorkerRunnerCapacityError);
        const { toolAuthority } = launchTurn.mock.calls[0]![0].plan.assignment;
        expect(authorize.mock.calls[0]![1].toSorted()).toEqual(
          handoff ? ["remote_search"] : ["local_action", "local_search", "remote_search"],
        );
        expect(toolAuthority.allowedToolNames).toEqual(local ? ["local_search"] : []);
        const handle = { id: expect.any(String), server: "workspace", tool: "local_search" };
        expect(toolAuthority.mcpTools).toStrictEqual(
          local
            ? [{ ...handle, ...(scenario === "local" && { allowElicitation: true }) }]
            : undefined,
        );
        expect(register).toHaveBeenCalledTimes(scenario === "local" ? 1 : 0);
        if (toolAuthority.mcpTools?.[0]) {
          await expect(ask(toolAuthority.mcpTools[0].id)).rejects.toThrow("grant is unavailable");
        }
      } finally {
        userInput.mockRestore();
        input.preparedRunAdmission.close();
      }
    },
  );

  it.each(["refused", "prompt-hook"] as const)(
    "gives a tool outside the turn's final callable set no launch authority (%s)",
    async (scenario) => {
      await seedActivePlacement();
      const environment = attachedEnvironment();
      environment.nodeDeviceId = "local-node";
      environment.bootstrapReceipt!.protocolFeatures.push(WORKER_LOCAL_MCP_PROTOCOL_FEATURE);
      registerWorkerMcpTestTools();
      const original = agentTools.createOpenClawCodingToolsInternalAsync;
      using _ = vi
        .spyOn(agentTools, "createOpenClawCodingToolsInternalAsync")
        .mockImplementation(async (...args) =>
          (await original(...args)).map((tool) =>
            scenario === "refused" && tool.name === "local_search"
              ? markAgentToolExecutionUnavailable(
                  copyAgentToolMetadata(tool, gateAgentToolExecution(tool, "refused on this turn")),
                )
              : tool,
          ),
        );
      using authorize = vi.spyOn(placements, "authorizeWorkerTurnTools");
      const node = createNodeSession({ nodeId: "local-node" });
      const nodeRegistry = new NodeRegistry();
      vi.spyOn(nodeRegistry, "get").mockImplementation((id) =>
        id === node.nodeId ? node : undefined,
      );
      const gateway = createGatewayRequestContext(makeContextParams({ nodeRegistry }));
      const input = turn("final-callable-" + scenario);
      await using policyRuntime =
        scenario === "prompt-hook" ? await preparePolicyRuntime(input) : undefined;
      if (policyRuntime) {
        const registry = policyRuntime.snapshot.pluginRegistry;
        assert(registry);
        registry.typedHooks.push({
          pluginId: "policy",
          hookName: "before_prompt_build",
          handler: async () => ({ toolsAllow: ["local_action", "remote_search"] }),
          source: "test",
        });
        initializeGlobalHookRunner(registry);
      }
      const admitted = await input.preparedRunAdmission.admit("worker", environment.environmentId);
      bindGatewayContextResolver(admitted, () => gateway);
      const userInput = mockWorkerMcpQuestionAnswer(input);
      let refusal: unknown;
      const launchTurn = vi.fn<NonNullable<WorkerTunnelHandle["launchTurn"]>>(async (request) => {
        const runtime = getWorkerTurnToolSurface({
          sessionId: SESSION_ID,
          runId: request.plan.assignment.runId,
          environmentId: request.plan.admission.environmentId,
          ownerEpoch: request.plan.admission.ownerEpoch,
          turnClaim: request.turnClaim,
        });
        assert(runtime, "expected the worker tool surface");
        const identity = { protocolFeatures: [] } as never;
        const surface = await runtime.getSurface(identity);
        const refused = surface.tools.find((tool) => tool.definition.name === "local_search");
        assert(refused, "expected local_search to stay listed");
        expect(refused.execution).toBe("gateway");
        refusal = await runtime.invoke(
          identity,
          {
            generation: surface.generation,
            toolId: refused.id,
            toolCallId: "refused-call",
            arguments: {},
          } as never,
          { send: () => {} } as never,
        );
        throw new WorkerRunnerCapacityError();
      });
      const provider = turnProvider({
        get: () => environment,
        acquireTurnCredential: async () => credential(),
        startTunnel: async () =>
          unusedTunnel({
            launchTurn,
            readLaunchCapabilities: async () => ({
              ...(await readLaunchCapabilities()),
              localMcp: true,
            }),
          }),
      });
      try {
        await expect(
          execute(provider, {
            ...input,
            toolsAllow: ["local_search", "local_action", "remote_search"],
            config: {
              ...input.config,
              mcp: { apps: { enabled: true } },
              tools: {
                profile: "full",
                gatewayPolicy: {
                  allow: ["local_search", "local_action", "remote_search"],
                  actions: { local_action: ["read"] },
                },
              },
              session: { store: sessionTarget.storePath },
            },
          }),
        ).rejects.toBeInstanceOf(WorkerRunnerCapacityError);
        const { toolAuthority } = launchTurn.mock.calls[0]![0].plan.assignment;
        expect((toolAuthority.mcpTools ?? []).map((tool) => tool.tool)).not.toContain(
          "local_search",
        );
        expect(toolAuthority.allowedToolNames).not.toContain("local_search");
        expect(authorize.mock.calls[0]![1]).not.toContain("local_search");
        expect(authorize.mock.calls[0]![1]).toEqual(
          expect.arrayContaining(["local_action", "remote_search"]),
        );
        expect(JSON.stringify(refusal)).toContain(
          scenario === "refused" ? "refused on this turn" : "outside the tools this run allows",
        );
      } finally {
        userInput.mockRestore();
        input.preparedRunAdmission.close();
      }
    },
  );

  it.each([false, true])(
    "issues only concrete worker tool grants for an ordinary or exact read selector (exact: %s)",
    async (exact) => {
      await seedActivePlacement();
      using authorize = vi.spyOn(placements, "authorizeWorkerTurnTools");
      const launchTurn = vi.fn<NonNullable<WorkerTunnelHandle["launchTurn"]>>(async () => {
        throw new WorkerRunnerCapacityError();
      });
      const provider = credentialedProvider(
        unusedTunnel({
          launchTurn,
          readLaunchCapabilities: async () => ({
            ...(await readLaunchCapabilities()),
            toolNames: [...CORE_WORKER_LAUNCH_TOOL_NAMES],
          }),
        }),
      );
      const input = turn("literal-worker-" + exact);
      try {
        await expect(
          execute(provider, {
            ...input,
            toolsAllow: exact ? { mode: "exact", allow: ["read"] } : ["=read"],
          }),
        ).rejects.toBeInstanceOf(WorkerRunnerCapacityError);
        expect(authorize.mock.calls[0]?.[1]).toEqual(exact ? ["read"] : []);
        expect(
          launchTurn.mock.calls[0]?.[0].plan.assignment.toolAuthority.allowedToolNames,
        ).toEqual(exact ? ["read"] : []);
      } finally {
        input.preparedRunAdmission.close();
      }
    },
  );

  it.each([false, true])(
    "preserves recorded agent-workspace checkout context and limits launch authority to supervisor tools (declared: %s)",
    async (declared) => {
      await seedActivePlacement();
      const launchToolNames = resolveNodeWorkerLaunchToolNames({
        enabled: true,
        capacity: { total: 1, available: 1 },
        environmentSession: 1,
        capturedExecPolicy: true,
        promptContext: 1,
        ...(declared ? { launchToolNames: [...CORE_WORKER_LAUNCH_TOOL_NAMES] } : {}),
      });
      const authorize = vi.spyOn(placements, "authorizeWorkerTurnTools");
      const launchTurn = vi.fn<NonNullable<WorkerTunnelHandle["launchTurn"]>>(async (request) => {
        const runtime = getWorkerTurnToolSurface({
          sessionId: SESSION_ID,
          runId: request.plan.assignment.runId,
          environmentId: request.plan.admission.environmentId,
          ownerEpoch: request.plan.admission.ownerEpoch,
          turnClaim: request.turnClaim,
        });
        expect(runtime?.getInheritedToolNames(() => false)).toEqual([]);
        throw new WorkerRunnerCapacityError();
      });
      const tunnel = unusedTunnel({
        launchTurn,
        readLaunchCapabilities: async () => ({
          ...(await readLaunchCapabilities()),
          toolNames: launchToolNames,
        }),
      });
      const provider = credentialedProvider(tunnel);
      const input = turn("launch-tool-negotiation");
      const preparedModelProfile = prepareCandidateModelProfile({
        provider: input.provider,
        modelId: input.model,
        runtime: "openclaw",
        policy: { resolveModelProfileClasses: ({ classes }) => classes },
      });
      const agentWorkspace = path.join(root, "agent-bootstrap");
      const gitDir = path.join(agentWorkspace, ".git", "worktrees", "worker");
      await mkdir(gitDir, { recursive: true });
      await Promise.all([
        writeFile(path.join(gitDir, "commondir"), path.join(agentWorkspace, ".git")),
        writeFile(path.join(root, ".git"), `gitdir: ${gitDir}\n`),
        writeFile(path.join(agentWorkspace, "AGENTS.md"), "Canonical agent instructions."),
        writeFile(path.join(agentWorkspace, "SOUL.md"), "Canonical agent identity."),
        writeFile(path.join(agentWorkspace, "USER.md"), "Canonical user context."),
        writeFile(path.join(agentWorkspace, "TOOLS.md"), "Canonical tool instructions."),
        writeFile(path.join(root, "AGENTS.md"), "Selected execution project instructions."),
        writeFile(path.join(root, "SOUL.md"), "Selected session identity."),
      ]);
      try {
        await expect(
          execute(provider, {
            ...input,
            preparedModelProfile,
            toolsAllow: declared
              ? [...CORE_WORKER_LAUNCH_TOOL_NAMES, "sessions_list", "github_identity_status"]
              : undefined,
            config: {
              ...input.config,
              agents: {
                defaults: { ...input.config.agents.defaults, workspace: agentWorkspace },
              },
            },
            currentInboundContext: { text: "Current sender: fixture-sender" },
            extraSystemPrompt: "Current delivery: fixture-channel",
            extraSystemPromptTurnContext: { start: 0, text: "Current delivery: fixture-channel" },
          }),
        ).rejects.toBeInstanceOf(WorkerRunnerCapacityError);
        const request = launchTurn.mock.calls[0]![0];
        const { systemPrompt, prompt, runtimeContext } = request.plan.assignment;
        expect(request.plan.assignment).not.toHaveProperty("preparedModelProfile");
        expect(request.plan.assignment).not.toHaveProperty("policy");
        expect(systemPrompt).toContain("You are a personal assistant running inside OpenClaw.");
        expect(systemPrompt).not.toContain("Canonical agent instructions.");
        expect(systemPrompt).not.toContain("Canonical agent identity.");
        expect(systemPrompt).not.toContain("Canonical user context.");
        expect(systemPrompt).not.toContain("Canonical tool instructions.");
        expect(systemPrompt).toContain("Selected execution project instructions.");
        expect(systemPrompt).toContain("Selected session identity.");
        expect(systemPrompt).toContain("Working directory: /worker/workspace");
        expect(prompt).toMatch(
          /^\[[^\]]+\d{4}-\d{2}-\d{2} \d{2}:\d{2}[^\]]*\] Inspect this workspace$/u,
        );
        expect(runtimeContext).toContainEqual({
          kind: "conversation-data",
          text: "Current sender: fixture-sender",
        });
        expect(systemPrompt).not.toContain("Current delivery: fixture-channel");
        expect(runtimeContext).toContainEqual({
          kind: "runtime-instruction",
          text: "Current turn instructions (apply only to this turn):\n\nCurrent delivery: fixture-channel",
        });
        const allowed = request.plan.assignment.toolAuthority.allowedToolNames;
        expect(allowed.length).toBeGreaterThan(0);
        expect(allowed.filter((name) => !launchToolNames.includes(name))).toEqual([]);
        expect(
          allowed.every((name) => resolveCoreToolExecutionLocation(name) === "placement"),
        ).toBe(true);
        expect(allowed.includes("ls")).toBe(declared);
        expect(allowed).not.toContain("sessions_list");
        const authorized = authorize.mock.calls[0]?.[1];
        expect(authorized).toEqual(
          expect.arrayContaining([...allowed, "sessions_list", "github_identity_status"]),
        );
        expect(authorized?.includes("github_publish")).toBe(!declared);
      } finally {
        authorize.mockRestore();
        input.preparedRunAdmission.close();
      }
    },
  );

  it.each(["current", "cancel"] as const)(
    "waits for execution-start settlement before new-turn work (%s)",
    async (change) => {
      await seedActivePlacement();
      const { input, abort, entered, release } = pausedTurn(`execution-start-${change}`);
      const hydration = vi.spyOn(SessionManager, "openAsync");
      const deliberateStop = new WorkerRunnerCapacityError();
      const acquireTurnCredential = vi.fn(async () => {
        throw deliberateStop;
      });
      const startTunnel = vi.fn();
      const runLocal = vi.fn();
      const provider = turnProvider({ acquireTurnCredential, startTunnel });
      const operation = execute(
        provider,
        {
          ...input,
          abortSignal: abort.signal,
          onExecutionStarted: async (info) => {
            expect(info?.backend).toBe("cloud-worker");
            hydration.mockClear();
            acquireTurnCredential.mockClear();
            startTunnel.mockClear();
            entered.resolve();
            await release.promise;
          },
        },
        runLocal,
      ).catch(captureFailure);
      try {
        await awaitGateBeforeSettlement(entered.promise, operation, "execution-start skipped");
        expectNoCalls(hydration, acquireTurnCredential, startTunnel);
        if (change === "cancel") {
          abort.abort(new Error("cancel during execution-start settlement"));
        }
        release.resolve();
        const outcome = await operation;
        expectStopped(outcome, deliberateStop, change, hydration, acquireTurnCredential);
        expectNoCalls(startTunnel, runLocal);
      } finally {
        release.resolve();
        await operation;
        hydration.mockRestore();
        input.preparedRunAdmission.close();
      }
    },
  );

  it.each(["current", "cancel", "run", "phase", "claim", "session"] as const)(
    "checks %s ownership after writable transcript hydration before acquiring credentials",
    async (change) => {
      await seedActivePlacement();
      const source = await SessionManager.openAsync(sessionTarget);
      await source.appendMessageAsync(
        makeAgentUserMessage({ content: "Preserve 🦞\nexact history", timestamp: 1 }),
      );
      const before = source.getPersistedEntries();
      const beforeRows = readWorkerTurnTranscriptStorageRows();
      const { input, abort, entered, release } = pausedTurn(`hydrate-${change}`);
      const open = SessionManager.openAsync.bind(SessionManager);
      let placementSql: ReturnType<typeof observeHostDataSql> | undefined;
      const hydration = vi
        .spyOn(SessionManager, "openAsync")
        .mockImplementationOnce(async (...args) => {
          requireNodeSqlite();
          const probes = change === "current" ? observeMainThreadSql() : undefined;
          let manager: SessionManager;
          try {
            probes?.calibrate();
            manager = await open(...args);
            probes?.expectIdle();
          } finally {
            probes?.restore();
          }
          expect(manager.getPersistedEntries()).toEqual(before);
          entered.resolve();
          await release.promise;
          if (change === "current") {
            placementSql = observeHostDataSql();
          }
          return manager;
        });
      const deliberateStop = new WorkerRunnerCapacityError();
      const acquireTurnCredential = vi.fn(async () => {
        if (placementSql) {
          expect(
            placementSql.queries.filter((sql) => sql.includes("worker_session_placements")),
          ).toEqual([]);
          placementSql.restore();
          placementSql = undefined;
        }
        throw deliberateStop;
      });
      const startTunnel = vi.fn();
      const provider = turnProvider(
        { acquireTurnCredential, startTunnel },
        { reconcileActivePlacement: async () => {} },
      );
      let current = true;
      const operation = execute(
        provider,
        {
          ...input,
          abortSignal: abort.signal,
          onExecutionPhase: ({ phase }) => {
            if (change === "phase" && phase === "model_resolution") {
              current = false;
            }
          },
        },
        vi.fn(),
        () => {
          if (!current) {
            throw new Error("fixture run closed");
          }
        },
      ).catch(captureFailure);
      try {
        await awaitGateBeforeSettlement(entered.promise, operation, "hydration skipped");
        expect(acquireTurnCredential).not.toHaveBeenCalled();
        if (change === "run") {
          current = false;
        }
        await invalidateTurn(change, abort);
        release.resolve();
        const outcome = await operation;
        expectStopped(outcome, deliberateStop, change, acquireTurnCredential);
        expect(startTunnel).not.toHaveBeenCalled();
        if (change !== "session") {
          expect((await SessionManager.openAsync(sessionTarget)).getPersistedEntries()).toEqual(
            before,
          );
          expect(readWorkerTurnTranscriptStorageRows()).toEqual(beforeRows);
        }
      } finally {
        release.resolve();
        await operation;
        hydration.mockRestore();
        placementSql?.restore();
        input.preparedRunAdmission.close();
      }
    },
  );

  it("settles the committed terminal result when execution is cancelled during hydration", async () => {
    await seedActivePlacement();
    const { input, abort, entered, release } = pausedTurn("terminal-hydration");
    const open = SessionManager.openAsync.bind(SessionManager);
    let terminalAcknowledged = false;
    let terminalHydrationHeld = false;
    const hydration = vi.spyOn(SessionManager, "openAsync").mockImplementation(async (...args) => {
      const manager = await open(...args);
      if (terminalAcknowledged && !terminalHydrationHeld) {
        terminalHydrationHeld = true;
        entered.resolve();
        await release.promise;
      }
      return manager;
    });
    const launchTurn = vi.fn<NonNullable<WorkerTunnelHandle["launchTurn"]>>(async (request) => {
      request.onDispatchReady?.();
      const leafId = await (
        await openSessionManager()
      ).appendMessageAsync(
        makeAgentAssistantMessage({
          content: [{ type: "text", text: "Committed reply 🦞" }],
          timestamp: 2,
        }),
      );
      const result = await acknowledgeCompletedWorkerTurn(request.turnClaim, leafId);
      terminalAcknowledged = true;
      return result;
    });
    const tunnel = unusedTunnel({
      launchTurn,
      quiesceWorkspace: async () => ({ assertActive: async () => {}, resume: async () => {} }),
      reconcileWorkspace: reconcileUnchangedLocalWorkspace,
    });
    const provider = turnProvider({
      acquireTurnCredential: async () => credential(),
      acknowledgeCredentialDelivery: async () => true,
      startTunnel: async () => tunnel,
    });
    const runLocal = vi.fn();
    const operation = execute(provider, { ...input, abortSignal: abort.signal }, runLocal);
    const settled = operation.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    try {
      await awaitGateBeforeSettlement(entered.promise, settled, "terminal hydration skipped");
      const committed = (await openSessionManager()).getPersistedEntries();
      const committedRows = readWorkerTurnTranscriptStorageRows();
      expect(await placements.listPendingWorkspaceResultsAsync()).toHaveLength(1);
      abort.abort(new Error("cancel after terminal acknowledgement"));
      release.resolve();
      expect(await operation).toMatchObject({ payloads: [{ text: "Committed reply 🦞" }] });
      await waitForSessionRunEnd(SESSION_ID, null);
      expect(await settledTurn(committedRows.length)).toEqual([committed, committedRows]);
      expect(await placements.listPendingWorkspaceResultsAsync()).toEqual([]);
      expect(placements.get(SESSION_ID)?.turnClaim).toBeNull();
      expect(runLocal).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await settled;
      hydration.mockRestore();
      input.preparedRunAdmission.close();
    }
  });

  it.each(["current", "cancel", "claim", "session"] as const)(
    "revalidates %s authority after node context preparation before measuring a launch",
    async (change) => {
      await seedActivePlacement();
      const { input, abort, entered, release } = pausedTurn(`node-context-${change}`);
      const deliberateStop = new WorkerRunnerCapacityError();
      const measure = vi.fn(() => {
        throw deliberateStop;
      });
      const launchTurn = vi.fn();
      const runLocal = vi.fn();
      const tunnel = unusedTunnel({ launchTurn, measureLaunchTurn: measure });
      setActiveNodeContexts([
        {
          nodeId: "fixture-node",
          prepare: async () => {
            entered.resolve();
            await release.promise;
          },
        },
      ]);
      const provider = credentialedProvider(tunnel, { reconcileActivePlacement: async () => {} });
      const operation = execute(provider, { ...input, abortSignal: abort.signal }, runLocal).catch(
        captureFailure,
      );
      try {
        await awaitGateBeforeSettlement(entered.promise, operation, "node preparation skipped");
        expect(measure).not.toHaveBeenCalled();
        await invalidateTurn(change, abort);
        release.resolve();
        const outcome = await operation;
        expectStopped(outcome, deliberateStop, change, measure);
        expectNoCalls(launchTurn, runLocal);
      } finally {
        release.resolve();
        await operation;
        setActiveNodeContexts([]);
        input.preparedRunAdmission.close();
      }
    },
  );

  registerWorkerTurnInferenceTests();

  it("fences a stale worker receipt while a current receipt proceeds to execution", async () => {
    await seedActivePlacement();
    const oldEnvironment = attachedEnvironment();
    const currentReceipt = oldEnvironment.bootstrapReceipt;
    oldEnvironment.bootstrapReceipt = {
      ...currentReceipt!,
      protocolFeatures: [
        WORKER_LAUNCH_V2_PROTOCOL_FEATURE,
        WORKER_EXECUTION_CONTEXT_PROTOCOL_FEATURE,
      ],
    };
    const passedFence = new Error("current worker receipt passed the turn-execution fence");
    const environments: WorkerTurnEnvironmentService = {
      ...unusedEnvironments(),
      get: vi.fn(() => oldEnvironment),
      acquireTurnCredential: vi.fn(async () => {
        throw passedFence;
      }),
    };
    const provider = createWorkerSessionTurnPlacementProvider({ environments, placements });
    const runLocal = vi.fn(async () => ({ meta: { durationMs: 1 } }));

    await expect(execute(provider, turn("run-old-worker"), runLocal)).rejects.toThrow(
      "Active worker bundle lacks the current launch capability; reprovision the worker before launch",
    );

    expectNoCalls(runLocal, environments.acquireTurnCredential, environments.startTunnel);
    expect(placements.get(SESSION_ID)).toMatchObject({ state: "active", turnClaim: null });

    oldEnvironment.bootstrapReceipt = currentReceipt;
    await expect(execute(provider, turn("run-current-worker"), runLocal)).rejects.toBe(passedFence);

    expect(environments.acquireTurnCredential).toHaveBeenCalledOnce();
    expect(environments.startTunnel).not.toHaveBeenCalled();
    expect(placements.get(SESSION_ID)).toMatchObject({ state: "active", turnClaim: null });
  });
});
