import assert from "node:assert/strict";
import { stableStringify } from "@openclaw/normalization-core";
import { Value } from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../../agents/test-helpers/fast-bash-tools.js";
import "../../agents/test-helpers/fast-coding-tools.js";
import { AgentToolSurfacePresentationSchema } from "../../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import { finalizeAgentToolAvailability } from "../../agents/agent-tool-availability.js";
import { wrapToolWithBeforeToolCallHook } from "../../agents/agent-tools.before-tool-call.js";
import { createOpenClawCodingToolsInternal } from "../../agents/agent-tools.js";
import type { AnyAgentTool } from "../../agents/agent-tools.types.js";
import { resolveNodeExecutionTarget } from "../../agents/bash-tools.exec-host-node-phases.js";
import * as conversationPolicy from "../../agents/conversation-capability-profile.js";
import { applyEmbeddedAttemptToolsAllow } from "../../agents/embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { prepareCandidateModelProfile } from "../../agents/model-profile-selection.js";
import type { SessionPlacementTurnParams } from "../../agents/session-placement-admission.js";
import { createInstalledSkillTools } from "../../agents/tools/installed-skill-tools.js";
import {
  onInternalDiagnosticEvent,
  waitForDiagnosticEventsDrained,
  type DiagnosticSkillUsedEvent,
} from "../../infra/diagnostic-events.js";
import { registerDiagnosticTracePropagationBridge } from "../../infra/diagnostic-trace-propagation.js";
import * as logger from "../../logger.js";
import { attachModelProviderRuntimePluginHandle } from "../../plugins/provider-hook-runtime.js";
import { consumeRunSkillUsage } from "../../skills/runtime/run-usage.js";
import { createFixtureSkillEntry } from "../../skills/test-support/test-helpers.js";
import { createWorkerPlacementTools } from "../../worker/worker-placement-tools.js";
import { resolveWorkerToolAuthority } from "./worker-tool-authority.js";

const gatewayMocks = vi.hoisted(() => ({ callGatewayTool: vi.fn() }));
type TurnOverrides = Partial<SessionPlacementTurnParams>;
const modelRef = { provider: "openai", model: "gpt-test" };
const placement = { agentId: "main", sessionKey: "agent:main:cron:job:run:session" };
const sessionNode = {
  execHost: "node",
  execNode: "session-node",
  execCwd: "/remote/session/workspace",
} satisfies NonNullable<SessionPlacementTurnParams["execSession"]>;

vi.mock("../../agents/tools/gateway.js", () => ({
  callGatewayTool: gatewayMocks.callGatewayTool,
}));

function turn(overrides: TurnOverrides = {}): SessionPlacementTurnParams {
  return {
    ...placement,
    ...modelRef,
    sessionId: "session-worker-authority",
    sessionFile: "/tmp/session.jsonl",
    workspaceDir: "/tmp/workspace",
    prompt: "run",
    timeoutMs: 1_000,
    runId: "run-worker-authority",
    ...overrides,
  } as SessionPlacementTurnParams;
}

function resolvedAuthority(
  overrides: TurnOverrides = {},
  computerAvailable = false,
  assertCurrent = () => {},
) {
  return resolveWorkerToolAuthority({
    modelRef,
    turn: turn(overrides),
    computerAvailable,
    placement,
    assertCurrent,
  });
}

