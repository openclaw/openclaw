import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { prepareSystemAgentRunAdmission } from "../../agents/admitted-run-context.js";
import { filterToolsByMessageProvider } from "../../agents/agent-tools.message-provider-policy.js";
import { runCliAuthorizedPromptBuild } from "../../agents/cli-runner/prepare-hook-context.js";
import type { RunCliAgentParams } from "../../agents/cli-runner/types.js";
import { prepareConversationCapabilityProfile } from "../../agents/conversation-capability-profile.js";
import { projectConversationToolNames } from "../../agents/conversation-tool-policy-pipeline.js";
import { prepareEmbeddedAttemptPromptAssembly } from "../../agents/embedded-agent-runner/run/attempt-prompt-build.js";
import type { EmbeddedRunAttemptParams } from "../../agents/embedded-agent-runner/run/types.js";
import { forgetPromptBuildDrainCacheForRun } from "../../agents/plugin-turn-context.js";
import {
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  testModel,
} from "../../agents/sessions/agent-session-loop-correctness.test-support.js";
import { createStubTool } from "../../agents/test-helpers/agent-tool-stubs.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createHookRunner } from "../hooks.js";
import { withPluginRuntimePluginScope } from "./gateway-request-scope.js";
import {
  capturePluginPromptBuildRequesterContext,
  withPluginPromptBuildAttemptRequesterContext,
} from "./prompt-build-requester-context.js";
import type { PluginRuntime } from "./types.js";

const mocks = vi.hoisted(() => ({
  runEmbeddedAgentCore: vi.fn(),
}));

vi.mock("../../agents/embedded-agent.js", () => ({
  runEmbeddedAgent: mocks.runEmbeddedAgentCore,
}));
vi.mock("../host-hook-state.js", () => ({
  drainPluginNextTurnInjectionContext: vi.fn(async () => ({ queuedInjections: [] })),
}));

import { runPluginEmbeddedAgent } from "./runtime-embedded-agent.runtime.js";

registerAgentSessionLoopTestLifecycle();

const RECALL_TOOLS = ["memory_search", "memory_get"] as const;

const toolsBySenderConfig: OpenClawConfig = {
  tools: {
    toolsBySender: {
      "id:alice": { deny: [] },
      "e164:+15551234567": { deny: [] },
      "channel:discord:carol": { deny: [] },
      "username:dave_handle": { deny: [] },
      "name:Eve Display": { deny: [] },
      "*": { deny: [...RECALL_TOOLS] },
    },
  },
};

type EmbeddedCoreParams = Parameters<PluginRuntime["agent"]["runEmbeddedAgent"]>[0];

async function resolveRecallCallableTools(coreParams: EmbeddedCoreParams) {
  const capabilityProfile = await prepareConversationCapabilityProfile({
    ...coreParams,
    agentId: coreParams.agentId ?? "main",
    sessionKey: coreParams.sessionKey,
    sandboxSessionKey: coreParams.sandboxSessionKey ?? coreParams.sessionKey,
    runtimeToolAllowlist: coreParams.toolsAllow,
    inheritRuntimeToolAllowlist: true,
  });
  const policyFiltered = projectConversationToolNames({
    capabilityProfile,
    toolNames: RECALL_TOOLS,
    warn: () => undefined,
  });
  return filterToolsByMessageProvider(
    policyFiltered.map((name) => ({ name })),
    coreParams.messageProvider ?? coreParams.messageChannel ?? undefined,
  ).map((tool) => tool.name);
}

function invokeRecallChild(
  config: OpenClawConfig,
  runId: string,
  sessionKey: string,
  overrides?: Partial<EmbeddedCoreParams>,
) {
  return withPluginRuntimePluginScope({ pluginId: "active-memory" }, () =>
    runPluginEmbeddedAgent({
      agentId: "main",
      config,
      prompt: "search memory",
      runId: `${runId}-recall`,
      sessionId: `active-memory-${runId}`,
      sessionKey: `${sessionKey}:active-memory:test`,
      sessionTarget: {
        agentId: "main",
        sessionId: `active-memory-${runId}`,
        sessionKey: `${sessionKey}:active-memory:test`,
        storePath: "/tmp/sessions",
      },
      timeoutMs: 1_000,
      toolsAllow: [...RECALL_TOOLS],
      trigger: "manual",
      workspaceDir: "/tmp/prompt-build-requester-test",
      ...overrides,
    } as EmbeddedCoreParams),
  );
}

