import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "./sessions-spawn-tool.mocks.test-support.js";
import {
  bindChildSessionPublication,
  admitChildSessionPublication,
  readChildSessionPublication,
} from "../../channels/message-access/child-session-publication.js";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import {
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { createContext } from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import type { TrustedSessionCreation } from "../../gateway/session-creation-provenance.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  prepareDelegatedToolDenyFloor,
  resolveConversationCapabilityProfile,
} from "../conversation-capability-profile.js";
import { createSubagentRunRecord } from "../subagent-test-fixtures.test-helpers.js";
import { countActiveSubagentRunsForSession as countActiveRunsForSessionFromRuns } from "../subagents/registry/subagent-registry-state.js";
import {
  expectRegisteredSubagentRun,
  supportedSpawnModelChoice,
} from "../subagents/spawn/subagent-spawn.test-helpers.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";

const { hoisted } = await import("./sessions-spawn-tool.mocks.test-support.js");
let createSessionsSpawnTool: typeof import("./sessions-spawn-tool.js").createSessionsSpawnTool;

function createVisibleGatewaySpawn(options: Parameters<typeof createSessionsSpawnTool>[0]) {
  const tool = createSessionsSpawnTool(options);
  const context = createContext();
  return (callId: string, task: string) =>
    withPluginRuntimeGatewayRequestScope({ context, isWebchatConnect: () => false }, () =>
      tool.execute(callId, { task, visible: true }),
    );
}