async function authority(overrides: TurnOverrides = {}, computerAvailable = false) {
  const input = turn(overrides);
  const resolved = await resolvedAuthority(input, computerAvailable);
  const { policy, capabilityProfile, exec, execUnavailable } = resolved;
  const tools: AnyAgentTool[] = createWorkerPlacementTools({
    ...placement,
    policy,
    cwd: input.workspaceDir,
    containmentRoot: input.workspaceDir,
    execAuthority: execUnavailable ? undefined : exec,
    permissionMode: input.permissionMode,
    sessionId: input.sessionId,
    runId: input.runId,
  });
  if (computerAvailable) {
    tools.push({
      name: "computer",
      label: "Computer",
      description: "Synthetic prepared desktop",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ content: [], details: {} }),
    });
  }
  const codingTools = createOpenClawCodingToolsInternal(
    {
      ...input,
      cronCreatorAuthorityUnavailableReason: undefined,
      conversationCapabilityProfile: capabilityProfile,
      wrapBeforeToolCallHook: false,
      toolConstructionPlan: {
        includeBaseCodingTools: false,
        includeShellTools: false,
        includeChannelTools: false,
        includeOpenClawTools: false,
        includePluginTools: false,
      },
    },
    undefined,
    undefined,
    { tools, policy },
  );
  return applyEmbeddedAttemptToolsAllow(codingTools, input.toolsAllow).map((tool) => tool.name);
}

afterEach(() => {
  gatewayMocks.callGatewayTool.mockReset();
  vi.restoreAllMocks();
});