async function runRecallDuringAuthorizedPromptBuild(params: {
  config?: OpenClawConfig;
  attempt: Partial<EmbeddedRunAttemptParams>;
  pluginOverrides?: Partial<EmbeddedCoreParams>;
  invokeAfterHookEnds?: boolean;
}) {
  const config = params.config ?? toolsBySenderConfig;
  setRuntimeConfigSnapshot(config);
  const runId = params.attempt.runId ?? "prompt-build-requester-test";
  const { session, sessionManager } = await createTestSession({
    customTools: [
      createStubTool("read"),
      createStubTool("memory_search"),
      createStubTool("memory_get"),
    ],
  });
  const admission = prepareSystemAgentRunAdmission(config, runId, "main", "requester-test");
  onTestFinished(() => {
    admission.close();
    forgetPromptBuildDrainCacheForRun(runId);
  });
  const attempt: Parameters<typeof prepareEmbeddedAttemptPromptAssembly>[0]["attempt"] = {
    admittedRunContext: await admission.admit("embedded"),
    config,
    model: testModel,
    provider: testModel.provider,
    prompt: "Remember what wings I like?",
    transcriptPrompt: "Remember what wings I like?",
    runId,
    sessionId: runId,
    sessionKey: "agent:main:telegram:direct:shared",
    sessionPersistence: "detached",
    trigger: "user",
    toolAuthorityFingerprint: `authority:${runId}`,
    workspaceDir: "/tmp/prompt-build-requester-test",
    ...params.attempt,
  };
  const invokeChild = () =>
    invokeRecallChild(
      config,
      runId,
      attempt.sessionKey ?? "agent:main:main",
      params.pluginOverrides,
    );
  const hookRunner = createHookRunner({
    hooks: [],
    plugins: [],
    typedHooks: [
      {
        pluginId: "active-memory",
        hookName: "before_prompt_build",
        source: "test",
        requiresToolAuthority: true,
        handler: async () => {
          if (!params.invokeAfterHookEnds) {
            await invokeChild();
          }
          return undefined;
        },
      },
    ],
  });
  await prepareEmbeddedAttemptPromptAssembly({
    attempt,
    activeSession: session,
    sessionManager,
    hookRunner,
    hookAgentId: "main",
    diagnosticTrace: { traceId: "11111111111111111111111111111111" },
    isRawModelRun: false,
    sessionAgentId: "main",
    runtimeModel: testModel.id,
    systemPromptText: "Base system prompt",
    runAbortSignal: new AbortController().signal,
    hasBaselineTools: () => true,
    applyPromptBuildToolsAllow: () => ["read", ...RECALL_TOOLS],
    setActiveSessionSystemPrompt: () => undefined,
  });
  if (params.invokeAfterHookEnds) {
    await invokeChild();
  }
  const coreParams = mocks.runEmbeddedAgentCore.mock.calls.at(-1)?.[0] as
    | EmbeddedCoreParams
    | undefined;
  if (!coreParams) {
    throw new Error("expected runEmbeddedAgent to be invoked");
  }
  return {
    coreParams,
    callableTools: await resolveRecallCallableTools(coreParams),
  };
}

