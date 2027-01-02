import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createThrowingTestRuntime } from "../../commands/test-runtime-config-helpers.js";
import {
  setRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  clearRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import * as globalHooks from "../../plugins/hook-runner-global.js";
import { createHookRunnerWithRegistry } from "../../plugins/hooks.test-fixtures.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import * as runtimeConfig from "../agent-runtime-config.js";
import { AgentSelectionRequiredError } from "../agent-scope.js";
import { testing as cliBackendsTesting } from "../cli-backends.test-support.js";
import {
  buildDefaultTestCliBackend,
  wrappedPluginSystemContext,
  createCliRunnerPrepareFixture,
  createTestMcpLoopbackClientGrant,
  createTestMcpLoopbackServer,
  createTestMcpLoopbackServerConfig,
} from "../cli-runner.test-helpers.js";
import { hashCliSessionText } from "../cli-session.js";
import { prepareAgentCommandExecution } from "../command/prepare.js";
import { prepareCandidateModelProfile } from "../model-profile-selection.js";
import { executePreparedCliRun } from "./execute.js";
import {
  createManagedRun,
  createSuccessfulProcessExit,
  supervisorSpawnMock,
} from "./execute.test-support.js";
import { createCliMcpTool } from "./prepare-mcp.test-support.js";
import { prepareCliRunContext } from "./prepare.js";
import {
  resetCliRunnerPrepareTestDeps,
  setCliRunnerPrepareTestDeps,
} from "./prepare.test-support.js";
import type { PreparedCliRunContext, RunCliAgentParams } from "./types.js";

function nativeBinding(context: PreparedCliRunContext) {
  return {
    sessionId: "native-cli-session",
    extraSystemPromptHash: context.extraSystemPromptHash,
    messageToolPolicyHash: context.messageToolPolicyHash,
    promptToolNamesHash: context.promptToolNamesHash,
    cwdHash: context.cwdHash,
    mcpConfigHash: context.preparedBackend.mcpConfigHash,
    mcpResumeHash: context.preparedBackend.mcpResumeHash,
  };
}

describe("direct CLI command continuity", () => {
  let cli: ReturnType<typeof createCliRunnerPrepareFixture>;

  beforeEach(() => {
    cliBackendsTesting.setDepsForTest({
      resolvePluginSetupCliBackend: () => undefined,
      resolveRuntimeCliBackends: () => [buildDefaultTestCliBackend()],
    });
    setCliRunnerPrepareTestDeps({
      isWorkspaceBootstrapPending: async () => false,
      resolveBootstrapContextForRun: async () => ({ bootstrapFiles: [], contextFiles: [] }),
      resolveOpenClawReferencePaths: async () => ({ docsPath: null, sourcePath: null }),
      prepareClaudeCliSkillsPlugin: async () => ({ args: [], cleanup: async () => {} }),
      loadManifestModelCatalog: () => [],
    });
    cli = createCliRunnerPrepareFixture((params) =>
      prepareCliRunContext({ skillsSnapshot: { prompt: "", skills: [] }, ...params }),
    );
  });

  afterEach(async () => {
    await cli.cleanup();
    resetCliRunnerPrepareTestDeps();
    cliBackendsTesting.resetDepsForTest();
    vi.restoreAllMocks();
  });

  it.each([
    { name: "configured fixed-store owner", owner: "ops", agentId: undefined, error: false },
    { name: "conflicting explicit agent", owner: "ops", agentId: "research", error: true },
    { name: "retired fixed-store owner", owner: "retired", agentId: undefined, error: true },
  ])("resolves bare command session keys: $name", async ({ owner, agentId, error }) => {
    const { dir } = cli.session;
    const config: OpenClawConfig = {
      session: { store: path.join(dir, "shared.sqlite") },
      agents: {
        ownership: "explicit",
        defaults: {
          workspace: dir,
          model: { primary: "anthropic/claude-sonnet-4-6" },
          sessionStore: { agentId: owner },
        },
        entries: { ops: {}, research: {} },
      },
      plugins: { enabled: false },
      messages: { visibleReplies: "automatic" },
    };
    vi.spyOn(runtimeConfig, "resolveAgentRuntimeConfig").mockResolvedValue(config);
    let prepared: Awaited<ReturnType<typeof prepareAgentCommandExecution>> | undefined;
    try {
      const preparation = prepareAgentCommandExecution(
        { message: "Explain the incident", sessionKey: "incident-42", agentId },
        createThrowingTestRuntime(),
      );
      if (error) {
        await expect(preparation).rejects.toBeInstanceOf(AgentSelectionRequiredError);
      } else {
        prepared = await preparation;
        expect(prepared.sessionKey).toBe("agent:ops:incident-42");
        expect(prepared.sessionAgentId).toBe("ops");
      }
    } finally {
      await prepared?.runLease?.release();
      await cleanupSessionStateForTest({ stateDir: dir });
    }
  });

  it.each(["new", "published", "published-explicit-false"] as const)(
    "preserves CLI continuity through completion for %s requesters",
    async (sessionState) => {
      const { dir, sessionTarget: fixtureTarget } = cli.session;
      const sessionKey = "agent:main:cli-announce";
      const target = { storePath: fixtureTarget.storePath, sessionKey };
      const config: OpenClawConfig = {
        agents: {
          defaults: { workspace: dir, model: { primary: "anthropic/claude-sonnet-4-6" } },
        },
        session: { store: target.storePath },
        plugins: { enabled: false },
        messages: { visibleReplies: "automatic" },
      };
      vi.spyOn(runtimeConfig, "resolveAgentRuntimeConfig").mockResolvedValue(config);
      if (sessionState !== "new") {
        await replaceSessionEntry(target, {
          sessionId: "requester-session",
          updatedAt: Date.now(),
        });
      }
      const isPublished = sessionState.startsWith("published");
      let publishedBinding: ReturnType<typeof nativeBinding> | undefined;
      if (isPublished) {
        const previous = await cli.prepare({
          sessionId: "requester-session",
          sessionKey,
          sessionTarget: { ...target, agentId: "main", sessionId: "requester-session" },
          workspaceDir: dir,
          config,
          ...(sessionState === "published-explicit-false"
            ? { requireExplicitMessageTarget: false }
            : {}),
        });
        try {
          expect(previous.messageToolPolicyHash).toBe(
            sessionState === "published-explicit-false"
              ? "92a8de91722cbb4fe1a7fd6892245e359c339d96cafe8db3a08738ffda913d71"
              : undefined,
          );
          publishedBinding = nativeBinding(previous);
          await replaceSessionEntry(target, {
            sessionId: "requester-session",
            updatedAt: Date.now(),
            cliSessionBindings: { "test-cli": publishedBinding },
          });
        } finally {
          await previous.preparedBackend.cleanup?.();
        }
      }
      const runtime = createThrowingTestRuntime();
      const ordinary = await prepareAgentCommandExecution(
        { message: "start child work", sessionKey },
        runtime,
      );
      expect(ordinary.sessionEntry === undefined).toBe(sessionState === "new");
      expect(ordinary.opts.sourceReplyDeliveryMode).toBeUndefined();
      const sessionTarget = {
        ...target,
        agentId: ordinary.sessionAgentId,
        sessionId: ordinary.sessionId,
      };
      const first = await cli.prepare({
        ...ordinary.opts,
        sessionId: ordinary.sessionId,
        sessionTarget,
        workspaceDir: ordinary.workspaceDir,
        config,
        cliSessionBinding: publishedBinding,
      });
      const binding = nativeBinding(first);
      try {
        if (isPublished) {
          expect(first.reusableCliSession).toEqual({
            mode: "reuse",
            sessionId: "native-cli-session",
          });
          expect(first.messageToolPolicyHash).toBe(
            "3ae4a9801e78dd74aa01b3ccad9fb6ab5628c39000b88276f651ed7fb9bdb555",
          );
        }
      } finally {
        await first.preparedBackend.cleanup?.();
      }
      await replaceSessionEntry(target, {
        sessionId: ordinary.sessionId,
        updatedAt: Date.now(),
        cliSessionBindings: { "test-cli": binding },
      });
      const completion = await prepareAgentCommandExecution(
        {
          message: "child completed",
          sessionKey,
          sourceReplyDeliveryMode: "message_tool_only",
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey: "agent:main:subagent:child",
            sourceTool: "subagent_announce",
          },
        },
        runtime,
      );
      expect(completion.opts.sourceReplyDeliveryMode).toBe("message_tool_only");
      const resumed = await cli.prepare({
        ...completion.opts,
        sessionId: ordinary.sessionId,
        sessionTarget,
        workspaceDir: ordinary.workspaceDir,
        config,
        cliSessionBinding: binding,
      });
      try {
        expect(resumed.reusableCliSession).toEqual({
          mode: "reuse",
          sessionId: "native-cli-session",
        });
      } finally {
        await resumed.preparedBackend.cleanup?.();
      }
    },
  );

  function captureResumes(systemPromptWhen: "first" | "always" | "never" = "first") {
    const backend = buildDefaultTestCliBackend({ systemPromptWhen });
    cliBackendsTesting.setDepsForTest({
      resolvePluginSetupCliBackend: () => undefined,
      resolveRuntimeCliBackends: () => [
        {
          ...backend,
          config: { ...backend.config, resumeArgs: ["--resume", "{sessionId}"] },
        },
      ],
    });
    const commands: string[][] = [];
    supervisorSpawnMock.mockReset();
    supervisorSpawnMock.mockImplementation(async (spawn) => {
      if (spawn.mode !== "child") {
        throw new Error("expected CLI child");
      }
      commands.push([...spawn.argv]);
      spawn.onStdout?.("ok");
      return createManagedRun({ ...createSuccessfulProcessExit(), stdout: "ok" });
    });
    return commands;
  }
  const runTurn = async (
    binding?: ReturnType<typeof nativeBinding>,
    overrides: Partial<RunCliAgentParams> = {},
  ) => {
    const context = await cli.prepare({
      sessionKey: cli.session.sessionTarget.sessionKey,
      trigger: "user",
      cliSessionBinding: binding,
      ...overrides,
    });
    try {
      const reuse = context.reusableCliSession;
      await executePreparedCliRun(
        context,
        reuse.mode === "reuse" || reuse.mode === "reuse-with-drift" ? reuse.sessionId : undefined,
      );
      return { binding: nativeBinding(context), mode: reuse.mode, system: context.systemPrompt };
    } finally {
      await context.preparedBackend.cleanup?.();
    }
  };

  it("refreshes first-only CLI instructions when a hook changes its system rules", async () => {
    const commands = captureResumes();
    const previous = getRuntimeConfigSnapshot();
    setRuntimeConfigSnapshot({});
    onTestFinished(() => {
      if (previous) {
        setRuntimeConfigSnapshot(previous);
      } else {
        clearRuntimeConfigSnapshot();
      }
    });
    const rules = {
      systemPrompt: "Policy A",
      prependSystemContext: "Before",
      appendSystemContext: "After",
      prependContext: "ordinary turn",
    };
    const { runner } = createHookRunnerWithRegistry([
      { hookName: "before_prompt_build", handler: () => ({ ...rules }) },
    ]);
    vi.spyOn(globalHooks, "getGlobalHookRunner").mockReturnValue(runner);
    let binding: ReturnType<typeof nativeBinding> | undefined;
    let personality = "friendly";
    let extraSystemPrompt = "Caller A";
    const turn = async (changes: Partial<typeof rules> = {}) => {
      Object.assign(rules, changes);
      binding = (
        await runTurn(binding, {
          extraSystemPrompt,
          model: "gpt-5",
          modelProvider: "openai",
          config: {
            agents: { defaults: { modelProfile: "auto" } },
            plugins: { entries: { openai: { config: { personality } } } },
          },
        })
      ).binding;
      const argv = commands.at(-1)!;
      const index = argv.indexOf("--system-prompt");
      return index === -1 ? undefined : argv[index + 1];
    };
    const expected = () =>
      [
        wrappedPluginSystemContext(rules.prependSystemContext),
        rules.systemPrompt.trim(),
        wrappedPluginSystemContext(rules.appendSystemContext),
      ].join("\n\n");
    expect(await turn()).toContain(expected());
    expect(
      await turn({ prependContext: "other turn", systemPrompt: " Policy A " }),
    ).toBeUndefined();
    personality = "off";
    expect(await turn()).toBeUndefined();
    extraSystemPrompt = "Caller B";
    expect(await turn()).toBeUndefined();
    expect(await turn({ systemPrompt: "Policy B" })).toContain(expected());
    expect(await turn({ prependSystemContext: "New before" })).toContain(expected());
    expect(await turn({ appendSystemContext: "New after" })).toContain(expected());
    const restored = await turn({
      systemPrompt: "",
      prependSystemContext: "",
      appendSystemContext: "",
    });
    expect(restored).toBeTruthy();
    expect(restored).not.toContain("Policy B");
    expect(restored).toContain("Caller B");
    expect(restored).not.toContain("Caller A");
    expect(restored).toContain("<persona_latch>");
    expect(restored).not.toContain("Warm, collaborative, quietly supportive teammate.");
    expect(await turn()).toBeUndefined();
    expect(
      commands
        .slice(1)
        .every((argv) => argv.includes("--resume") && argv.includes("native-cli-session")),
    ).toBe(true);
  });

  it("keeps a never-send session when only a bootstrap warning changes", async () => {
    const commands = captureResumes("never");
    const pathName = path.join(cli.session.dir, "AGENTS.md");
    let injected = "policy ".repeat(100);
    setCliRunnerPrepareTestDeps({
      resolveBootstrapContextForRun: async () => ({
        bootstrapFiles: [
          { name: "AGENTS.md", path: pathName, content: "policy ".repeat(100), missing: false },
        ],
        contextFiles: [{ path: pathName, content: injected }],
      }),
    });
    const initial = await runTurn();
    injected = "policy ".repeat(10);
    const truncated = await runTurn(initial.binding);
    injected = "policy ".repeat(100);
    const restored = await runTurn(truncated.binding);
    expect(truncated.system).toContain("[Bootstrap truncation warning]");
    expect(restored.system).not.toContain("[Bootstrap truncation warning]");
    expect([truncated.mode, restored.mode]).toEqual(["reuse", "reuse"]);
    expect(commands.slice(1).map((argv) => argv.includes("--resume"))).toEqual([true, true]);
    // v2026.12.13 bound the warning even on never-send backends.
    const published = {
      ...initial.binding,
      extraSystemPromptHash: hashCliSessionText(
        JSON.stringify([initial.binding.extraSystemPromptHash ?? null, "none", true]),
      ),
    };
    const upgraded = await runTurn(published);
    expect(upgraded.mode).toBe("reuse");
    expect((await runTurn(upgraded.binding, { extraSystemPrompt: "changed" })).mode).toBe(
      "invalidate",
    );
    expect(commands.flat()).not.toContain("--system-prompt");
  });

  it("sends a first-only profile again only when the effective prompt changes", async () => {
    const commands = captureResumes();
    let binding: ReturnType<typeof nativeBinding> | undefined;
    const turn = async (modelProfile: string, personality = "friendly") => {
      const context = await cli.prepare({
        model: "gpt-5",
        modelProvider: "openai",
        sessionKey: cli.session.sessionTarget.sessionKey,
        cliSessionBindingFacts: { extraSystemPromptStatic: "stable" },
        cliSessionBinding: binding,
        config: {
          agents: { defaults: { modelProfile } },
          plugins: { enabled: false, entries: { openai: { config: { personality } } } },
        },
      });
      try {
        const reuse = context.reusableCliSession;
        await executePreparedCliRun(
          context,
          reuse.mode === "reuse" || reuse.mode === "reuse-with-drift" ? reuse.sessionId : undefined,
        );
        binding = nativeBinding(context);
        expect(context.systemPromptReport.modelProfile).toMatchObject({
          profileId: modelProfile === "auto" ? "openclaw/gpt-5" : modelProfile,
          selectionSource: modelProfile === "auto" ? "class" : "defaults-explicit",
        });
        return reuse.mode;
      } finally {
        await context.preparedBackend.cleanup?.();
      }
    };
    expect(await turn("auto")).toBe("none");
    expect(await turn("openclaw/gpt-5")).toBe("reuse");
    expect(await turn("openclaw/gpt-5", "off")).toBe("reuse-with-drift");
    expect(await turn("openclaw/base")).toBe("reuse-with-drift");
    expect(await turn("openclaw/base")).toBe("reuse");
    expect(await turn("auto")).toBe("reuse-with-drift");
    const prompts = commands.map((argv) => {
      const index = argv.indexOf("--system-prompt");
      return index === -1 ? undefined : argv[index + 1];
    });
    expect(commands.map((argv) => argv.includes("--resume"))).toEqual([
      false,
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(prompts[0]?.split("<persona_latch>")).toHaveLength(2);
    expect(prompts[0]).toContain("Warm, collaborative, quietly supportive teammate.");
    expect(prompts[1]).toBeUndefined();
    expect(prompts[2]?.split("<persona_latch>")).toHaveLength(2);
    expect(prompts[2]).not.toContain("Warm, collaborative, quietly supportive teammate.");
    expect(prompts[3]).toBeTruthy();
    expect(prompts[3]).not.toContain("<persona_latch>");
    expect(prompts[4]).toBeUndefined();
    expect(prompts[5]?.split("<persona_latch>")).toHaveLength(2);
  });

  it("revalidates a deferred or embedded selection at the actual CLI before launching", async () => {
    supervisorSpawnMock.mockReset();
    const config = { agents: { defaults: { modelProfile: "openclaw/openai-gpt-5" } } };
    const preparedModelProfile = prepareCandidateModelProfile({
      config,
      provider: "openai",
      modelId: "gpt-5.4",
      runtime: "embedded",
    });
    for (const previous of [preparedModelProfile, undefined]) {
      await expect(
        cli.prepare({
          config,
          model: "claude-opus-4-8",
          modelProvider: "anthropic",
          preparedModelProfile: previous,
        }),
      ).rejects.toThrow("Explicit profile does not apply");
    }
    expect(supervisorSpawnMock).not.toHaveBeenCalled();
    expect(preparedModelProfile.modelProfile.resolved.context.runtime).toBe("embedded");
  });

  it.each([
    { name: "ordinary turn", expected: "automatic" },
    { name: "private WebChat wake", privateExecWake: "unmarked" as const, expected: "local" },
    {
      name: "marked exec report pending final route checks",
      execCompletion: true as const,
      finalAnswerOnly: true,
      messageChannel: "discord",
      currentChannelId: "channel:123",
      expected: "conditional",
    },
    {
      name: "withheld exec report",
      privateExecWake: "withheld" as const,
      messageChannel: "telegram",
      currentChannelId: "telegram:123",
      expected: "withheld",
    },
    {
      name: "private exec wake",
      privateExecWake: "unmarked" as const,
      messageChannel: "telegram",
      currentChannelId: "telegram:123",
      expected: "message-tool",
    },
    { name: "private completion", privateCompletion: true as const },
    {
      name: "routed message-tool-only private completion",
      privateCompletion: true as const,
      sourceReplyDeliveryMode: "message_tool_only" as const,
      messageChannel: "telegram",
      currentChannelId: "telegram:123",
      expected: "message-tool",
    },
  ])(
    "sends only reply guidance that matches the turn's delivery: $name",
    async ({ name: _name, expected, ...turn }) => {
      setCliRunnerPrepareTestDeps({
        getActiveMcpLoopbackRuntime: () => ({ port: 31783, ownerToken: "loopback-owner-token" }),
        ensureMcpLoopbackServer: createTestMcpLoopbackServer,
        createMcpLoopbackServerConfig: createTestMcpLoopbackServerConfig,
        mintMcpLoopbackClientGrant: createTestMcpLoopbackClientGrant,
        bindMcpLoopbackClientGrantAdmission: () => true,
        revokeMcpLoopbackClientGrant: () => true,
        revokeMintedMcpLoopbackClientGrant: () => true,
        resolveMcpLoopbackScopedTools: () => ({
          agentId: "main",
          tools: [createCliMcpTool("message", "Message", "Send a message")],
        }),
      });
      cliBackendsTesting.setDepsForTest({
        resolvePluginSetupCliBackend: () => undefined,
        resolveRuntimeCliBackends: () => [buildDefaultTestCliBackend({ bundleMcp: true })],
      });
      const context = await cli.prepare({
        config: {},
        sessionKey: "agent:main:dashboard:parent",
        prompt: "child follow-up finished",
        messageChannel: "webchat",
        sourceReplyDeliveryMode: "automatic",
        cliSessionBindingFacts: { sourceReplyDeliveryMode: "automatic" },
        ...turn,
      });
      try {
        const prompt = context.params.prompt;
        expect(prompt).toContain("child follow-up finished");
        if (expected === "local") {
          expect(prompt).toContain("Final text stays private");
          expect(prompt).toContain("without `target` posts to this session's chat");
          expect(prompt).not.toContain("target required this turn");
        }
        if (expected === "conditional") {
          expect(prompt).toContain(
            "only if the original conversation and account are still eligible",
          );
          expect(prompt).toContain("skips the channel send");
          expect(prompt).toContain("can remain visible in the session");
          expect(prompt).not.toContain("Otherwise it stays private");
          expect(prompt).toContain("Do not send it separately");
        }
        if (expected === "withheld") {
          expect(prompt).toContain("Do not send this result");
          expect(prompt).not.toContain("message(action=send)");
        }
        expect(prompt.includes("OpenClaw delivers your final response automatically")).toBe(
          expected === "automatic",
        );
        expect(prompt.includes("Visible source replies are not automatically delivered")).toBe(
          expected === "message-tool",
        );
      } finally {
        await context.preparedBackend.cleanup?.();
      }
    },
  );

  it("reuses automatic CLI bindings across new inbound messages", async () => {
    const stableMode = "automatic";
    const staticPrompt = "group:telegram:group:automatic";
    const { dir } = cli.session;
    const getActiveMcpLoopbackRuntime = vi.fn(() => ({
      port: 31783,
      ownerToken: "loopback-owner-token",
    }));
    const resolveMcpLoopbackScopedTools = vi.fn(() => ({
      agentId: "main",
      tools: [createCliMcpTool("message", "Message", "Send a message")],
    }));
    setCliRunnerPrepareTestDeps({
      getActiveMcpLoopbackRuntime,
      ensureMcpLoopbackServer: createTestMcpLoopbackServer,
      createMcpLoopbackServerConfig: createTestMcpLoopbackServerConfig,
      mintMcpLoopbackClientGrant: createTestMcpLoopbackClientGrant,
      bindMcpLoopbackClientGrantAdmission: () => true,
      revokeMcpLoopbackClientGrant: () => true,
      revokeMintedMcpLoopbackClientGrant: () => true,
      resolveMcpLoopbackScopedTools,
    });
    const cliSessionBindingFacts = {
      extraSystemPromptStatic: staticPrompt,
      sourceReplyDeliveryMode: stableMode,
    } satisfies NonNullable<RunCliAgentParams["cliSessionBindingFacts"]>;
    cliBackendsTesting.setDepsForTest({
      resolvePluginSetupCliBackend: () => undefined,
      resolveRuntimeCliBackends: () => [buildDefaultTestCliBackend({ bundleMcp: true })],
    });
    const config = {};
    const prepared: PreparedCliRunContext[] = [];
    try {
      const first = await cli.prepare({
        config,
        sessionKey: "main",
        prompt: "first ask",
        messageChannel: "telegram",
        currentChannelId: "123",
        requireExplicitMessageTarget: true,
        extraSystemPrompt: `volatile msg-1\n\n${staticPrompt}`,
        sourceReplyDeliveryMode: "message_tool_only",
        currentMessageId: "msg-1",
        cliSessionBindingFacts,
      });
      prepared.push(first);
      const second = await cli.prepare({
        config,
        sessionKey: "main",
        prompt: "second ask",
        messageChannel: "telegram",
        currentChannelId: "123",
        extraSystemPrompt: `volatile msg-2\n\n${staticPrompt}`,
        sourceReplyDeliveryMode: stableMode,
        currentMessageId: "msg-2",
        cliSessionBindingFacts,
        cliSessionBinding: {
          sessionId: "cli-session",
          extraSystemPromptHash: first.extraSystemPromptHash,
          messageToolPolicyHash: first.messageToolPolicyHash,
          promptToolNamesHash: first.promptToolNamesHash,
          cwdHash: hashCliSessionText(dir),
          mcpConfigHash: first.preparedBackend.mcpConfigHash,
          mcpResumeHash: first.preparedBackend.mcpResumeHash,
        },
      });
      prepared.push(second);

      expect(resolveMcpLoopbackScopedTools).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          context: expect.objectContaining({ requireExplicitMessageTarget: true }),
        }),
      );
      expect(resolveMcpLoopbackScopedTools).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          context: expect.objectContaining({ requireExplicitMessageTarget: undefined }),
        }),
      );
      expect(first.extraSystemPromptHash).toBe(hashCliSessionText(staticPrompt));
      expect(first.messageToolPolicyHash).toBeDefined();
      expect(second.extraSystemPromptHash).toBe(first.extraSystemPromptHash);
      expect(second.messageToolPolicyHash).toBe(first.messageToolPolicyHash);
      expect(second.promptToolNamesHash).toBe(first.promptToolNamesHash);

      expect(first.systemPrompt).toContain("Final text normally goes to the source conversation");
      expect(first.systemPrompt).toMatch(/final is private[^\n]*`message\(action=send\)`/i);
      expect(first.params.prompt).toContain(
        "Visible source replies are not automatically delivered for this run.",
      );
      expect(first.params.prompt).toContain(
        "`send`: `target` + `message`; target required this turn.",
      );
      expect(first.params.transcriptPrompt).toBe("first ask");
      expect(second.params.prompt).toContain(
        "OpenClaw delivers your final response automatically.",
      );
      expect(second.params.prompt).not.toContain(
        "Visible source replies are not automatically delivered for this run.",
      );
      expect(second.params.transcriptPrompt).toBe("second ask");

      expect(second.reusableCliSession).toEqual({ mode: "reuse", sessionId: "cli-session" });
    } finally {
      for (const context of prepared) {
        await context.preparedBackend.cleanup?.();
      }
    }
  });
});