describe("resolveWorkerToolAuthority", () => {
  it.each<{
    name: string;
    earlier: Partial<Parameters<typeof prepareCandidateModelProfile>[0]>;
    parameterCount?: number;
    reused: boolean;
  }>([
    { name: "matching turn", earlier: {}, reused: true },
    { name: "different provider", earlier: { provider: "previous" }, reused: false },
    { name: "different model", earlier: { modelId: "previous" }, reused: false },
    { name: "different runtime", earlier: { runtime: "codex" }, reused: false },
    { name: "different wire model", earlier: { wireModelId: "previous" }, reused: false },
    { name: "different catalog identity", earlier: { modelParams: {} }, reused: false },
    { name: "different agent selection", earlier: { config: {} }, reused: false },
    { name: "different provider policy", earlier: { policy: undefined }, reused: false },
    { name: "matching counted model", earlier: {}, parameterCount: 25_000_000_000, reused: true },
    {
      name: "different count in the same size class",
      earlier: { selectedModel: { parameterCount: 25_000_000_000 } },
      parameterCount: 26_000_000_000,
      reused: true,
    },
    {
      name: "different size class",
      earlier: { selectedModel: { parameterCount: 25_000_000_000 } },
      parameterCount: 70_000_000_000,
      reused: false,
    },
    {
      name: "newly known count",
      earlier: { selectedModel: undefined },
      parameterCount: 25_000_000_000,
      reused: false,
    },
    {
      name: "removed count",
      earlier: { selectedModel: { parameterCount: 25_000_000_000 } },
      reused: false,
    },
    {
      name: "invalid count",
      earlier: { selectedModel: { parameterCount: 25_000_000_000 } },
      parameterCount: 0,
      reused: false,
    },
  ])("exports only validated tool settings for a $name", async (fixture) => {
    const { earlier, parameterCount, reused } = fixture;
    const config = { agents: { entries: { main: { modelProfile: "auto" } } } };
    const plugin = {
      id: modelRef.provider,
      label: "Profile fixture",
      auth: [],
      resolveModelProfileClasses: vi.fn(() => ["openclaw:openai"]),
    };
    const model = attachModelProviderRuntimePluginHandle(
      { id: "wire-model", parameterCount, params: { canonicalModelId: "catalog-model" } },
      { provider: modelRef.provider, plugin },
    );
    const candidate = prepareCandidateModelProfile({
      config,
      agentId: placement.agentId,
      provider: modelRef.provider,
      modelId: modelRef.model,
      wireModelId: model.id,
      selectedModel: model,
      modelParams: model.params,
      runtime: "openclaw",
      policy: plugin,
      ...earlier,
    });
    const codeMode = { defaults: { enabled: true, maxSearchLimit: 2 }, origins: {} };
    const preparedModelProfile = {
      ...candidate,
      modelProfile: { ...candidate.modelProfile, codeMode },
    };
    plugin.resolveModelProfileClasses.mockClear();
    const { presentation, modelProfile } = await resolveWorkerToolAuthority({
      modelRef,
      model,
      placement,
      turn: turn({ config, preparedModelProfile }),
      assertCurrent: () => {},
    });
    expect(plugin.resolveModelProfileClasses).toHaveBeenCalledTimes(reused ? 0 : 1);
    if (reused) {
      expect(modelProfile).toBe(preparedModelProfile.modelProfile);
    } else {
      expect(modelProfile).not.toBe(preparedModelProfile.modelProfile);
    }
    expect(modelProfile.resolved).toMatchObject({
      profileId: "openclaw/openai",
      context: {
        providerId: modelRef.provider,
        canonicalModelId: modelRef.model,
        wireModelId: model.id,
        runtime: "embedded",
        task: "chat",
      },
    });
    expect(presentation).not.toHaveProperty("modelProfile");
    expect(presentation.codeMode).toMatchObject({
      enabled: reused,
      maxSearchLimit: reused ? 2 : 50,
    });
    expect(Value.Check(AgentToolSurfacePresentationSchema, presentation)).toBe(true);
  });

  it.each([
    { deny: ["code-mode-quickjs"] },
    { entries: { "code-mode-quickjs": { enabled: false } } },
  ])("refuses a denied executor before exporting the tool presentation: %j", async (plugins) => {
    await expect(
      resolvedAuthority({
        config: { tools: { codeMode: { enabled: true, executor: "quickjs" } }, plugins },
      }),
    ).rejects.toThrow('Code Mode executor "quickjs" is unavailable or disabled');
  });

  it.each<[string, TurnOverrides]>([
    ["default", {}],
    [
      "configured review",
      { config: { tools: { exec: { host: "gateway", mode: "auto", strictInlineEval: true } } } },
    ],
  ])("preserves launch fingerprint bytes across JSON for %s policy", async (_name, overrides) => {
    const { exec } = await resolvedAuthority(overrides);
    // oxlint-disable-next-line unicorn/prefer-structured-clone -- Exercise JSON transport, which omits undefined fields.
    expect(stableStringify(JSON.parse(JSON.stringify(exec)))).toBe(stableStringify(exec));
  });

  it.each(["auto", "ask"] as const)(
    "preserves %s exec mode without withholding worker shell tools",
    async (mode) => {
      const overrides: TurnOverrides = { config: { tools: { exec: { host: "gateway", mode } } } };
      const result = await resolvedAuthority(overrides);
      expect(result.exec).toMatchObject({ mode });
      expect(await authority(overrides)).toEqual(expect.arrayContaining(["exec", "process"]));
    },
  );
  it("exports the turn model's byProvider exec ceiling to worker exec authority", async () => {
    const byProvider = (key: string) =>
      ({
        config: {
          tools: {
            exec: { host: "gateway", mode: "full" },
            byProvider: { [key]: { exec: { mode: "auto" } } },
          },
        },
      }) as TurnOverrides;
    expect((await resolvedAuthority(byProvider("openai/gpt-test"))).exec).toMatchObject({
      mode: "auto",
      security: "allowlist",
      ask: "on-miss",
    });
    expect((await resolvedAuthority(byProvider("openai/other"))).exec).toMatchObject({
      mode: "full",
      security: "full",
    });
  });

  it("refuses an existing delegated session before exporting worker tool authority", async () => {
    const sessionKey = "agent:main:dashboard:delegated";
    const config = {
      agents: {
        entries: {
          intake: { subagents: { allowAgents: ["main"], delegateToolsTo: ["main"] } },
          main: {},
        },
      },
    };
    const profile = conversationPolicy.resolveConversationCapabilityProfile({
      config,
      agentId: "main",
      sessionKey,
      preparedSessionCapabilityStore: {
        [sessionKey]: {
          sessionId: "delegated",
          spawnedBy: "agent:intake:main",
          spawnDepth: 1,
          inheritedToolPolicyVersion: 1,
          inheritedToolDeny: ["exec"],
          delegatedToolPolicy: {
            requesterSessionKey: "agent:intake:main",
            targetAgentId: "main",
            deny: [],
            requesterDeny: ["exec"],
          },
        },
      },
    });
    expect(profile.policy.delegatedToolPolicy).toBeDefined();
    vi.spyOn(conversationPolicy, "prepareConversationCapabilityProfile").mockResolvedValue(profile);
    await expect(resolvedAuthority({ config, sessionKey })).rejects.toThrow(
      "Worker execution cannot enforce a delegated tool grant",
    );
  });
  it("retains installed skill discovery and read authority across placement", async () => {
    const skill = {
      ...createFixtureSkillEntry("deployment-guide").skill,
      readContent: "# Deployment guide\nUse the canary, then verify the rollback target.\n",
    };
    let current = true;
    const resolved = await resolvedAuthority(
      {
        skillsSnapshot: { prompt: "", skills: [{ name: skill.name }], discoverySkills: [skill] },
      },
      false,
      () => {
        if (!current) {
          throw new Error("worker skill source authority closed");
        }
      },
    );
    expect(resolved.presentation.skills).toEqual([
      { name: skill.name, description: skill.description, location: skill.filePath },
    ]);
    const tools = createInstalledSkillTools(resolved.installedSkills);
    finalizeAgentToolAvailability(tools);
    const search = tools.find((tool) => tool.name === "skills_search")!;
    const runId = "worker-forwarded-skill";
    const read = wrapToolWithBeforeToolCallHook(
      tools.find((tool) => tool.name === "skills_read")!,
      {
        runId,
        workspaceDir: "/tmp/workspace",
        skillsSnapshot: { prompt: "", skills: [{ name: skill.name }], discoverySkills: [skill] },
      },
    );
    const events: DiagnosticSkillUsedEvent[] = [];
    const stopEvents = onInternalDiagnosticEvent((event) => {
      if (event.type === "skill.used") {
        events.push(event);
      }
    });
    const stopTracing = registerDiagnosticTracePropagationBridge({
      resolveTraceContext: () => undefined,
      prepareEvent: () => {},
    });
    try {
      expect((await search.execute("search", { query: "canary" })).details).toMatchObject({
        skills: [{ name: skill.name }],
      });
      expect((await read.execute("read", { name: skill.name })).details).toEqual({
        name: skill.name,
        location: skill.filePath,
        content: skill.readContent,
      });
      await waitForDiagnosticEventsDrained();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ skillName: skill.name, activation: "read" });
      expect(events[0]).not.toHaveProperty("skillFingerprint");
      expect(consumeRunSkillUsage(runId)).toMatchObject([{ name: skill.name, activation: "read" }]);
      current = false;
      await expect(read.execute("read-closed", { name: skill.name })).rejects.toThrow(
        "source authority closed",
      );
      await expect(search.execute("search-closed", { query: "canary" })).rejects.toThrow(
        "source authority closed",
      );
    } finally {
      stopTracing();
      stopEvents();
    }
  });

  it.each([
    ["default", {}, true, null],
    ["additive sandbox tools", { sandbox: { tools: { alsoAllow: ["web_fetch"] } } }, true, null],
    ["explicit sandbox allow", { sandbox: { tools: { allow: ["read"] } } }, false, ["read"]],
    ["explicit sandbox deny", { sandbox: { tools: { deny: ["computer"] } } }, false, null],
    ["global deny", { deny: ["computer"] }, false, null],
    ["coding profile", { profile: "coding" }, false, null],
  ] satisfies Array<
    [string, NonNullable<SessionPlacementTurnParams["config"]>["tools"], boolean, string[] | null]
  >)(
    "respects %s policy for a prepared sandbox-contained desktop",
    async (_name, tools, allowed, expected) => {
      const overrides = {
        sessionKey: "agent:main:worker-sandboxed",
        config: { agents: { defaults: { sandbox: { mode: "all" as const } } }, tools },
      };
      const unprepared = await authority(overrides);
      expect(unprepared).not.toContain("computer");
      expect((await authority(overrides, true)).includes("computer")).toBe(allowed);
      if (expected) {
        expect(unprepared).toEqual(expected);
      }
    },
  );

  it.each([
    [
      "global node",
      "node",
      "global tools.exec.host",
      { config: { tools: { exec: { host: "node" } } } },
    ],
    [
      "global sandbox",
      "sandbox",
      "global tools.exec.host",
      { config: { tools: { exec: { host: "sandbox" } } } },
    ],
    [
      "agent node",
      "node",
      "agent tools.exec.host",
      { config: { agents: { entries: { main: { tools: { exec: { host: "node" } } } } } } },
    ],
    ["session node", "node", "session override", { execSession: sessionNode }],
    ["turn node", "node", "turn override", { execOverrides: { host: "node" } }],
    [
      "scheduled node",
      "node",
      "global tools.exec.host",
      {
        config: { tools: { exec: { host: "node" } } },
        scheduledToolPolicy: {
          version: 1,
          mode: "account",
          ownerSessionKey: placement.sessionKey,
          ownerAccountId: "default",
          execTarget: { host: "gateway" },
        },
      },
    ],
  ] satisfies Array<[string, string, string, TurnOverrides]>)(
    "keeps patch-only tools and warns once for %s",
    async (_name, host, source, overrides) => {
      const warn = vi.spyOn(logger, "logWarn").mockImplementation(() => {});
      const tools = await authority(overrides);
      expect(tools).toEqual(expect.arrayContaining(["read", "apply_patch"]));
      expect(tools.filter((name) => name === "exec" || name === "process")).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(`Worker exec/process withheld: effective exec host "${host}"`),
      );
      expect(warn.mock.calls[0]?.[0]).toContain(source);
      expect(warn.mock.calls[0]?.[0]).toContain("/exec host=gateway");
    },
  );

  it.each(["gateway", "auto"] as const)(
    "keeps full shell tools without a withholding warning for host=%s",
    async (host) => {
      const warn = vi.spyOn(logger, "logWarn").mockImplementation(() => {});
      expect(await authority({ config: { tools: { exec: { host } } } })).toEqual(
        expect.arrayContaining(["exec", "process"]),
      );
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it("restores hosted shell tools when the session overrides node exec with gateway", async () => {
    expect(
      await authority({
        config: { tools: { exec: { host: "node" } } },
        execSession: { execHost: "gateway" },
      }),
    ).toEqual(expect.arrayContaining(["exec", "process"]));
  });

  it.each([
    ["deny", { security: "deny", ask: "off" }],
    ["allowlist", { mode: "allowlist" }],
  ] as const)("preserves effective exec authority for configured %s", async (security, exec) => {
    expect(
      await resolvedAuthority({ config: { tools: { exec } }, toolsAllow: ["exec", "process"] }),
    ).toMatchObject({ exec: { security, ask: "off" } });
  });

  it.each([
    ["deny", { permissionMode: "read-only" }, { mode: "deny", security: "deny", ask: "off" }],
    [
      "approval",
      { permissionMode: "guarded" },
      { mode: "ask", security: "allowlist", ask: "on-miss" },
    ],
    [
      "node binding",
      { ...sessionNode, execCwd: " /remote/session/workspace " },
      { host: "node", mode: "full", node: "session-node", security: "full", ask: "off" },
    ],
  ] as const)(
    "preserves effective exec authority for session %s",
    async (_name, execSession, expected) => {
      const { exec } = await resolvedAuthority({
        config: { tools: { exec: { host: "gateway", mode: "full" } } },
        toolsAllow: ["exec", "process"],
        execSession,
      });
      expect(exec).toEqual({ host: "gateway", safeBins: [], ...expected });
    },
  );

  it.each([
    ["node binding differs", { host: "node", node: "other-node" }, "node"],
    ["host is not node", { host: "gateway" }, "gateway"],
  ] as const)("omits the session node cwd when %s", async (_name, execOverrides, expectedHost) => {
    const { exec } = await resolvedAuthority({ execSession: sessionNode, execOverrides });
    expect(exec?.host).toBe(expectedHost);
    expect(exec).not.toHaveProperty("nodeCwd");
  });

  it("keeps the resolved node binding authoritative when a worker request names another node", async () => {
    gatewayMocks.callGatewayTool.mockResolvedValue({
      nodes: [{ nodeId: "bound-node" }, { nodeId: "other-node" }],
    });
    const resolved = await resolvedAuthority({
      config: { tools: { exec: { host: "node", mode: "full", node: "bound-node" } } },
      toolsAllow: ["exec", "process"],
    });
    expect(resolved.exec).toMatchObject({ host: "node", node: "bound-node" });
    assert(resolved.exec?.host === "node");
    await expect(
      resolveNodeExecutionTarget({
        command: "echo worker-node-binding",
        workdir: undefined,
        env: {},
        requestedNode: "other-node",
        boundNode: resolved.exec.node,
        security: "full",
        ask: "off",
        defaultTimeoutSec: 30,
        approvalRunningNoticeMs: 0,
        warnings: [],
      }),
    ).rejects.toThrow(
      "exec node not allowed (bound to bound-node, requested resolved to other-node)",
    );
  });

  it.each([
    { senderId: "restricted", expected: ["read"] },
    { senderId: "authorized", expected: ["read", "write", "apply_patch"] },
  ])(
    "projects destination policy for original requester $senderId",
    async ({ senderId, expected }) => {
      expect(
        await authority({
          senderId: "worker-route-sender",
          senderIsOwner: true,
          toolsAllow: ["read", "write"],
          config: {
            agents: {
              entries: {
                research: { tools: { deny: ["write", "apply_patch"] } },
                main: {
                  tools: { toolsBySender: { "id:restricted": { deny: ["write", "apply_patch"] } } },
                },
              },
            },
          },
          requesterOrigin: {
            sessionKey: "agent:research:whatsapp:group:requesters",
            messageProvider: "whatsapp",
            senderId,
          },
        }),
      ).toEqual(expected);
    },
  );

  it("applies current owner policy and the appropriate sender overlays", async () => {
    const denyWrites = { deny: ["write", "apply_patch"] };
    const toolsAllow = ["read", "write", "exec"];
    const toolsBySender = { "*": denyWrites };
    const config: NonNullable<SessionPlacementTurnParams["config"]> = {
      tools: { deny: ["exec"], toolsBySender },
      channels: {
        whatsapp: {
          groups: { team: { tools: { allow: toolsAllow }, toolsBySender } },
        },
      },
    };
    const scheduledToolPolicy: NonNullable<SessionPlacementTurnParams["scheduledToolPolicy"]> = {
      version: 1,
      mode: "account",
      ownerSessionKey: "agent:main:whatsapp:group:team",
      ownerAccountId: "default",
    };
    const sender = { messageProvider: "whatsapp", config, senderId: "guest", toolsAllow };
    expect(await authority({ ...sender, scheduledToolPolicy })).toEqual([
      "read",
      "write",
      "apply_patch",
    ]);
    expect(await authority(sender)).toEqual(["read"]);
    expect(
      await authority({
        messageProvider: "whatsapp",
        config: { channels: { whatsapp: { groups: { team: { tools: denyWrites } } } } },
        toolsAllow: ["write"],
        scheduledToolPolicy: {
          version: 1,
          mode: "account",
          ownerAccountId: "default",
          ownerSessionKey: "agent:main:whatsapp:group:team",
        },
      }),
    ).toEqual([]);
  });
});