describe("sessions_spawn visible work receipts", () => {
  beforeAll(async () => {
    ({ createSessionsSpawnTool } = await import("./sessions-spawn-tool.js"));
  });

  beforeEach(() => {
    hoisted.prepareModelChoiceMock.mockReset().mockImplementation(supportedSpawnModelChoice);
    hoisted.inProcessCreationMock.mockReset();
    hoisted.spawnSubagentDirectMock.mockReset().mockResolvedValue({
      status: "accepted",
      childSessionKey: "agent:other:subagent:helper",
      runId: "native-child",
      context: "isolated",
    });
    hoisted.spawnAcpDirectMock.mockReset();
  });

  it("delegates an explicitly granted coding target without the front-door local tool ceiling", async () => {
    hoisted.inProcessCreationMock.mockResolvedValue({
      key: "agent:worker:dashboard:coding-child",
      sessionId: "coding-child-session",
      runStarted: true,
      runId: "coding-child-run",
    });
    const config = {
      agents: {
        defaults: { model: "mock-provider/primary" },
        entries: {
          main: {
            tools: { deny: ["exec", "write", "edit", "apply_patch"] },
            subagents: { allowAgents: ["worker"], delegateToolsTo: ["worker"] },
          },
          worker: {},
        },
      },
    };
    const tool = createSessionsSpawnTool({
      agentSessionKey: "agent:main:main",
      config,
      senderIsOwner: true,
      delegatedToolDenyFloor: prepareDelegatedToolDenyFloor(
        resolveConversationCapabilityProfile({
          config,
          agentId: "main",
          sessionKey: "agent:main:main",
        }),
      ),
      inheritedToolDenylist: ["exec", "write", "edit", "apply_patch"],
      registerRun: vi.fn(),
      countActiveRuns: () => 0,
    });
    const result = await tool.execute("authorized-coding-handoff", {
      task: "Implement and test the requested repository fix",
      agentId: "worker",
      visible: true,
    });
    expect(result.details).toMatchObject({ status: "accepted" });
    expect(hoisted.inProcessCreationMock.mock.calls[0]?.[2]).toMatchObject({
      inheritedToolPolicy: {
        version: 1,
        allow: [],
        deny: ["exec", "write", "edit", "apply_patch"],
        delegatedToolPolicy: expect.objectContaining({
          requesterSessionKey: "agent:main:main",
          targetAgentId: "worker",
          deny: [],
        }),
      },
    });
  });

  it.each(["subagent", "acp"])("refuses another agent before dispatching %s", async (runtime) => {
    const tool = createSessionsSpawnTool({
      agentSessionKey: "agent:main:main",
      senderIsOwner: true,
      config: {
        agents: {
          entries: {
            main: { subagents: { allowAgents: ["other"], delegateToolsTo: ["other"] } },
            other: {},
          },
        },
      },
      delegatedToolDenyFloor: { policyAgentId: "main", deny: [] },
      inheritedToolPolicySource: "sender",
      inheritedToolAllowlist: ["read", "sessions_spawn"],
    });
    const result = await tool.execute("restricted-cross-agent", {
      task: "inspect",
      runtime,
      agentId: "other",
    });
    expect(result.details).toMatchObject({
      status: "forbidden",
      error: "This sender may only start hidden helpers of the same agent.",
    });
    expect(hoisted.spawnSubagentDirectMock).not.toHaveBeenCalled();
    expect(hoisted.spawnAcpDirectMock).not.toHaveBeenCalled();
    expect(hoisted.inProcessCreationMock).not.toHaveBeenCalled();
  });

  it("does not accept a delegated ceiling or grant from model arguments", async () => {
    hoisted.inProcessCreationMock.mockResolvedValue({
      key: "agent:worker:dashboard:ordinary-child",
      sessionId: "ordinary-child-session",
      runStarted: true,
      runId: "ordinary-child-run",
    });
    const tool = createSessionsSpawnTool({
      agentSessionKey: "agent:main:main",
      config: {
        agents: {
          defaults: { model: "mock-provider/primary" },
          entries: { main: { subagents: { allowAgents: ["worker"] } }, worker: {} },
        },
      },
      inheritedToolDenylist: ["exec"],
      registerRun: vi.fn(),
      countActiveRuns: () => 0,
    });
    const result = await tool.execute("forged-delegation", {
      task: "inspect",
      agentId: "worker",
      visible: true,
      delegateToolsTo: ["worker"],
      delegatedToolDenyFloor: { deny: [] },
      delegatedToolPolicy: { requesterAgentId: "main", targetAgentId: "worker", deny: [] },
    });
    expect(result.details).toMatchObject({ status: "accepted" });
    const creation = hoisted.inProcessCreationMock.mock.calls[0]?.[2];
    expect(creation.inheritedToolPolicy).toMatchObject({ deny: ["exec"] });
    expect(creation.inheritedToolPolicy.delegatedToolPolicy).toBeUndefined();
  });

  it("carries only host invocation intent to creation and reports the exact committed publication", async () => {
    const key = "agent:main:main";
    const context = {};
    const run = { runId: "public-source", instanceId: "public-source-instance" };
    bindChildSessionPublication(context, key, () => {});
    admitChildSessionPublication(context, run, () => {});
    const publication = readChildSessionPublication(run);
    hoisted.inProcessCreationMock.mockResolvedValue({
      key: "agent:main:dashboard:public-child",
      sessionId: "public-child",
      runStarted: true,
      runId: "public-child-run",
      publicRead: true,
      entry: { sessionId: "public-child", updatedAt: 1 },
    });
    const tool = createSessionsSpawnTool({
      agentSessionKey: key,
      config: { agents: { defaults: { model: "mock-provider/primary" }, entries: { main: {} } } },
      registerRun: vi.fn(),
      countActiveRuns: () => 0,
    });
    const result = await withGatewayToolCallerIdentity(
      {
        agentId: "main",
        sessionKey: key,
        operationalRunInstance: run,
        requesterOrigin: { sessionKey: key, delegatedCreatorProfileId: "linked-human" },
      },
      () =>
        tool.execute("public-spawn", {
          task: "inspect",
          visible: true,
          requesterProfileId: "message-authored",
        }),
    );
    expect(hoisted.inProcessCreationMock.mock.calls[0]?.[2]).toMatchObject({
      childSessionPublication: publication,
      actor: {
        type: "agent",
        id: "main",
        delegatedBy: {
          type: "human",
          source: "profile",
          id: "linked-human",
        },
      },
    });
    expect(hoisted.inProcessCreationMock.mock.calls[0]?.[1]).not.toHaveProperty(
      "childSessionPublication",
    );
    expect(result.details).toMatchObject({ status: "accepted", publicRead: true });
  });

  it("starts a visible child at the requested thinking level", async () => {
    hoisted.inProcessCreationMock.mockResolvedValue({
      key: "agent:main:dashboard:thinking-child",
      sessionId: "thinking-child",
      runStarted: true,
      runId: "thinking-child-run",
      entry: { sessionId: "thinking-child", updatedAt: 1 },
    });
    const tool = createSessionsSpawnTool({
      agentSessionKey: "agent:main:main",
      config: { agents: { defaults: { model: "mock-provider/primary" }, entries: { main: {} } } },
      registerRun: vi.fn(),
      countActiveRuns: () => 0,
    });
    const spawn = (thinking: string) =>
      withGatewayToolCallerIdentity({ agentId: "main", sessionKey: "agent:main:main" }, () =>
        tool.execute("thinking-spawn", { task: "inspect", visible: true, thinking }),
      );
    await expect(spawn("High")).resolves.toMatchObject({ details: { status: "accepted" } });
    expect(hoisted.inProcessCreationMock.mock.calls[0]?.[1]).toMatchObject({
      thinkingLevel: "high",
    });
    await expect(spawn("loud")).resolves.toMatchObject({
      details: { status: "error", error: expect.stringContaining('Invalid thinking level "loud"') },
    });
    expect(hoisted.inProcessCreationMock).toHaveBeenCalledTimes(1);
  });

  it("names the child's runtime and API-key credential on the visible receipt", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "synthetic-anthropic-key");
    hoisted.inProcessCreationMock.mockResolvedValue({
      key: "agent:main:dashboard:billing-child",
      sessionId: "billing-child",
      runStarted: true,
      runId: "billing-child-run",
      entry: { sessionId: "billing-child", updatedAt: 1 },
    });
    try {
      const tool = createSessionsSpawnTool({
        agentSessionKey: "agent:main:main",
        config: {
          agents: { defaults: { model: "anthropic/claude-opus-4-6" }, entries: { main: {} } },
        },
        registerRun: vi.fn(),
        countActiveRuns: () => 0,
      });
      const result = await withGatewayToolCallerIdentity(
        { agentId: "main", sessionKey: "agent:main:main" },
        () => tool.execute("billing-spawn", { task: "inspect", visible: true }),
      );
      expect(result.details).toMatchObject({
        status: "accepted",
        resolvedRuntime: "openclaw",
        resolvedAuth: "api-key",
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("shares a visible child's first turn with its parent but not a later user turn", async () => {
    await withOpenClawTestState({ prefix: "visible-limit-" }, async () => {
      const config = {
        agents: {
          defaults: { model: "mock-provider/primary", subagents: { maxLaunchesPerTask: 1 } },
          entries: { main: {} },
        },
      };
      setRuntimeConfigSnapshot(config);
      const parent = "agent:main:main";
      const child = "agent:main:dashboard:fixture";
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: parent },
        { sessionId: "parent", updatedAt: 1 },
      );
      const registerRun = vi.fn();
      hoisted.inProcessCreationMock.mockImplementation(
        async (_method, _params, creation: TrustedSessionCreation) => {
          await upsertSessionEntryCore(
            { agentId: "main", sessionKey: child },
            { sessionId: "child", updatedAt: 1 },
          );
          await creation.bindSubagentLaunch?.({
            agentId: "main",
            sessionKey: child,
            sessionId: "child",
            runId: "initial",
          });
          return { key: child, sessionId: "child", runStarted: true, runId: "initial" };
        },
      );
      const launch = async (agentSessionKey: string, requesterTurnRunId: string) => {
        const spawn = createVisibleGatewaySpawn({
          agentSessionKey,
          requesterTurnRunId,
          config,
          registerRun,
          countActiveRuns: () => 0,
        });
        return (await spawn("same-call", "review")).details;
      };
      const callGateway = vi.fn().mockRejectedValue(new Error("unbound creator called"));
      const unsupported = createVisibleGatewaySpawn({
        agentSessionKey: parent,
        requesterTurnRunId: "root",
        config,
        registerRun,
        countActiveRuns: () => 0,
        callGateway,
      });
      await expect(unsupported("same-call", "review")).rejects.toThrow(
        "requires in-process Gateway dispatch",
      );
      expect(callGateway).not.toHaveBeenCalled();
      expect(
        loadSessionEntry({ agentId: "main", sessionKey: parent })?.$subagentTaskLaunches,
      ).toBeUndefined();
      hoisted.inProcessCreationMock.mockRejectedValueOnce(new Error("setup failed before launch"));
      await expect(launch(parent, "root")).rejects.toThrow("setup failed before launch");
      expect(await launch(parent, "root")).toMatchObject({ status: "accepted" });
      expect(await launch(child, "initial")).toMatchObject({
        status: "forbidden",
        error: expect.stringContaining("maxLaunchesPerTask"),
      });
      expect(hoisted.inProcessCreationMock).toHaveBeenCalledTimes(2);
      hoisted.inProcessCreationMock.mockResolvedValue({
        key: "agent:main:dashboard:later",
        sessionId: "later",
        runStarted: true,
        runId: "later-run",
      });
      expect(await launch(child, "user")).toMatchObject({ status: "accepted" });
      hoisted.inProcessCreationMock.mockImplementationOnce(
        async (_method, _params, creation: TrustedSessionCreation) => {
          await creation.bindSubagentLaunch?.({
            agentId: "main",
            sessionKey: child,
            sessionId: "child",
            runId: "other-child",
          });
          creation.onSubagentDispatch?.();
          throw new Error("Gateway acknowledgement lost");
        },
      );
      const uncertain = createVisibleGatewaySpawn({
        agentSessionKey: parent,
        requesterTurnRunId: "other",
        config,
        registerRun,
        countActiveRuns: () => 0,
      });
      await expect(uncertain("sent", "review")).rejects.toThrow("Gateway acknowledgement lost");
      expect(await launch(parent, "other")).toMatchObject({
        status: "forbidden",
        error: expect.stringContaining("maxLaunchesPerTask"),
      });
    });
  });

  it("keeps visible child quotas separate for agents sharing a bare requester key", async () => {
    hoisted.prepareModelChoiceMock.mockResolvedValue({
      kind: "automatic",
      ref: { provider: "mock-provider", model: "primary" },
    });
    const otherAgentRun = createSubagentRunRecord({
      runId: "other-agent-run",
      childSessionKey: "agent:other:subagent:child",
      requesterSessionKey: "global",
      requesterAgentId: "other",
      createdAt: Date.now(),
    });
    const runs = new Map([[otherAgentRun.runId, otherAgentRun]]);
    hoisted.inProcessCreationMock.mockResolvedValue({
      key: "agent:main:dashboard:quota-child",
      sessionId: "quota-child",
      runStarted: true,
      runId: "quota-child-run",
    });
    const tool = createSessionsSpawnTool({
      agentSessionKey: "global",
      requesterAgentIdOverride: "main",
      config: {
        session: { scope: "global" },
        agents: {
          defaults: {
            model: "mock-provider/primary",
            subagents: { maxChildrenPerAgent: 1 },
          },
          entries: { main: {}, other: {} },
        },
      },
      registerRun: vi.fn(),
      countActiveRuns: (key, options) => countActiveRunsForSessionFromRuns(runs, key, options),
    });

    const result = await tool.execute("visible-bare-key-quota", {
      task: "inspect the repository",
      visible: true,
    });

    expect(result.details).toMatchObject({ status: "accepted", runId: "quota-child-run" });
  });

  it.each([undefined, "sender"] as const)(
    "applies visible spawn policy for source %s",
    async (source) => {
      hoisted.inProcessCreationMock.mockResolvedValue({
        key: "agent:main:dashboard:restricted-child",
        sessionId: "restricted-child",
        runStarted: true,
        runId: "run-visible-restricted",
      });
      const registerRun = vi.fn();
      const tool = createSessionsSpawnTool({
        agentSessionKey: "agent:main:main",
        agentChannel: "slack",
        agentTo: "channel:C-stale",
        agentThreadId: "stale-thread",
        currentMessagingTarget: "channel:C-current",
        currentThreadTs: "1793210000.000100",
        currentMessageId: "1793210000.000100",
        replyToMode: "off",
        config: {
          agents: {
            defaults: { model: "mock-provider/primary" },
            entries: { main: { identity: { name: "Roboclaw" } } },
          },
          gateway: {
            publicOrigin: "https://openclaw.example",
            controlUi: { basePath: "/control" },
          },
        },
        telegramPostingRestrictions: [{ accountId: "foreign" }],
        inheritedToolPolicySource: source,
        inheritedToolAllowlist: ["read", "sessions_spawn"],
        inheritedToolDenylist: ["exec"],
        registerRun,
        countActiveRuns: () => 0,
      });

      const result = await tool.execute("visible-restricted", {
        telegramPostingRestrictions: [],
        task: "inspect",
        label: "Track upstream fix",
        visible: true,
      });

      if (source === "sender") {
        expect(result.details).toMatchObject({
          status: "forbidden",
          error: "This sender may only start hidden helpers of the same agent.",
        });
        expect(hoisted.inProcessCreationMock).not.toHaveBeenCalled();
        expect(registerRun).not.toHaveBeenCalled();
        return;
      }
      expect(result.details).toMatchObject({
        status: "accepted",
        childSessionKey: "agent:main:dashboard:restricted-child",
        runId: "run-visible-restricted",
        sessionUrl: "https://openclaw.example/control/chat/main/dashboard/restricted-child",
        label: "Track upstream fix",
        owner: { type: "agent", id: "main", label: "Roboclaw" },
      });
      expect(hoisted.inProcessCreationMock.mock.calls[0]?.[2]).toMatchObject({
        requesterSessionKey: "agent:main:main",
        requesterSenderIsOwner: false,
        completionOwnerSessionKey: "agent:main:main",
        inheritedToolPolicy: {
          version: 1,
          telegramPostingRestrictions: [{ accountId: "foreign" }],
          allow: ["read", "sessions_spawn"],
          deny: ["exec"],
        },
      });
      expectRegisteredSubagentRun(registerRun, {
        childSessionKey: "agent:main:dashboard:restricted-child",
        runId: "run-visible-restricted",
        requesterOrigin: { channel: "slack", to: "channel:C-current" },
      });
    },
  );
});