describe("authorized prompt-build requester delegation to plugin embedded runs", () => {
  beforeEach(() => {
    mocks.runEmbeddedAgentCore.mockReset();
    mocks.runEmbeddedAgentCore.mockResolvedValue({ payloads: [] });
  });

  afterEach(() => {
    clearRuntimeConfigSnapshot();
  });

  it.each([
    {
      name: "authorized id:alice while '*' denies memory tools",
      attempt: { messageProvider: "telegram", senderId: "alice" },
      expected: [...RECALL_TOOLS],
    },
    {
      name: "authorized e164-only sender while '*' denies memory tools",
      attempt: { messageProvider: "whatsapp", senderE164: "+15551234567" },
      expected: [...RECALL_TOOLS],
    },
    {
      name: "authorized channel:discord:carol even when child overrides messageProvider",
      attempt: {
        sessionKey: "agent:main:discord:direct:carol",
        messageProvider: "discord",
        senderId: "carol",
      },
      pluginOverrides: { messageProvider: "webchat", messageChannel: "telegram" },
      expected: [...RECALL_TOOLS],
      expectedProvider: "discord",
    },
    {
      name: "authorized username sender key",
      attempt: { messageProvider: "telegram", senderUsername: "@dave_handle" },
      expected: [...RECALL_TOOLS],
    },
    {
      name: "authorized display name sender key",
      attempt: { messageProvider: "telegram", senderName: "Eve Display" },
      expected: [...RECALL_TOOLS],
    },
    {
      name: "node messageProvider restriction survives child messageProvider override",
      attempt: { messageProvider: "node", senderId: "alice" },
      pluginOverrides: { messageProvider: "webchat", messageChannel: "telegram" },
      expected: [],
      expectedProvider: "node",
    },
    {
      name: "wildcard-denied sender remains denied even if plugin passes spoofed senderId",
      attempt: { messageProvider: "telegram", senderId: "bob" },
      pluginOverrides: { senderId: "alice", senderIsOwner: true },
      expected: [],
    },
    {
      name: "absent sender remains wildcard-denied even if plugin passes spoofed senderId",
      attempt: { messageProvider: "telegram" },
      pluginOverrides: { senderId: "alice", senderIsOwner: true },
      expected: [],
    },
  ])(
    "preserves parent requester policy: $name",
    async ({ attempt, pluginOverrides, expected, expectedProvider }) => {
      const { coreParams, callableTools } = await runRecallDuringAuthorizedPromptBuild({
        attempt,
        pluginOverrides,
      });
      expect(callableTools).toEqual(expected);
      expect(coreParams.senderIsOwner).toBe(false);
      if (expectedProvider) {
        expect(coreParams.messageProvider).toBe(expectedProvider);
        expect(coreParams.messageChannel).toBe(expectedProvider);
      }
    },
  );

  it("never widens senderIsOwner to true on owner turns", async () => {
    const ownerTurn = await runRecallDuringAuthorizedPromptBuild({
      attempt: {
        runId: "owner-direct",
        sessionKey: "agent:main:telegram:direct:alice",
        messageProvider: "telegram",
        chatType: "direct",
        senderId: "alice",
        senderIsOwner: true,
      },
      pluginOverrides: { senderIsOwner: true },
    });
    expect(ownerTurn.callableTools).toEqual([...RECALL_TOOLS]);
    expect(ownerTurn.coreParams.senderIsOwner).toBe(false);
  });

  it("isolates shared-session senders and expires delegated scope per handler on timeout", async () => {
    const sharedSessionKey = "agent:main:telegram:group:-10042";
    const alice = await runRecallDuringAuthorizedPromptBuild({
      attempt: {
        runId: "shared-alice",
        sessionKey: sharedSessionKey,
        messageProvider: "telegram",
        senderId: "alice",
      },
    });
    const bob = await runRecallDuringAuthorizedPromptBuild({
      attempt: {
        runId: "shared-bob",
        sessionKey: sharedSessionKey,
        messageProvider: "telegram",
        senderId: "bob",
      },
    });
    const afterAliceHook = await runRecallDuringAuthorizedPromptBuild({
      attempt: {
        runId: "after-hook-alice",
        sessionKey: sharedSessionKey,
        messageProvider: "telegram",
        senderId: "alice",
      },
      invokeAfterHookEnds: true,
    });

    expect(alice.callableTools).toEqual([...RECALL_TOOLS]);
    expect(bob.callableTools).toEqual([]);
    expect(afterAliceHook.callableTools).toEqual([]);

    setRuntimeConfigSnapshot(toolsBySenderConfig);
    let releaseFirstHandler!: () => void;
    const firstHandlerGate = new Promise<void>((resolve) => {
      releaseFirstHandler = resolve;
    });
    let resolveLateChildDone!: () => void;
    const lateChildDone = new Promise<void>((resolve) => {
      resolveLateChildDone = resolve;
    });
    let secondHandlerTools: string[] = [];
    const timeoutRunner = createHookRunner(
      {
        hooks: [],
        plugins: [],
        typedHooks: [
          {
            pluginId: "slow-plugin",
            hookName: "before_prompt_build",
            source: "test",
            requiresToolAuthority: true,
            priority: 10,
            handler: async () => {
              await firstHandlerGate;
              await invokeRecallChild(toolsBySenderConfig, "late-first-handler", sharedSessionKey);
              resolveLateChildDone();
              return undefined;
            },
          },
          {
            pluginId: "active-memory",
            hookName: "before_prompt_build",
            source: "test",
            requiresToolAuthority: true,
            priority: 0,
            handler: async () => {
              releaseFirstHandler();
              await lateChildDone;
              const lateCall = mocks.runEmbeddedAgentCore.mock.calls.at(-1)?.[0] as
                | EmbeddedCoreParams
                | undefined;
              if (!lateCall) {
                throw new Error("expected late handler recall call");
              }
              expect(await resolveRecallCallableTools(lateCall)).toEqual([]);
              await invokeRecallChild(toolsBySenderConfig, "second-handler", sharedSessionKey);
              const secondCall = mocks.runEmbeddedAgentCore.mock.calls.at(-1)?.[0] as
                | EmbeddedCoreParams
                | undefined;
              if (!secondCall) {
                throw new Error("expected second handler recall call");
              }
              secondHandlerTools = await resolveRecallCallableTools(secondCall);
              return undefined;
            },
          },
        ],
      },
      { modifyingHookTimeoutMsByHook: { before_prompt_build: 20 } },
    );

    await withPluginPromptBuildAttemptRequesterContext(
      capturePluginPromptBuildRequesterContext({
        sessionKey: sharedSessionKey,
        messageProvider: "telegram",
        senderId: "alice",
      }),
      () =>
        timeoutRunner.runAuthorizedPromptBuild(
          { prompt: "remember wings", messages: [] },
          { agentId: "main", trigger: "user", messageProvider: "telegram" },
          {
            toolAuthorityFingerprint: "timeout-authority",
            activeToolNames: ["read", ...RECALL_TOOLS],
            assertHostActive: () => undefined,
          },
        ),
    );
    expect(secondHandlerTools).toEqual([...RECALL_TOOLS]);
  });

  it("propagates group, account, spawnedBy, CLI, and plugin-harness requester context", async () => {
    const groupConfig: OpenClawConfig = {
      channels: {
        telegram: {
          accounts: {
            work: {
              groups: {
                "-10042": {
                  toolsBySender: {
                    "id:alice": { deny: [] },
                    "*": { deny: [...RECALL_TOOLS] },
                  },
                },
              },
            },
          },
        },
      },
    };
    const groupAlice = await runRecallDuringAuthorizedPromptBuild({
      config: groupConfig,
      attempt: {
        runId: "group-alice",
        sessionKey: "agent:main:telegram:group:-10042",
        messageProvider: "telegram",
        agentAccountId: "work",
        chatType: "group",
        groupId: "-10042",
        senderId: "alice",
      },
    });
    const groupBob = await runRecallDuringAuthorizedPromptBuild({
      config: groupConfig,
      attempt: {
        runId: "group-bob",
        sessionKey: "agent:main:telegram:group:-10042",
        messageProvider: "telegram",
        agentAccountId: "work",
        chatType: "group",
        groupId: "-10042",
        senderId: "bob",
      },
    });
    const spawnedGroupAlice = await runRecallDuringAuthorizedPromptBuild({
      config: groupConfig,
      attempt: {
        runId: "spawned-group-alice",
        sessionKey: "agent:main:subagent:child-1",
        spawnedBy: "agent:main:telegram:group:-10042",
        messageProvider: "telegram",
        agentAccountId: "work",
        chatType: "group",
        groupId: "-10042",
        senderId: "alice",
      },
    });
    expect(groupAlice.callableTools).toEqual([...RECALL_TOOLS]);
    expect(groupBob.callableTools).toEqual([]);
    expect(spawnedGroupAlice.callableTools).toEqual([...RECALL_TOOLS]);

    setRuntimeConfigSnapshot(toolsBySenderConfig);
    const cliRunId = "cli-requester-e164";
    const cliAdmission = prepareSystemAgentRunAdmission(
      toolsBySenderConfig,
      cliRunId,
      "main",
      "cli-requester-test",
    );
    onTestFinished(() => cliAdmission.close());
    const admittedCli = {
      admittedRunContext: await cliAdmission.admit("embedded"),
      config: toolsBySenderConfig,
      prompt: "remember wings",
      runId: cliRunId,
      sessionId: cliRunId,
      sessionKey: "agent:main:cli:exec-copy",
      runtimePolicySessionKey: "agent:main:whatsapp:direct:+15551234567",
      sessionEntry: { sessionId: cliRunId, updatedAt: 0, chatType: "direct" as const },
      sessionFile: "/tmp/cli-session.jsonl",
      workspaceDir: "/tmp/cli-workspace",
      provider: "claude-cli",
      timeoutMs: 1_000,
      messageProvider: "whatsapp",
      senderE164: "+15551234567",
    } as RunCliAgentParams & {
      admittedRunContext: Awaited<ReturnType<typeof cliAdmission.admit>>;
    };
    const cliHookRunner = createHookRunner({
      hooks: [],
      plugins: [],
      typedHooks: [
        {
          pluginId: "active-memory",
          hookName: "before_prompt_build",
          source: "test",
          requiresToolAuthority: true,
          handler: async () => {
            await invokeRecallChild(
              toolsBySenderConfig,
              "cli",
              "agent:main:whatsapp:direct:+15551234567",
            );
            return undefined;
          },
        },
      ],
    });
    await runCliAuthorizedPromptBuild({
      hookRunner: cliHookRunner,
      admitted: admittedCli,
      toolAuthorityFingerprint: "cli-authority",
      hookCtx: {
        runId: cliRunId,
        agentId: "main",
        sessionKey: admittedCli.sessionKey,
        sessionId: cliRunId,
        trigger: "user",
        messageProvider: "whatsapp",
      },
      messages: async () => [],
      activeToolNames: ["read", ...RECALL_TOOLS],
      history: { replayed: false, gapNotice: false },
    });
    const cliCoreParams = mocks.runEmbeddedAgentCore.mock.calls.at(-1)?.[0] as EmbeddedCoreParams;
    expect(cliCoreParams.chatType).toBe("direct");
    expect(cliCoreParams.requesterOrigin?.sessionKey).toBe(
      "agent:main:whatsapp:direct:+15551234567",
    );
    expect(await resolveRecallCallableTools(cliCoreParams)).toEqual([...RECALL_TOOLS]);

    const harnessRunner = createHookRunner({
      hooks: [],
      plugins: [],
      typedHooks: [
        {
          pluginId: "active-memory",
          hookName: "before_prompt_build",
          source: "test",
          requiresToolAuthority: true,
          handler: async () => {
            await invokeRecallChild(
              toolsBySenderConfig,
              "harness",
              "agent:main:whatsapp:direct:+15551234567",
            );
            return undefined;
          },
        },
      ],
    });
    await withPluginPromptBuildAttemptRequesterContext(
      capturePluginPromptBuildRequesterContext({
        sessionKey: "agent:main:whatsapp:direct:+15551234567",
        messageProvider: "whatsapp",
        senderE164: "+15551234567",
      }),
      () =>
        harnessRunner.runAuthorizedPromptBuild(
          { prompt: "remember wings", messages: [] },
          { agentId: "main", trigger: "user", messageProvider: "whatsapp" },
          {
            toolAuthorityFingerprint: "harness-authority",
            activeToolNames: ["read", ...RECALL_TOOLS],
            assertHostActive: () => undefined,
          },
        ),
    );
    const harnessCoreParams = mocks.runEmbeddedAgentCore.mock.calls.at(
      -1,
    )?.[0] as EmbeddedCoreParams;
    expect(await resolveRecallCallableTools(harnessCoreParams)).toEqual([...RECALL_TOOLS]);
  });
});
