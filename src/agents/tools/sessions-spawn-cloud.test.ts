import path from "node:path";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { Value } from "typebox/value";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { convertResponsesToolPayload } from "../../../packages/ai/src/providers/openai-responses-tools.js";
import {
  SessionsCreateParamsSchema,
  type SessionsCreateParams,
} from "../../../packages/gateway-protocol/src/schema/sessions-create.js";
import { validateToolArguments } from "../../../packages/llm-core/src/validation.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { resolveSessionCreateInitialTurn } from "../../gateway/server-methods/session-create-initial-turn.js";
import {
  resolveSessionRepositoryCreation,
  validateSessionProjectPreparation,
  validateSessionWorktreeSelection,
} from "../../gateway/server-methods/session-create-project.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import { createDispatchEnvironmentFixtures } from "../../gateway/worker-environments/placement-dispatch-test-fixtures.js";
import { createPlacementSandbox } from "../../gateway/worker-environments/placement-sandbox.js";
import { activePlacement } from "../../gateway/worker-environments/placement-suite.test-support.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { createReplyTurnParticipants } from "../../sessions/session-controller.tool-authority.js";
import {
  drainSessionStateForTest,
  useSessionStoreTempDirs,
} from "../../test-utils/session-state-cleanup.js";
import { createTestOperatorAuthority } from "../admitted-run-context.test-support.js";
import { createOpenClawCodingToolsInternal } from "../agent-tools.js";
import {
  expectRegisteredSubagentRun,
  supportedSpawnModelChoice,
  withSpawnTestModel,
} from "../subagents/spawn/subagent-spawn.test-helpers.js";
import { createOpenClawOnlyToolConstructionPlan } from "../test-helpers/tool-construction-plan.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-visible-cloud-spawn-");

const hoisted = vi.hoisted(() => ({
  spawnSubagentDirectMock: vi.fn(),
  spawnAcpDirectMock: vi.fn(),
  prepareModelChoiceMock: vi.fn<typeof supportedSpawnModelChoice>(),
  runSubagentProgressMock: vi.fn(async () => {}),
}));
vi.mock("../subagents/spawn/subagent-spawn.runtime.js", () => ({
  prepareModelChoice: hoisted.prepareModelChoiceMock,
}));
vi.mock("../subagents/spawn/subagent-spawn.js", () => ({
  SUBAGENT_SPAWN_CONTEXT_MODES: ["isolated", "fork"],
  SUBAGENT_SPAWN_MODES: ["run", "session"],
  spawnSubagentDirect: (...args: unknown[]) => hoisted.spawnSubagentDirectMock(...args),
}));
vi.mock("../subagents/spawn/acp-spawn.js", () => ({
  spawnAcpDirect: (...args: unknown[]) => hoisted.spawnAcpDirectMock(...args),
}));
vi.mock("../subagents/registry/subagent-registry.js", () => ({
  registerSubagentRun: vi.fn(),
}));
vi.mock("../../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: () => ({
    hasHooks: (name: string) => name === "subagent_progress",
    runSubagentProgress: hoisted.runSubagentProgressMock,
  }),
}));

let createSessionsSpawnTool: typeof import("./sessions-spawn-tool.js").createSessionsSpawnTool;
let createSessionsCreateTool: typeof import("./sessions-create-tool.js").createSessionsCreateTool;
let acpRuntimeRegistry: typeof import("../../acp/runtime/registry.js");
const requireRecord = createRequireRecord("record", "expected-label");

async function withCloudGateway<T>(run: () => Promise<T>, localEmbedded = false): Promise<T> {
  const context = { localEmbedded } as GatewayRequestContext;
  return await withGatewayToolCallerIdentity(
    { agentId: "main", sessionKey: "agent:main:main", gatewayContextResolver: () => context },
    run,
  );
}

describe("visible session placement and authority", () => {
  beforeAll(async () => {
    ({ createSessionsSpawnTool } = await import("./sessions-spawn-tool.js"));
    ({ createSessionsCreateTool } = await import("./sessions-create-tool.js"));
    acpRuntimeRegistry = await import("../../acp/runtime/registry.js");
  });
  beforeEach(() => {
    setRuntimeConfigSnapshot({});
    acpRuntimeRegistry.testing.resetAcpRuntimeBackendsForTests();
    hoisted.prepareModelChoiceMock.mockReset().mockImplementation(supportedSpawnModelChoice);
    hoisted.spawnSubagentDirectMock.mockReset();
    hoisted.spawnAcpDirectMock.mockReset();
    hoisted.runSubagentProgressMock.mockClear();
  });
  afterEach(async () => {
    await drainSessionStateForTest();
    clearRuntimeConfigSnapshot();
    acpRuntimeRegistry.testing.resetAcpRuntimeBackendsForTests();
  });

  it.each([
    { visible: undefined, placement: undefined },
    { visible: false, placement: { kind: "local" } },
  ])(
    "uses local execution through Responses conversion and hidden dispatch: %j",
    async ({ visible, placement }) => {
      const callGateway = vi.fn();
      const tool = createSessionsSpawnTool({
        agentSessionKey: "agent:main:dashboard:parent",
        workspaceDir: "/workspace/parent",
        callGateway,
        config: { tools: { swarm: true } },
      });
      const [wireTool] = convertResponsesToolPayload([tool], { strict: false });
      expect(wireTool?.strict).toBe(false);
      const parameters = requireRecord(wireTool?.parameters, "Responses parameters");
      expect(parameters.required).not.toContain("placement");
      const request = {
        mode: "run",
        completionTarget: "parent",
        streamTo: "parent",
        task: "Independently verify this entire input.txt content: 'Synthetic coding fixture: 2 + 2 = 4.' Use ordinary integer arithmetic. State the computed sum and whether the stated equality is correct. All needed context is in this task. Do not use tools, inspect environment or credentials, create a checkout, or read or modify files. Answer directly.",
        user: "gateway-owner",
        taskName: "check-one",
        label: "Independent calculation check one",
        runtime: "subagent",
        agentId: "stress1",
        model: "openai/stress-primary",
        runTimeoutSeconds: 120,
        thinking: "off",
        cyberAccessProgram: "standard",
        cwd: "/var/folders/xn/p60r8bmd5nx8_fzvmcc85xwc0000gn/T/openclaw-restart-workspaces-vtpHBi/stress1",
        cleanup: "keep",
        expectsCompletionMessage: true,
        sandbox: "inherit",
        context: "isolated",
        lightContext: true,
        blind: false,
        fastMode: false,
        placement: { kind: "local" },
        visible: false,
        group: "",
        projectId: "",
        projectGitUrl: "",
        worktree: false,
        worktreeName: "check-one",
        worktreeBaseRef: "",
        attachments: [],
        attachAs: { mountPath: "" },
        resumeSessionId: "",
      };
      Object.assign(request, { visible, placement });
      expect(Value.Check(parameters, request)).toBe(true);
      const invalidPlacement = { ...request, placement: { kind: "local", profileId: "ignored" } };
      expect(Value.Check(parameters, invalidPlacement)).toBe(false);
      const args = validateToolArguments(tool, {
        type: "toolCall",
        id: "local-review",
        name: tool.name,
        arguments: request,
      });
      expect(args).toEqual(request);
      hoisted.spawnSubagentDirectMock.mockResolvedValue({
        status: "accepted",
        childSessionKey: "agent:main:subagent:review",
        runId: "local-review-run",
      });

      const participants = createReplyTurnParticipants({
        operatorAuthority: createTestOperatorAuthority({
          profileId: request.user,
          scopes: ["operator.write"],
        }),
      });
      const result = await withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey: "agent:main:dashboard:parent",
          personalToolParticipants: participants,
        },
        () => tool.execute("local-review", args),
      ).finally(() => participants.close());

      expect(result.details).toMatchObject({ status: "accepted", runId: "local-review-run" });
      expect(hoisted.spawnSubagentDirectMock).toHaveBeenCalledOnce();
      expect(hoisted.spawnSubagentDirectMock).toHaveBeenCalledWith(
        expect.objectContaining({
          task: request.task,
          cwd: request.cwd,
          mode: "run",
          completionTarget: "parent",
          expectsCompletionMessage: true,
          worktree: false,
          projectId: undefined,
          worktreeName: undefined,
          worktreeBaseRef: undefined,
        }),
        expect.objectContaining({
          agentSessionKey: "agent:main:dashboard:parent",
          workspaceDir: "/workspace/parent",
        }),
      );
      expect(callGateway).not.toHaveBeenCalled();
    },
  );

  it("routes explicit local placement to ACP without creating a cloud session", async () => {
    acpRuntimeRegistry.registerAcpRuntimeBackend({
      id: "placement-test",
      runtime: {
        ensureSession: vi.fn(() => Promise.reject(new Error("Unexpected ACP session creation"))),
        async *runTurn() {},
        cancel: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
      },
    });
    hoisted.spawnAcpDirectMock.mockResolvedValue({
      status: "accepted",
      childSessionKey: "agent:reviewer:acp:local",
      runId: "local-acp-run",
    });
    const callGateway = vi.fn();
    const tool = createSessionsSpawnTool({ agentSessionKey: "agent:main:main", callGateway });
    const result = await tool.execute("local-acp", {
      task: "Review locally",
      runtime: "acp",
      agentId: "reviewer",
      cwd: "/workspace/review",
      mode: "run",
      placement: { kind: "local" },
    });
    expect(result.details).toMatchObject({ status: "accepted", runId: "local-acp-run" });
    expect(hoisted.spawnAcpDirectMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ task: "Review locally", cwd: "/workspace/review", mode: "run" }),
      expect.anything(),
    );
    expect(hoisted.spawnSubagentDirectMock).not.toHaveBeenCalled();
    expect(callGateway).not.toHaveBeenCalled();
  });

  const deniedPlacements: Array<{
    name: string;
    args: Record<string, unknown>;
    error?: RegExp;
    embedded?: boolean;
  }> = [
    ...[false, true].map((embedded) => ({
      name: `unhosted (embedded: ${embedded})`,
      embedded,
      args: { visible: true, worktree: true, placement: { kind: "profile", profileId: "build" } },
    })),
    ...[
      { placement: { kind: "profile", profileId: "build" }, visible: false },
      { placement: { kind: "profile", profileId: "build" }, visible: true, worktree: false },
    ].map((args) => ({
      name: JSON.stringify(args),
      args,
      error:
        /^Cloud and device placement require visible=true and worktree=true\. Corrected call: sessions_spawn\(/,
    })),
    {
      name: "local placement with a cloud selector",
      args: {
        placement: { kind: "local", profileId: "placeholder" },
        visible: true,
        worktree: true,
      },
      error: /Omit placement for local.*configured cloud profile/,
    },
  ];
  it.each(deniedPlacements)(
    "rejects $name before creating a child",
    async ({ args, error, embedded }) => {
      const callGateway = vi.fn();
      const tool = createSessionsSpawnTool({ callGateway, countActiveRuns: () => 0 });
      const invoke = () => tool.execute("invalid-cloud", { task: "inspect", ...args });
      if (error) {
        await expect(invoke()).rejects.toThrow(error);
      } else {
        const result = embedded ? await withCloudGateway(invoke, true) : await invoke();
        expect(result.details).toMatchObject({
          status: "forbidden",
          error: expect.stringContaining("live hosted Gateway"),
        });
      }
      expect(callGateway).not.toHaveBeenCalled();
      expect(hoisted.spawnSubagentDirectMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    "success",
    "dispatch-failed",
    "cancelled",
    "wrong-child",
    "send-failed",
    "registration-failed",
    "cancel-after-accept",
  ])("starts or retains the cloud child without a local fallback: %s", async (failure) => {
    const success = failure === "success";
    const os = "windows/wsl2";
    const task = success
      ? [
          "Run the platform tests and investigate any failures.",
          "Preserve the full task and report the relevant test evidence. ".repeat(30),
          "Include this final paragraph in the cloud worker assignment.",
        ].join("\n\n")
      : "Test remotely";
    const placement = { state: "active", ...(success ? { environmentId: "cloud-box" } : {}) };
    const dir = sessionDirs.make();
    const storePath = path.join(dir, "sessions.json");
    const key = "agent:main:dashboard:cloud-child";
    const controller = new AbortController();
    const callGateway = vi.fn(async (method: string, request: Record<string, unknown>) => {
      if (method === "sessions.create") {
        if (success) {
          Value.Assert(SessionsCreateParamsSchema, request);
        }
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey: key, storePath },
          { sessionId: "cloud-child", updatedAt: 1 },
        );
        return { key, sessionId: "cloud-child", runStarted: false };
      }
      if (method === "sessions.dispatch") {
        if (failure === "dispatch-failed") {
          throw new Error("provider unavailable");
        }
        if (failure === "cancelled") {
          controller.abort(new Error("caller stopped"));
        }
        return {
          key,
          sessionId: failure === "wrong-child" ? "replacement" : "cloud-child",
          placement,
        };
      }
      if (method === "chat.abort") {
        return { aborted: true, runIds: [request.runId] };
      }
      if (failure === "cancel-after-accept") {
        controller.abort(new Error("parent stopped after acceptance"));
      }
      if (failure === "send-failed") {
        throw new Error("initial reply lost");
      }
      return { runId: "cloud-run", ...(success ? { status: "accepted" } : {}) };
    });
    const registerRun = vi.fn(async () => {
      if (failure === "registration-failed") {
        throw new Error("registration unavailable");
      }
    });
    const config = withSpawnTestModel({
      session: { store: storePath },
      agents: {
        ...(success
          ? { defaults: { subagents: { model: "mock-provider/child@child-profile" } } }
          : {}),
        entries: { main: {} },
      },
      cloudWorkers: { profiles: { build: { provider: "fixture", settings: {} } } },
    });
    setRuntimeConfigSnapshot(config);
    const tool = createSessionsSpawnTool({
      agentSessionKey: "agent:main:main",
      config,
      callGateway: callGateway as never,
      registerRun,
      countActiveRuns: () => 0,
    });
    const result = await withCloudGateway(() =>
      tool.execute(
        "cloud-failure",
        {
          task,
          visible: true,
          worktree: true,
          placement: {
            kind: "profile",
            profileId: "build",
            ...(success ? { os, machineClass: "tiny" } : {}),
          },
          ...(success ? { runTimeoutSeconds: 180 } : {}),
        },
        controller.signal,
      ),
    );
    if (success) {
      expect(callGateway.mock.calls.map(([method]) => method)).toEqual([
        "sessions.create",
        "sessions.dispatch",
        "agent",
      ]);
      expect(callGateway.mock.calls[0]?.[1]).toMatchObject({
        model: "mock-provider/child@child-profile",
        titleSource: task.slice(0, 1000),
      });
      expect(callGateway.mock.calls[0]?.[1]).not.toHaveProperty("task");
      expect(callGateway).toHaveBeenCalledWith(
        "sessions.dispatch",
        {
          key,
          profileId: "build",
          os,
          machineClass: "tiny",
        },
        expect.objectContaining({ timeoutMs: null }),
      );
      expect(callGateway).toHaveBeenCalledWith(
        "agent",
        expect.objectContaining({
          sessionKey: key,
          sessionId: "cloud-child",
          expectedExistingSessionId: "cloud-child",
          message: expect.stringContaining(task),
          timeout: 180,
          deliver: false,
          sessionEffects: "visible",
        }),
        expect.anything(),
      );
      expect(result.details).toMatchObject({
        status: "accepted",
        childSessionKey: key,
        runId: "cloud-run",
        placement,
      });
      expectRegisteredSubagentRun(registerRun, {
        runId: "cloud-run",
        childSessionKey: key,
        task,
      });
      return;
    }
    expect(result.details).toMatchObject({ status: "error", childSessionKey: key });
    const methods = callGateway.mock.calls.map(([method]) => method);
    expect(methods).not.toContain("sessions.delete");
    if (["dispatch-failed", "cancelled", "wrong-child"].includes(failure)) {
      expect(methods).not.toContain("agent");
      expect(result.details).toMatchObject({ initialTaskStatus: "not-sent" });
    }
    if (failure === "send-failed") {
      expect(result.details).toMatchObject({ initialTaskStatus: "unknown" });
    }
    if (["send-failed", "registration-failed", "cancel-after-accept"].includes(failure)) {
      expect(callGateway).toHaveBeenCalledWith(
        "chat.abort",
        {
          sessionKey: key,
          runId: failure === "send-failed" ? "visible-cloud-spawn:cloud-child" : "cloud-run",
        },
        expect.anything(),
      );
    }
    if (failure === "cancel-after-accept") {
      expect(result.details).toMatchObject({ runId: "cloud-run" });
      expect(registerRun).not.toHaveBeenCalled();
    }
    expect(hoisted.spawnSubagentDirectMock).not.toHaveBeenCalled();
  });

  it("dispatches a paired-device placement and reports the device", async () => {
    const storePath = path.join(sessionDirs.make(), "sessions.json");
    const key = "agent:main:dashboard:device-child";
    const placement = {
      state: "active",
      runner: { kind: "device", status: "available", deviceId: "office-mac" },
    };
    const callGateway = vi.fn(async (method: string, _request: unknown) => {
      if (method === "sessions.create") {
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey: key, storePath },
          { sessionId: "device-child", updatedAt: 1 },
        );
        return { key, sessionId: "device-child", runStarted: false };
      }
      return method === "sessions.dispatch"
        ? { key, sessionId: "device-child", placement }
        : { runId: "device-run", status: "accepted" };
    });
    const config = withSpawnTestModel({
      session: { store: storePath },
      agents: { entries: { main: {} } },
    });
    setRuntimeConfigSnapshot(config);
    const tool = createSessionsSpawnTool({
      config,
      callGateway: callGateway as never,
      registerRun: vi.fn(async () => {}),
      countActiveRuns: () => 0,
    });
    const result = await withCloudGateway(() =>
      tool.execute("device-spawn", {
        task: "Run the tests on the office Mac",
        visible: true,
        worktree: true,
        placement: { kind: "device", deviceId: "office-mac" },
      }),
    );
    expect(callGateway.mock.calls.map(([method]) => method)).toEqual([
      "sessions.create",
      "sessions.dispatch",
      "agent",
    ]);
    expect(callGateway.mock.calls[1]?.[1]).toEqual({ key, deviceId: "office-mac" });
    expect(result.details).toMatchObject({ status: "accepted", runId: "device-run", placement });
  });

  // Builds sessions_spawn through the native tool assembly for a device-placed
  // turn, so its sandbox classification comes from the real placement sandbox.
  async function spawnFromPlacedParent({
    policy,
    args = { task: "Run the tests next to the parent" },
    create = false,
    toolOptions,
    parentRepositoryWorkspaceId,
    repositoryIntegration = false,
    childAgentId = "main",
    parentDeviceFolder,
  }: {
    policy?: { sandbox: { mode: "all" } };
    args?: Record<string, unknown>;
    create?: boolean;
    toolOptions?: { inheritedToolPolicySource: "sender" };
    parentRepositoryWorkspaceId?: string;
    repositoryIntegration?: boolean;
    childAgentId?: string;
    parentDeviceFolder?: { deviceId: string; path: string };
  } = {}) {
    const storePath = path.join(sessionDirs.make(), "sessions.json");
    const parentKey = "agent:main:main";
    if (parentRepositoryWorkspaceId || parentDeviceFolder) {
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: parentKey, storePath },
        {
          sessionId: "placed-parent",
          updatedAt: 1,
          ...(parentRepositoryWorkspaceId
            ? { repositoryWorkspaceId: parentRepositoryWorkspaceId }
            : {}),
          ...(parentDeviceFolder ? { deviceFolder: parentDeviceFolder } : {}),
        },
      );
    }
    const key = `agent:${childAgentId}:dashboard:inherited-child`;
    const placement = { state: "active", runner: { kind: "profile", profileId: "office" } };
    const callGateway = vi.fn(async (method: string, _request: unknown) => {
      if (method === "sessions.create") {
        await upsertSessionEntryCore(
          { agentId: childAgentId, sessionKey: key, storePath },
          { sessionId: "inherited-child", updatedAt: 1 },
        );
        return { key, sessionId: "inherited-child", runStarted: false };
      }
      return { runId: "inherited-run", status: "accepted" };
    });
    const place = vi.fn(async (child: { sessionId: string; sessionKey: string }) => ({
      ok: true as const,
      key: child.sessionKey,
      sessionId: child.sessionId,
      placement: placement as never,
    }));
    const config = withSpawnTestModel({
      session: { store: storePath },
      ...(repositoryIntegration ? { gateway: { repositoryIntegration: "github" } } : {}),
      agents: {
        ...(policy ? { defaults: policy } : {}),
        entries:
          childAgentId === "main"
            ? { main: {} }
            : { main: { subagents: { allowAgents: [childAgentId] } }, [childAgentId]: {} },
      },
    });
    setRuntimeConfigSnapshot(config);
    const environmentId = "worker:environment-1";
    const environment = {
      ...createDispatchEnvironmentFixtures().attached,
      environmentId,
      ownerEpoch: 7,
      providerId: "device",
      nodeDeviceId: "paired-node-1",
      sharedHost: true,
      sshEndpoint: null,
    };
    const sandbox = await createPlacementSandbox({
      environments: { get: () => environment, openNodeSandboxProcess: vi.fn() },
      placement: activePlacement("session-1", {
        executionMode: "remote-exec",
        generation: 11,
        environmentId,
        activeOwnerEpoch: 7,
        remoteWorkspaceDir: "/srv/openclaw/workspaces/parent",
      }),
      workspaceDir: "/local/managed-worktree",
      nativeTools: true,
    });
    const spawnModule = await import("./sessions-spawn-tool.js");
    using assembled = vi.spyOn(spawnModule, "createSessionsSpawnTool");
    createOpenClawCodingToolsInternal({
      config,
      sessionKey: parentKey,
      sandbox: sandbox as never,
      toolConstructionPlan: createOpenClawOnlyToolConstructionPlan(),
    });
    // sessions_create reuses the factory with independent: true; take sessions_spawn's.
    const options = assembled.mock.calls.find(
      ([opts]) => opts?.agentSessionKey === parentKey && !opts.independent,
    )?.[0];
    expect(options?.sandboxed).toBe(true);
    const toolOpts = {
      ...options,
      ...toolOptions,
      callGateway: callGateway as never,
      registerRun: vi.fn(async () => {}),
      countActiveRuns: () => 0,
    };
    const tool = create ? createSessionsCreateTool(toolOpts) : createSessionsSpawnTool(toolOpts);
    const result = await withCloudGateway(() =>
      withPluginRuntimeGatewayRequestScope(
        {
          isWebchatConnect: () => false,
          inheritedChildPlacement: { parentSessionKey: parentKey, place },
        },
        () => tool.execute("inherited-spawn", args),
      ),
    );
    return { callGateway, place, placement, key, result };
  }

  it("places a device-placed parent's child on the parent's profile in a managed worktree", async () => {
    const { callGateway, place, placement, key, result } = await spawnFromPlacedParent();

    expect(callGateway.mock.calls.map(([method]) => method)).toEqual(["sessions.create", "agent"]);
    expect(callGateway.mock.calls[0]?.[1]).toMatchObject({ worktree: true });
    expect(place).toHaveBeenCalledOnce();
    expect(place.mock.calls[0]?.[0]).toEqual({
      sessionId: "inherited-child",
      sessionKey: key,
      agentId: "main",
    });
    expect(result.details).toMatchObject({ status: "accepted", runId: "inherited-run", placement });
    expect(hoisted.spawnSubagentDirectMock).not.toHaveBeenCalled();
  });

  it("keeps refusing an inherited child when the placed parent has a sandbox policy", async () => {
    const { callGateway, place, result } = await spawnFromPlacedParent({
      policy: { sandbox: { mode: "all" } },
    });

    expect(result.details).toMatchObject({
      status: "forbidden",
      error: "Sandboxed sessions cannot spawn unsandboxed sessions.",
    });
    expect(callGateway).not.toHaveBeenCalled();
    expect(place).not.toHaveBeenCalled();
    expect(hoisted.spawnSubagentDirectMock).not.toHaveBeenCalled();
  });

  it("checks a hidden-only sender against the inherited child's visibility", async () => {
    const { callGateway, place, result } = await spawnFromPlacedParent({
      toolOptions: { inheritedToolPolicySource: "sender" },
    });

    expect(result.details).toMatchObject({
      status: "forbidden",
      error: "This sender may only start hidden helpers of the same agent.",
    });
    expect(callGateway).not.toHaveBeenCalled();
    expect(place).not.toHaveBeenCalled();
  });

  it.each([
    [{ blind: true }, 'blind=true requires a hidden runtime="subagent" child.'],
    [
      { completionTarget: "parent" },
      'sessions_spawn completionTarget="parent" requires a hidden native subagent run.',
    ],
  ])("refuses hidden-only option %j for an inherited visible child", async (option, error) => {
    const pending = spawnFromPlacedParent({
      args: { task: "Run the tests next to the parent", ...option },
    });

    await expect(pending).rejects.toThrow(error);
  });

  it.each([
    { projectGitUrl: "https://github.com/openclaw/openclaw.git" },
    { projectId: "office-project" },
  ])(
    "refuses repository selector %j for an inherited child before creating it",
    async (selector) => {
      const pending = spawnFromPlacedParent({
        args: { task: "Run the tests next to the parent", ...selector },
      });

      await expect(pending).rejects.toThrow(
        "A placed session's child runs in a managed worktree on the parent's profile",
      );
      await expect(pending).rejects.toThrow("start the helper from a Gateway session");
    },
  );

  it("keeps a device-folder parent's inherited child in the same folder", async () => {
    const deviceFolder = { deviceId: "paired-node-1", path: "/projects/example" };
    const { callGateway, place, result } = await spawnFromPlacedParent({
      parentDeviceFolder: deviceFolder,
    });

    const createParams = callGateway.mock.calls[0]?.[1];
    expect(createParams).toMatchObject({ deviceFolder });
    expect(createParams).not.toHaveProperty("worktree");
    expect(place).toHaveBeenCalledOnce();
    expect(result.details).toMatchObject({ status: "accepted", runId: "inherited-run" });
  });

  it.each([{ worktreeName: "review" }, { worktreeBaseRef: "release" }])(
    "refuses checkout selector %j for a device-folder parent's child before creating it",
    async (selector) => {
      const pending = spawnFromPlacedParent({
        parentDeviceFolder: { deviceId: "paired-node-1", path: "/projects/example" },
        args: { task: "Review the release branch", worktree: true, ...selector },
      });

      await expect(pending).rejects.toThrow("its children share that folder");
    },
  );

  it("refuses a same-agent child that would inherit an admitted repository checkout", async () => {
    const { callGateway, place, result } = await spawnFromPlacedParent({
      parentRepositoryWorkspaceId: "repository-workspace-1",
      repositoryIntegration: true,
    });

    expect(result.details).toMatchObject({
      status: "forbidden",
      error: expect.stringContaining(
        "This session's repository checkout cannot be handed to a child on its cloud profile.",
      ),
    });
    expect(callGateway).not.toHaveBeenCalled();
    expect(place).not.toHaveBeenCalled();
  });

  it.each([
    { case: "a public checkout without a repository integration", repositoryIntegration: false },
    { case: "a different agent with its own workspace", childAgentId: "helper" },
  ])("places a repository-workspace parent's child for $case", async (variant) => {
    const { childAgentId = "main", repositoryIntegration = true } = variant;
    const { place, key, result } = await spawnFromPlacedParent({
      parentRepositoryWorkspaceId: "repository-workspace-1",
      repositoryIntegration,
      childAgentId,
      args: {
        task: "Run the tests next to the parent",
        ...(childAgentId === "main" ? {} : { agentId: childAgentId }),
      },
    });

    expect(result.details).toMatchObject({ status: "accepted", runId: "inherited-run" });
    expect(place.mock.calls[0]?.[0]).toMatchObject({ sessionKey: key, agentId: childAgentId });
  });

  it("keeps sessions_create out of child placement inheritance", async () => {
    const { callGateway, place, result } = await spawnFromPlacedParent({ create: true, args: {} });

    expect(place).not.toHaveBeenCalled();
    expect(callGateway.mock.calls.map(([method]) => method)).not.toContain("agent");
    for (const [, request] of callGateway.mock.calls) {
      expect(request).not.toMatchObject({ worktree: true });
    }
    expect(result.details).not.toHaveProperty("placement");
  });

  it.each([
    { kind: "device" as const, deviceId: "office-mac" },
    { kind: "profile" as const, profileId: "office" },
  ])(
    "refuses a paired-device placement %j from a sandboxed requester before creating a child",
    async (placement) => {
      const callGateway = vi.fn();
      const config = withSpawnTestModel({
        session: { store: path.join(sessionDirs.make(), "sessions.json") },
        agents: { defaults: { sandbox: { mode: "all" } }, entries: { main: {} } },
        cloudWorkers: {
          profiles: { office: { provider: "device", settings: { device: "office-mac" } } },
        },
      });
      setRuntimeConfigSnapshot(config);
      const tool = createSessionsSpawnTool({
        config,
        callGateway: callGateway as never,
        registerRun: vi.fn(async () => {}),
        countActiveRuns: () => 0,
      });
      const result = await withCloudGateway(() =>
        tool.execute("sandboxed-device-spawn", {
          task: "Read files on the office Mac",
          visible: true,
          worktree: true,
          placement,
        }),
      );
      expect(result.details).toMatchObject({
        status: "forbidden",
        error: "Sandboxed sessions cannot spawn unsandboxed sessions.",
      });
      expect(callGateway).not.toHaveBeenCalled();
    },
  );

  it.each([
    { kind: "device" as const, target: { deviceId: "office-mac" } },
    { kind: "profile" as const, target: { profileId: "build" } },
  ])(
    "checks out a remote $kind repository after dispatch instead of cloning it on the Gateway",
    async ({ kind, target }) => {
      const storePath = path.join(sessionDirs.make(), "sessions.json");
      const key = `agent:main:dashboard:${kind}-repo-child`;
      const placement = { state: "active" };
      const callGateway = vi.fn(async (method: string, request: unknown) => {
        if (method === "sessions.create") {
          const p = request as SessionsCreateParams;
          expect(Value.Check(SessionsCreateParamsSchema, p)).toBe(true);
          const initialTurn = resolveSessionCreateInitialTurn(p);
          if (!initialTurn) {
            throw new Error("unusable initial turn");
          }
          const repository = resolveSessionRepositoryCreation(p, initialTurn.hasInitialTurn);
          const rejection =
            (repository.ok ? undefined : repository.error) ??
            validateSessionProjectPreparation({
              cwd: p.cwd,
              execNode: p.execNode,
              gitUrl: p.projectGitUrl,
              hasInitialTurn: initialTurn.hasInitialTurn,
              projectId: p.projectId,
            }) ??
            validateSessionWorktreeSelection(p);
          if (rejection) {
            throw new Error(rejection.message);
          }
          await upsertSessionEntryCore(
            { agentId: "main", sessionKey: key, storePath },
            { sessionId: `${kind}-repo-child`, updatedAt: 1 },
          );
          return { key, sessionId: `${kind}-repo-child`, runStarted: false };
        }
        return method === "sessions.dispatch"
          ? { key, sessionId: `${kind}-repo-child`, placement }
          : { runId: `${kind}-repo-run`, status: "accepted" };
      });
      const config = withSpawnTestModel({
        session: { store: storePath },
        agents: { entries: { main: {} } },
        cloudWorkers: { profiles: { build: { provider: "fixture", settings: {} } } },
      });
      setRuntimeConfigSnapshot(config);
      const tool = createSessionsSpawnTool({
        config,
        callGateway: callGateway as never,
        registerRun: vi.fn(async () => {}),
        countActiveRuns: () => 0,
      });
      const result = await withCloudGateway(() =>
        tool.execute(`${kind}-repo-spawn`, {
          task: "Smoke test: run uname -a and report the output.",
          visible: true,
          worktree: true,
          placement: { kind, ...target },
          projectGitUrl: "https://github.com/example/project",
          worktreeBaseRef: "release/1.2",
        }),
      );
      expect(result.details).toMatchObject({ status: "accepted", runId: `${kind}-repo-run` });
      expect(callGateway.mock.calls.map(([method]) => method)).toEqual([
        "sessions.create",
        "sessions.dispatch",
        "agent",
      ]);
      const createRequest = requireRecord(
        callGateway.mock.calls[0]?.[1],
        "sessions.create request",
      );
      expect(createRequest.repository).toEqual({
        url: "https://github.com/example/project",
        ref: "release/1.2",
      });
      for (const field of [
        "task",
        "message",
        "projectGitUrl",
        "worktree",
        "worktreeBaseRef",
        "worktreeName",
      ]) {
        expect(createRequest).not.toHaveProperty(field);
      }
      expect(callGateway.mock.calls[1]?.[1]).toEqual({ key, ...target });
      expect(requireRecord(callGateway.mock.calls[2]?.[1], "agent request").message).toContain(
        "Smoke test: run uname -a and report the output.",
      );
    },
  );

  it("rejects a worktree name for a remote repository checkout before creating anything", async () => {
    const callGateway = vi.fn();
    const config = withSpawnTestModel({ agents: { entries: { main: {} } } });
    setRuntimeConfigSnapshot(config);
    const tool = createSessionsSpawnTool({
      config,
      callGateway: callGateway as never,
      countActiveRuns: () => 0,
    });
    await expect(
      withCloudGateway(() =>
        tool.execute("device-repo-name", {
          task: "Run the tests",
          visible: true,
          worktree: true,
          placement: { kind: "device", deviceId: "office-mac" },
          projectGitUrl: "https://github.com/example/project",
          worktreeName: "big-refactor",
        }),
      ),
    ).rejects.toThrow(/worktreeName/);
    expect(callGateway).not.toHaveBeenCalled();
  });
});
