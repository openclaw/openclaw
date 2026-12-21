import path from "node:path";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import type { OpenClawConfig } from "../config/config.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/io.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import { setEmbeddedMode } from "../infra/embedded-mode.js";
import * as logger from "../logger.js";
import type { WidgetPresenter } from "../plugins/plugin-registration.types.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import * as userProfileList from "../state/user-profile-list.native.js";
import type { AdmittedRunOperatorAuthority } from "./admitted-run-context.js";
import { createTestOperatorAuthority } from "./admitted-run-context.test-support.js";
import { finalizeAgentToolAvailability } from "./agent-tool-availability.js";
import { getAgentToolExecutionLocation } from "./agent-tool-metadata.js";
import { createOpenClawCodingTools, createOpenClawCodingToolsInternal } from "./agent-tools.js";
import { buildCliMcpGrantContext } from "./cli-runner/mcp-grant-context.js";
import { createCodeModeTools } from "./code-mode.js";
import { resolveConversationCapabilityProfile } from "./conversation-capability-profile.js";
import {
  createCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapability,
} from "./cron-creator-authority-context.js";
import { prepareAttemptSystemPromptAdditions } from "./embedded-agent-runner/run/attempt-system-prompt-additions.js";
import { createLazyExecTool } from "./lazy-exec-tool.js";
import { createOpenClawTools } from "./openclaw-tools.js";
import { shouldIncludeProgressCardToolForOpenClawTools } from "./openclaw-tools.registration.js";
import {
  resolveSessionlessPrimaryToolSuppressions,
  shouldIncludePrimarySessionToolForOpenClawTools,
} from "./primary-session-tool-policy.js";
import { resolveSandboxToolPolicyForAgent } from "./sandbox/tool-policy.js";
import { withPreparedSessionCapabilityRead } from "./subagents/spawn/subagent-session-store.js";
import { createAgentToolsSandboxContext } from "./test-helpers/agent-tools-sandbox-context.js";
import {
  createOpenClawOnlyToolConstructionPlan,
  createPluginOnlyToolConstructionPlan,
} from "./test-helpers/tool-construction-plan.js";
import { resolveCoreToolFactoryFamily } from "./tool-catalog.js";
import {
  getGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "./tools/gateway-caller-context.js";
import * as inProcessGateway from "./tools/in-process-gateway.js";

vi.mock("./openclaw-plugin-tools.js", () => ({
  resolveOpenClawPluginToolsForOptions: () => [],
}));

const switches = vi.hoisted(() => ({ portals: true, nodes: true }));
vi.mock(import("../infra/gateway-subsystems.js"), async (original) => ({
  ...(await original()),
  gatewaySubsystems: switches,
}));

type CreateOpenClawToolsOptions = NonNullable<Parameters<typeof createOpenClawTools>[0]>;
beforeEach(() => setRuntimeConfigSnapshot({}));
afterEach(() => clearRuntimeConfigSnapshot());

function withDefaultRoster(config: OpenClawConfig | undefined): OpenClawConfig {
  return {
    ...config,
    agents: config?.agents ?? { entries: { main: {} } },
  };
}

function toolNames(tools: ReturnType<typeof createOpenClawTools>): string[] {
  return tools.map((tool) => tool.name);
}

function createFastToolNames(options: CreateOpenClawToolsOptions): string[] {
  return toolNames(
    createTestOpenClawTools({
      disableMessageTool: true,
      disablePluginTools: true,
      wrapBeforeToolCallHook: false,
      ...options,
    }),
  );
}

function createTestOpenClawTools(options: CreateOpenClawToolsOptions) {
  return createOpenClawTools({
    ...options,
    config: withDefaultRoster(options.config),
  });
}

function expectToolNamed(
  tools: ReturnType<typeof createOpenClawTools>,
  name: string,
): ReturnType<typeof createOpenClawTools>[number] {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) {
    throw new Error(`Expected tool ${name} to be registered`);
  }
  return tool;
}

it("keeps top-level tool argument names distinct from the required schema keyword", () => {
  const config: OpenClawConfig = {
    agents: { entries: { main: {} } },
    tools: { swarm: true },
  };
  const directTools = createOpenClawCodingTools({
    config,
    sessionKey: "agent:main:main",
    wrapBeforeToolCallHook: false,
    toolConstructionPlan: {
      includeBaseCodingTools: true,
      includeShellTools: true,
      includeChannelTools: false,
      includeOpenClawTools: true,
      includePluginTools: false,
    },
  });
  const codeModeTools = createCodeModeTools({ config, agentId: "main" });
  expect(toolNames(directTools)).toEqual(expect.arrayContaining(["exec", "agents_wait"]));
  expect(toolNames(codeModeTools)).toEqual(["exec", "wait"]);
  const completionTools = finalizeAgentToolAvailability([createLazyExecTool()]);
  expect(completionTools[0]!.parameters).not.toHaveProperty(["properties", "background"]);
  expect(completionTools[0]!.parameters).not.toHaveProperty(["properties", "yieldMs"]);
  const surfaces = {
    direct: directTools,
    codeMode: codeModeTools,
    completion: completionTools,
  };
  for (const [surface, tools] of Object.entries(surfaces)) {
    for (const tool of tools) {
      expect
        .soft(tool.parameters, `${surface}:${tool.name}`)
        .not.toHaveProperty(["properties", "required"]);
    }
  }
});

it.each([
  ["without", undefined, "this run has no yield owner"],
  ["with", () => {}, undefined],
] as const)(
  "keeps the yield owner's availability through tool assembly (%s onYield)",
  (_label, onYield, reason) => {
    const tools = createOpenClawCodingTools({
      config: withDefaultRoster(undefined),
      sessionKey: "agent:main:main",
      sessionId: "session",
      ...(onYield ? { onYield } : {}),
      toolConstructionPlan: createOpenClawOnlyToolConstructionPlan(),
    });
    expect(getAgentToolExecutionLocation(expectToolNamed(tools, "sessions_yield"))).toEqual(
      reason ? { kind: "gateway", unavailableReason: reason } : { kind: "gateway" },
    );
  },
);

describe("openclaw-tools progress_card gating", () => {
  afterEach(() => {
    setEmbeddedMode(false);
  });

  it.each([false, true])(
    "keeps progress-card policy with the admitted sandbox owner (allowed: %s)",
    async (allowed) => {
      const available = await withPreparedSessionCapabilityRead(() =>
        shouldIncludeProgressCardToolForOpenClawTools({
          config: {
            agents: {
              entries: {
                main: { tools: { deny: allowed ? [] : ["progress_card"] } },
                work: { tools: { deny: allowed ? ["progress_card"] : [] } },
              },
            },
          },
          agentId: "work",
          sandboxAgentId: "main",
          agentSessionKey: "agent:main:policy",
        }),
      );
      expect(available).toBe(allowed);
    },
  );

  it.each([false, true])(
    "gates personal instructions on multiple people (%s) without general filesystem access",
    (multipleProfiles) => {
      const identityCount = vi
        .spyOn(userProfileList, "hasMultipleSessionSharingIdentitiesNative")
        .mockReturnValue(multipleProfiles);
      const tools = createOpenClawCodingTools({
        sessionKey: "agent:main:dashboard:project",
        runSessionKey: "agent:main:dashboard:project",
        cwd: "/project/worktree",
        workspaceDir: "/project/worktree",
        config: {
          agents: { entries: { main: { workspace: "/agent/workspace" } } },
          tools: { allow: ["personal_instructions"], fs: { workspaceOnly: true } },
        },
        disableMessageTool: true,
        wrapBeforeToolCallHook: false,
      });
      expect(toolNames(tools).includes("personal_instructions")).toBe(multipleProfiles);
      expect(toolNames(tools)).not.toContain("write");
      expect(toolNames(tools)).not.toContain("exec");
      expect(resolveCoreToolFactoryFamily("personal_instructions")).toBe("openclaw");
      setEmbeddedMode(true);
      expect(createFastToolNames({ agentSessionKey: "agent:main:main" })).not.toContain(
        "personal_instructions",
      );
      identityCount.mockRestore();
    },
  );

  it("keeps human-question tools on permitted primary sessions", async () => {
    for (const toolName of ["ask_user", "secrets"] as const) {
      const includeTool = (agentSessionKey?: string) =>
        shouldIncludePrimarySessionToolForOpenClawTools(toolName, { agentSessionKey });
      expect(includeTool()).toBe(false);
      expect(includeTool("agent:main:main")).toBe(true);
      expect(includeTool("agent:main:subagent:worker")).toBe(false);
      expect(includeTool("agent:main:acp:worker")).toBe(false);
    }
    expect(
      shouldIncludePrimarySessionToolForOpenClawTools("secrets", {
        agentSessionKey: "agent:main:main",
        pluginToolDenylist: ["secrets"],
      }),
    ).toBe(false);
    for (const [embedded, sessionOptions, available] of [
      [false, { runSessionKey: "agent:main:non-embedded" }, true],
      [true, { agentSessionKey: "agent:main:subagent:worker" }, false],
      [true, { runSessionKey: "agent:main:run" }, true],
    ] as const) {
      setEmbeddedMode(embedded);
      const names = await withPreparedSessionCapabilityRead(() =>
        createFastToolNames({ ...sessionOptions, questionInputMode: "native" }),
      );
      expect(names.includes("ask_user")).toBe(available);
      if (!embedded) {
        expect(names).toContain("secrets");
      }
    }
  });

  it("keeps message tool in embedded message-tool-only completions", () => {
    setEmbeddedMode(true);
    const tools = createTestOpenClawTools({
      agentChannel: "webchat",
      disablePluginTools: true,
      wrapBeforeToolCallHook: false,
      sourceReplyDeliveryMode: "message_tool_only",
    });

    expect(toolNames(tools)).toContain("message");
  });

  it("exposes delegation only to regular unsandboxed gateway agents", () => {
    const regular = createFastToolNames({
      agentSessionKey: "agent:main:main",
    });
    const sandboxed = createFastToolNames({
      agentSessionKey: "agent:main:main",
      sandboxed: true,
    });
    const system = createFastToolNames({
      agentSessionKey: "agent:openclaw:main",
    });
    const oneShotCli = createFastToolNames({
      agentSessionKey: "agent:main:main",
      oneShotCliRun: true,
    });
    setEmbeddedMode(true);
    const embedded = createFastToolNames({
      agentSessionKey: "agent:main:main",
    });

    expect(regular).toContain("openclaw");
    expect(regular).toContain("dashboard");
    expect(sandboxed).not.toContain("openclaw");
    expect(system).not.toContain("openclaw");
    expect(embedded).not.toContain("openclaw");
    for (const headless of [embedded, oneShotCli]) {
      expect(headless).not.toContain("dashboard");
      expect(headless).not.toContain("show_widget");
      expect(headless).not.toContain("screen");
      expect(headless).not.toContain("portal");
    }
  });

  it("registers transcripts for an active local operator with an explicit global opt-out", () => {
    const capability = createCronCreatorAuthorityCapability("run-local", { kind: "local" })!;
    const { defaultTools, disabledTools } = runWithCronCreatorAuthorityCapability(
      capability,
      () => ({
        defaultTools: createFastToolNames({
          runId: "run-local",
        }),
        disabledTools: createFastToolNames({
          config: { transcripts: { enabled: false } } as OpenClawConfig,
          runId: "run-local",
        }),
      }),
    );

    expect(defaultTools).toContain("transcripts");
    expect(disabledTools).not.toContain("transcripts");
  });

  it("lists task suggestions on every session turn and gates them without a gateway sink", async () => {
    const withoutSession = createFastToolNames({
      cwd: "/repo",
      taskSuggestionDeliveryMode: "gateway",
    });
    const withoutSink = createTestOpenClawTools({
      agentSessionKey: "agent:main:main",
      cwd: "/repo",
      disableMessageTool: true,
      disablePluginTools: true,
      wrapBeforeToolCallHook: false,
    });
    const withSink = createFastToolNames({
      agentSessionKey: "agent:main:main",
      cwd: "/repo",
      taskSuggestionDeliveryMode: "gateway",
    });

    expect(withoutSession).not.toContain("suggest_task");
    expect(withoutSession).not.toContain("dismiss_task");
    const suggest = expectToolNamed(withoutSink, "suggest_task");
    expectToolNamed(withoutSink, "dismiss_task");
    const refused = await suggest.execute("no-sink", {});
    expect(refused.details).toMatchObject({ gated: true });
    expect(JSON.stringify(refused.content)).toContain("Put the follow-up in your reply instead.");
    expect(withSink).toEqual(expect.arrayContaining(["suggest_task", "dismiss_task"]));
  });

  it("keeps explicitly allowed message tool in embedded completions", () => {
    setEmbeddedMode(true);
    const fromRuntimeAllowlist = createTestOpenClawTools({
      agentChannel: "webchat",
      disablePluginTools: true,
      pluginToolAllowlist: ["message"],
      wrapBeforeToolCallHook: false,
    });
    const fromGlobalAlsoAllow = createTestOpenClawTools({
      config: { tools: { profile: "minimal", alsoAllow: ["message"] } } as OpenClawConfig,
      agentChannel: "webchat",
      disablePluginTools: true,
      wrapBeforeToolCallHook: false,
    });
    const denied = createTestOpenClawTools({
      agentChannel: "webchat",
      disablePluginTools: true,
      pluginToolAllowlist: ["message"],
      pluginToolDenylist: ["message"],
      wrapBeforeToolCallHook: false,
    });

    expect(toolNames(fromRuntimeAllowlist)).toContain("message");
    expect(toolNames(fromGlobalAlsoAllow)).toContain("message");
    expect(toolNames(denied)).not.toContain("message");
  });

  it("lets an explicit updatePlan false override an allowlist that includes the tool", () => {
    expect(
      shouldIncludeProgressCardToolForOpenClawTools({
        config: { tools: { updatePlan: false, allow: ["update_plan"] } },
      }),
    ).toBe(false);
  });
});

function hasTool(tools: readonly { name: string }[], name: string): boolean {
  return tools.some((tool) => tool.name === name);
}

type ChannelPresenter = Extract<WidgetPresenter, { target: "current_channel" }>;

function widgetPresenter(overrides: Partial<ChannelPresenter> = {}): ChannelPresenter {
  return {
    target: "current_channel",
    description: "Present in the configured Discord channel",
    capabilities: { sourceKinds: ["html"] },
    match: (context) => context.messageChannel === "discord" && context.accountId === "configured",
    availability: async () => ({ ok: true, value: { available: true } }),
    present: async () => {
      throw new Error("present must not run");
    },
    ...overrides,
  };
}

function registerPresenters(...presenters: WidgetPresenter[]) {
  const registry = createEmptyPluginRegistry();
  registry.widgetPresenters.push(
    ...presenters.map((presenter, index) => ({
      pluginId: `fixture-${index}`,
      presenter,
      source: "widget-fixture",
    })),
  );
  setActivePluginRegistry(registry);
}

describe("gateway client capability tool filtering", () => {
  it("exposes one core widget tool for a matching current-channel presenter", async () => {
    const present = vi.fn<ChannelPresenter["present"]>(async () => ({
      ok: true as const,
      value: {
        kind: "message" as const,
        receipt: {
          primaryPlatformMessageId: "discord-message-1",
          platformMessageIds: ["discord-message-1"],
          parts: [],
          sentAt: 1,
        },
      },
    }));
    registerPresenters(widgetPresenter({ present }));

    try {
      const tools = createOpenClawTools({
        agentChannel: "discord",
        agentAccountId: "configured",
        nativeChannelId: "channel-1",
        currentChannelId: "channel:channel-1",
        loopbackDeliveryThreadId: "channel-1",
        agentSessionKey: "agent:main:discord",
      });
      const widgetTools = tools.filter((tool) => tool.name === "show_widget");

      expect(widgetTools).toHaveLength(1);
      expect(widgetTools[0]?.requiredClientCaps).toBeUndefined();
      const result = await widgetTools[0]?.execute("discord-widget", {
        title: "Status",
        widget_code: "<p>ready</p>",
      });
      expect(result?.details).toMatchObject({
        kind: "widget",
        presentation: {
          target: "current_channel",
          receipt: { primaryPlatformMessageId: "discord-message-1" },
        },
      });
      expect(present).toHaveBeenCalledOnce();
      expect(present.mock.calls[0]?.[0].context.deliveryContext?.threadId).toBe("channel-1");
    } finally {
      resetPluginRuntimeStateForTest();
    }
  });

  it("hides current-channel widgets when no presenter matches the trusted run facts", () => {
    registerPresenters(widgetPresenter());

    try {
      expect(
        hasTool(
          createOpenClawTools({ agentChannel: "discord", agentAccountId: "unconfigured" }),
          "show_widget",
        ),
      ).toBe(false);
      expect(hasTool(createOpenClawTools({ agentChannel: "slack" }), "show_widget")).toBe(false);
    } finally {
      resetPluginRuntimeStateForTest();
    }
  });

  it("fails closed when current-channel presenter matching is ambiguous", () => {
    const match: WidgetPresenter["match"] = (context) => context.messageChannel === "discord";
    registerPresenters(widgetPresenter({ match }), widgetPresenter({ match }));

    try {
      expect(hasTool(createOpenClawTools({ agentChannel: "discord" }), "show_widget")).toBe(false);
    } finally {
      resetPluginRuntimeStateForTest();
    }
  });

  it("retains the requesting browser through coding tool assembly", async () => {
    const gatewayUiCommandTarget = { connId: "requester-tab", profileId: "requester" };
    const targets: unknown[] = [];
    using _ = vi
      .spyOn(inProcessGateway, "callInProcessGatewayTool")
      .mockImplementation(async () => {
        targets.push(getGatewayToolCallerIdentity()?.gatewayUiCommandTarget);
        return { ok: true } as never;
      });

    const tools = createOpenClawCodingTools({
      config: withDefaultRoster(undefined),
      sessionKey: "agent:main:main",
      clientCaps: ["ui-commands"],
      gatewayUiCommandTarget,
    });
    await expectToolNamed(tools, "screen").execute("select", {
      action: "navigate",
      sessionKey: "agent:main:other",
    });
    expect(targets).toEqual([gatewayUiCommandTarget]);
  });

  it("exposes GitHub publication only from a prepared session capability", () => {
    expect(hasTool(createOpenClawTools(), "github_publish")).toBe(false);
    expect(hasTool(createOpenClawTools(), "github_identity_status")).toBe(false);
    expect(
      hasTool(createOpenClawTools({ githubPublicationAvailable: false }), "github_publish"),
    ).toBe(true);
    expect(
      hasTool(createOpenClawTools({ githubPublicationAvailable: false }), "github_identity_status"),
    ).toBe(true);
    expect(
      hasTool(createOpenClawTools({ githubPublicationAvailable: true }), "github_publish"),
    ).toBe(true);
  });

  it("offers session_project only for a session admitted in the default workspace", () => {
    const built = (eligible?: boolean, tools?: OpenClawConfig["tools"]) =>
      hasTool(
        createTestOpenClawTools({
          agentSessionKey: "agent:main:main",
          config: { tools },
          sessionProjectMoveEligible: eligible,
        }),
        "session_project",
      );
    expect(built()).toBe(false);
    expect(built(true)).toBe(true);
    expect(built(false, { alsoAllow: ["session_project"] })).toBe(false);
  });

  it("selects the Home schema from the run's routing config", () => {
    setRuntimeConfigSnapshot({ session: { mainKey: "resident" } });
    const allowsMove = (sessionKey: string) => {
      const tools = createTestOpenClawTools({
        agentSessionKey: sessionKey,
        config: { session: { mainKey: "run-home" } },
        sessionProjectMoveEligible: true,
      });
      return Value.Check(expectToolNamed(tools, "session_project").parameters, {
        action: "move",
        projectId: "test-project",
      });
    };
    expect(allowsMove("agent:main:run-home")).toBe(false);
    expect(allowsMove("agent:main:resident")).toBe(true);
  });

  it("refuses session_project at the turn gate unless the sender is owner or an operator was admitted", async () => {
    const sessionProject = (options: {
      senderIsOwner: boolean;
      pluginExecutionAuthority?: AdmittedRunOperatorAuthority;
    }) =>
      expectToolNamed(
        createOpenClawCodingToolsInternal({
          config: withDefaultRoster(undefined),
          sessionKey: "agent:main:dashboard:project",
          sessionProjectMoveEligible: true,
          ...options,
        }),
        "session_project",
      );
    const refused = await sessionProject({ senderIsOwner: false }).execute("guest", {
      action: "list",
    });
    expect(refused.content).toEqual([
      {
        type: "text",
        text: expect.stringContaining(
          "OpenClaw did not run session_project. It needs the Gateway owner's authority",
        ),
      },
    ]);
    for (const options of [
      { senderIsOwner: true },
      {
        senderIsOwner: false,
        pluginExecutionAuthority: createTestOperatorAuthority({
          profileId: "member",
          scopes: ["operator.write"],
        }),
      },
    ]) {
      await expect(sessionProject(options).execute("call", { action: "list" })).rejects.toThrow(
        "session_project requires the current Gateway conversation.",
      );
    }
  });

  describe.each(["embedded", "cli"] as const)("%s project-move tool eligibility", (runtime) => {
    const workspaceDir = path.resolve("project-move-default");
    const alternateDir = path.resolve("project-move-alternate");
    const projectDir = path.resolve("project-move-checkout");
    const config: OpenClawConfig = {
      agents: { entries: { main: { workspace: workspaceDir } } },
      tools: { profile: "full", updatePlan: false },
    };
    const session = { sessionId: "project-move-test", updatedAt: 1 };
    const cases: {
      name: string;
      sessionKey: string;
      workspaceDir: string;
      cwd?: string;
      entry: InternalSessionEntry;
      expected: boolean;
    }[] = [
      {
        name: "the default workspace",
        sessionKey: "agent:main:main",
        workspaceDir,
        entry: { ...session, sessionRoot: workspaceDir },
        expected: true,
      },
      {
        name: "a subagent with only a spawned cwd binding",
        sessionKey: "agent:main:subagent:alternate",
        workspaceDir,
        cwd: alternateDir,
        entry: {
          ...session,
          spawnedBy: "agent:main:main",
          spawnedWorkspaceDir: workspaceDir,
          spawnedCwd: alternateDir,
        },
        expected: false,
      },
      {
        name: "a cron child borrowing its parent's project checkout",
        sessionKey: "agent:main:cron:job:run:child",
        workspaceDir: projectDir,
        entry: session,
        expected: false,
      },
      {
        name: "the project-bound parent",
        sessionKey: "agent:main:project-parent",
        workspaceDir: projectDir,
        entry: { ...session, projectId: "project", sessionRoot: projectDir },
        expected: false,
      },
    ];
    it.each(cases)("offers the tool only in $name when eligible", async (scenario) => {
      const run = {
        config,
        agentId: "main",
        sessionId: session.sessionId,
        runId: "project-move-run",
        sessionKey: scenario.sessionKey,
        sessionFile: scenario.sessionKey,
        workspaceDir: scenario.workspaceDir,
        cwd: scenario.cwd,
        entry: scenario.entry,
        sessionEntry: scenario.entry,
        senderIsOwner: true,
        modelId: "synthetic-model",
        provider: "synthetic",
        prompt: "Inspect the tool list without running a model.",
        timeoutMs: 1_000,
      };
      const capability =
        runtime === "embedded"
          ? await prepareAttemptSystemPromptAdditions(run)
          : buildCliMcpGrantContext({
              run,
              config,
              agentId: "main",
              requireExplicitMessageTarget: false,
              modelId: run.modelId,
              modelProvider: run.provider,
            });
      const tools = createTestOpenClawTools({
        config,
        agentSessionKey: scenario.sessionKey,
        workspaceDir: scenario.workspaceDir,
        sessionProjectMoveEligible: capability.sessionProjectMoveEligible,
      });
      expect(hasTool(tools, "session_project")).toBe(scenario.expected);
    });
  });

  it("keeps client-dependent tool definitions stable when the requesting client changes", () => {
    const controlUiCaps = [
      "tool-events",
      "inline-widgets",
      "ui-agent-github-settings",
      "ui-commands",
    ];
    const tuiCaps = ["tool-events", "chat-only-assistant-text"];
    const assemble = (caps: string[]) =>
      createTestOpenClawTools({
        githubPublicationAvailable: false,
        listingClientCaps: caps,
        clientCaps: caps,
        agentSessionKey: "agent:main:switch-client",
      });
    const controlUi = assemble(controlUiCaps);
    const tui = assemble(tuiCaps);

    for (const name of ["show_widget", "screen", "github_identity_status"]) {
      const fromControlUi = expectToolNamed(controlUi, name);
      const fromTui = expectToolNamed(tui, name);
      expect(fromTui.description).toBe(fromControlUi.description);
      expect(fromTui.parameters).toEqual(fromControlUi.parameters);
    }
  });

  it("refuses GitHub reconnect from a Control UI without the settings capability", async () => {
    const olderTools = createOpenClawTools({
      githubPublicationAvailable: false,
      clientCaps: ["ui-commands"],
    });

    await expect(
      expectToolNamed(olderTools, "screen").execute("older", {
        action: "github_identity_settings",
      }),
    ).rejects.toThrow("github_identity_settings is unavailable in this Control UI");
  });

  it("keeps reconnect definitions stable when an internal wake has no requesting client", async () => {
    using _ = vi.spyOn(inProcessGateway, "callInProcessGatewayTool").mockResolvedValue({
      effective: { credentialState: "configured_unavailable", refreshState: "expired" },
    });
    const listingClientCaps = ["ui-commands", "ui-agent-github-settings"];
    const assemble = (clientCaps: string[]) =>
      createTestOpenClawTools({
        githubPublicationAvailable: false,
        listingClientCaps,
        clientCaps,
        agentSessionKey: "agent:main:reconnect",
        wrapBeforeToolCallHook: false,
      });
    const connected = assemble(listingClientCaps);
    const background = assemble([]);
    for (const name of ["screen", "github_identity_status"]) {
      const before = expectToolNamed(connected, name);
      const after = expectToolNamed(background, name);
      expect(after.parameters).toEqual(before.parameters);
      expect(after.description).toBe(before.description);
    }
    expect(
      JSON.stringify(
        await expectToolNamed(connected, "github_identity_status").execute("connected", {}),
      ),
    ).toContain("github_identity_settings");
    expect(
      JSON.stringify(
        await expectToolNamed(background, "github_identity_status").execute("background", {}),
      ),
    ).toContain("Settings → Profile → GitHub accounts");
  });

  it.each([
    {
      name: "screen tool is denied",
      allow: ["github_identity_status"],
      actions: undefined,
      expected: false,
    },
    {
      name: "settings action is denied",
      allow: ["github_identity_status", "screen"],
      actions: { screen: ["navigate"] },
      expected: false,
    },
    {
      name: "settings action remains callable",
      allow: ["github_identity_status", "screen"],
      actions: { screen: ["github_identity_settings"] },
      expected: true,
    },
  ])("uses manual reconnect guidance when $name", ({ allow, actions, expected }) => {
    const tools = createTestOpenClawTools({
      githubPublicationAvailable: false,
      clientCaps: ["ui-commands", "ui-agent-github-settings"],
      config: {
        tools: {
          gatewayPolicy: { allow, ...(actions ? { actions } : {}) },
        },
      },
    });

    const description = expectToolNamed(tools, "github_identity_status").description;
    if (expected) {
      expect(description).toContain("github_identity_settings");
    } else {
      expect(description).not.toContain("github_identity_settings");
    }
  });

  it.each([
    {
      scope: "operator.sessions.write",
      publishing: false,
      deny: false,
      managed: true,
      expected: true,
    },
    {
      scope: "operator.write",
      publishing: false,
      deny: false,
      managed: true,
      expected: true,
    },
    {
      scope: "operator.admin",
      publishing: false,
      deny: false,
      managed: true,
      expected: true,
    },
    {
      scope: "operator.write",
      publishing: false,
      deny: true,
      managed: true,
      expected: false,
    },
    {
      scope: "operator.write",
      publishing: false,
      deny: false,
      managed: false,
      expected: false,
    },
    {
      scope: "operator.sessions.write",
      publishing: true,
      deny: false,
      managed: true,
      expected: true,
    },
    {
      scope: "operator.write",
      publishing: true,
      deny: false,
      managed: true,
      expected: true,
    },
    {
      scope: "operator.admin",
      publishing: true,
      deny: false,
      managed: true,
      expected: true,
    },
  ])(
    "projects PR actions for $scope, publishing=$publishing, deny=$deny, managed=$managed",
    async ({ scope, publishing, deny, managed, expected }) => {
      const cfg = withDefaultRoster(deny ? { tools: { deny: ["github_publish"] } } : {});
      const sessionKey = "agent:main:nonpublishing-parent";
      const additionalInheritedToolNamesRef: string[] = [];
      const tools = await withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey,
          operatorAuthority: createTestOperatorAuthority({
            profileId: "reviewer",
            scopes: [scope],
          }),
        },
        () =>
          createOpenClawCodingToolsInternal({
            config: cfg,
            sessionKey,
            sandbox: createAgentToolsSandboxContext({
              workspaceDir: "/tmp/nonpublishing-parent",
              sessionKey,
              tools: resolveSandboxToolPolicyForAgent(cfg, "main"),
            }),
            githubPublicationAvailable: managed ? publishing : undefined,
            additionalInheritedToolNamesRef,
            senderIsOwner: false,
            wrapBeforeToolCallHook: false,
            toolConstructionPlan: createOpenClawOnlyToolConstructionPlan(),
          }),
      );
      expect(additionalInheritedToolNamesRef.includes("github_publish")).toBe(
        managed && !publishing && !deny,
      );
      if (!expected) {
        expect(hasTool(tools, "github_publish")).toBe(false);
        return;
      }
      expect(tools.filter((tool) => tool.name === "github_publish")).toHaveLength(1);
      const tool = expectToolNamed(tools, "github_publish");
      expect(
        Value.Check(tool.parameters, {
          action: "inspect",
          publishingSessionKey: "agent:main:child",
        }),
      ).toBe(true);
      expect(Value.Check(tool.parameters, { title: "Publish workspace" })).toBe(publishing);
      expect(Value.Check(tool.parameters, { action: "publish" })).toBe(publishing);
      expect(
        Value.Check(tool.parameters, {
          action: "prepare_pr",
          pullRequestUrl: "https://github.com/example/repository/pull/1",
        }),
      ).toBe(false);
      expect(Value.Check(tool.parameters, { action: "refresh_base" })).toBe(false);
      expect(Value.Check(tool.parameters, { action: "edit" })).toBe(publishing);
      expect(Value.Check(tool.parameters, { action: "ready" })).toBe(true);
      expect(
        Value.Check(tool.parameters, { action: "ready", publishingSessionKey: "agent:main:child" }),
      ).toBe(true);
      expect(Value.Check(tool.parameters, { action: "upload_evidence" })).toBe(false);
      if (!publishing) {
        expect(tool.description).toContain("cannot publish its own workspace");
      }
    },
  );

  it.each([
    { name: "default policy", config: {}, available: true, expected: true },
    {
      name: "sandbox deny",
      config: { tools: { sandbox: { tools: { deny: ["github_publish"] } } } },
      available: true,
      expected: false,
    },
    {
      name: "restrictive sandbox allow",
      config: { tools: { sandbox: { tools: { allow: ["read"] } } } },
      available: true,
      expected: false,
    },
    {
      name: "global deny",
      config: { tools: { deny: ["github_publish"] } },
      available: true,
      expected: false,
    },
    {
      name: "restrictive agent allow",
      config: { agents: { entries: { main: { tools: { allow: ["read"] } } } } },
      available: true,
      expected: false,
    },
    { name: "unavailable publication", config: {}, available: false, expected: true },
    { name: "unprepared publication", config: {}, available: undefined, expected: false },
  ] satisfies {
    name: string;
    config: OpenClawConfig;
    available: boolean | undefined;
    expected: boolean;
  }[])("filters sandbox GitHub publication with $name", async ({ config, available, expected }) => {
    const cfg = withDefaultRoster(config);
    const sessionKey = "agent:main:sandbox-publisher";
    const sandbox = createAgentToolsSandboxContext({
      workspaceDir: "/tmp/sandbox-publisher",
      sessionKey,
      tools: resolveSandboxToolPolicyForAgent(cfg, "main"),
    });
    const callers: unknown[] = [];
    using call = vi
      .spyOn(inProcessGateway, "callInProcessGatewayTool")
      .mockImplementation(async () => {
        callers.push(getGatewayToolCallerIdentity()?.sessionKey);
        return { requestId: "publication-1", status: "requested" } as never;
      });

    const tools = createOpenClawCodingTools({
      config: cfg,
      sessionKey,
      sandbox,
      githubPublicationAvailable: available,
      senderIsOwner: false,
      wrapBeforeToolCallHook: false,
      toolConstructionPlan: createOpenClawOnlyToolConstructionPlan(),
    });
    expect(hasTool(tools, "github_publish")).toBe(expected);
    if (expected && available) {
      await expectToolNamed(tools, "github_publish").execute("publish-1", {
        title: "Publish fix",
      });
      expect(call).toHaveBeenCalledWith("sessions.github.publish", {
        sessionKey,
        idempotencyKey: "publish-1",
        title: "Publish fix",
      });
      expect(callers).toEqual([sessionKey]);
    } else {
      expect(call).not.toHaveBeenCalled();
    }
  });

  it.each([
    { portals: true, nodes: true },
    { portals: false, nodes: true },
    { portals: true, nodes: false },
    { portals: false, nodes: false },
  ])(
    "registers independent Gateway tools with portals=$portals and nodes=$nodes",
    ({ portals, nodes }) => {
      Object.assign(switches, { portals, nodes });
      try {
        const names = createFastToolNames({ agentSessionKey: "agent:main:main" });
        expect(names.includes("portal")).toBe(portals);
        expect(names.includes("nodes")).toBe(nodes);
        expect(names.includes("mobile_ui")).toBe(nodes);
        expect(names).toContain("terminal");
      } finally {
        Object.assign(switches, { portals: true, nodes: true });
      }
    },
  );

  it("omits host UI runtime tools for sandboxed agents", () => {
    expect(hasTool(createOpenClawTools({ agentSessionKey: "agent:main:main" }), "terminal")).toBe(
      true,
    );
    expect(hasTool(createOpenClawTools({ agentSessionKey: "agent:main:main" }), "portal")).toBe(
      true,
    );
    expect(
      hasTool(
        createOpenClawTools({ agentSessionKey: "agent:main:main", sandboxed: true }),
        "terminal",
      ),
    ).toBe(false);
    expect(
      hasTool(
        createOpenClawTools({ agentSessionKey: "agent:main:main", sandboxed: true }),
        "portal",
      ),
    ).toBe(false);
  });

  it.each([
    { name: "unset settings", gateway: {}, theme: true, terminal: true },
    {
      name: "Control UI off",
      gateway: { controlUi: { enabled: false } },
      theme: false,
      terminal: true,
    },
    {
      name: "terminal off",
      gateway: { terminal: { enabled: false } },
      theme: true,
      terminal: false,
    },
    {
      name: "both off",
      gateway: { controlUi: { enabled: false }, terminal: { enabled: false } },
      theme: false,
      terminal: false,
    },
  ] satisfies {
    name: string;
    gateway: NonNullable<OpenClawConfig["gateway"]>;
    theme: boolean;
    terminal: boolean;
  }[])(
    "offers theme and terminal by feature setting with $name",
    ({ gateway, theme, terminal }) => {
      const tools = createOpenClawTools({
        agentSessionKey: "agent:main:main",
        config: { gateway },
      });
      expect(hasTool(tools, "theme")).toBe(theme);
      expect(hasTool(tools, "terminal")).toBe(terminal);
    },
  );

  it("does not let tools.allow resurrect a gated tool for a channel run", () => {
    const tools = createOpenClawCodingTools({
      messageProvider: "telegram",
      disableMessageTool: true,
      config: { tools: { allow: ["show_widget"] } },
      toolConstructionPlan: {
        includeBaseCodingTools: false,
        includeShellTools: false,
        includeChannelTools: false,
        includeOpenClawTools: true,
        includePluginTools: true,
      },
    });

    expect(hasTool(tools, "show_widget")).toBe(false);
  });

  it("does not add the core widget tool to plugin-only construction plans", () => {
    const plan = createPluginOnlyToolConstructionPlan();

    expect(
      hasTool(
        createOpenClawCodingTools({ messageProvider: "telegram", toolConstructionPlan: plan }),
        "show_widget",
      ),
    ).toBe(false);
    expect(
      hasTool(
        createOpenClawCodingTools({
          messageProvider: "webchat",
          clientCaps: ["inline-widgets"],
          toolConstructionPlan: plan,
        }),
        "show_widget",
      ),
    ).toBe(false);
    expect(
      hasTool(
        createOpenClawCodingTools({ messageProvider: "webchat", toolConstructionPlan: plan }),
        "progress_card",
      ),
    ).toBe(false);
  });
});

describe("sessionless primary-session tool allowlist warnings", () => {
  it.each([
    {
      name: "sessionless native input",
      params: { questionInputMode: "native" },
      expected: ["ask_user", "secrets"],
    },
    {
      name: "sessionless buttons input",
      params: { questionInputMode: "buttons" },
      expected: ["ask_user", "secrets"],
    },
    {
      name: "non-empty session key",
      params: { agentSessionKey: "agent:main:main", questionInputMode: "native" },
      expected: undefined,
    },
    {
      name: "explicit tool deny",
      params: {
        config: { tools: { deny: ["ask_user"] } },
        pluginToolDenylist: ["secrets"],
        questionInputMode: "native",
      },
      expected: undefined,
    },
    {
      name: "channel without question input",
      params: { questionInputMode: "none" },
      expected: ["secrets"],
    },
    {
      name: "client without question input",
      params: {
        questionInputMode: "native",
        clientCaps: [GATEWAY_CLIENT_CAPS.NO_QUESTION_INPUT],
      },
      expected: ["secrets"],
    },
    {
      name: "node message provider",
      params: { questionInputMode: "native", messageProvider: "node" },
      expected: undefined,
    },
  ] satisfies {
    name: string;
    params: Parameters<typeof resolveSessionlessPrimaryToolSuppressions>[0];
    expected: ReturnType<typeof resolveSessionlessPrimaryToolSuppressions>;
  }[])("computes warning suppressions for $name", ({ params, expected }) => {
    expect(resolveSessionlessPrimaryToolSuppressions(params)).toEqual(expected);
  });

  it("suppresses sessionless primary-tool allowlist warnings without hiding real warning cases", () => {
    const warnSpy = vi.spyOn(logger, "logWarn").mockImplementation(() => {});
    const unknownWarnings = () =>
      warnSpy.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.includes("allowlist contains unknown entries"));
    const assemble = (options: Parameters<typeof createOpenClawCodingTools>[0]) =>
      createOpenClawCodingTools({
        disableMessageTool: true,
        wrapBeforeToolCallHook: false,
        toolConstructionPlan: {
          includeBaseCodingTools: true,
          includeShellTools: true,
          includeChannelTools: false,
          includeOpenClawTools: true,
          includePluginTools: false,
        },
        ...options,
      });

    try {
      const doctorConfig: OpenClawConfig = {
        agents: { entries: { main: { tools: { allow: ["ask_user", "secrets", "read"] } } } },
        tools: {
          profile: "minimal",
          alsoAllow: ["ask_user", "secrets"],
          allow: ["ask_user", "secrets", "read", "exec"],
        },
      };
      const sessionlessTools = assemble({
        agentId: "main",
        config: doctorConfig,
        conversationCapabilityProfile: resolveConversationCapabilityProfile({
          config: doctorConfig,
          agentId: "main",
        }),
      });
      expect(hasTool(sessionlessTools, "ask_user")).toBe(false);
      expect(hasTool(sessionlessTools, "secrets")).toBe(false);
      expect(unknownWarnings()).toEqual([]);

      warnSpy.mockClear();
      assemble({
        config: {
          agents: { entries: { main: {} } },
          tools: { allow: ["ask_user", "secrets", "sessionless_unknown_entry", "read"] },
        },
      });
      expect(unknownWarnings()).toEqual([
        expect.stringContaining("unknown entries (sessionless_unknown_entry)"),
      ]);

      warnSpy.mockClear();
      assemble({
        agentId: "denied_check",
        config: {
          agents: {
            entries: {
              denied_check: { tools: { allow: ["ask_user", "read", "exec"], deny: ["ask_user"] } },
            },
          },
        },
      });
      expect(unknownWarnings()).toEqual([
        expect.stringContaining(
          "agents.denied_check.tools.allow allowlist contains unknown entries (ask_user)",
        ),
      ]);

      warnSpy.mockClear();
      assemble({
        sessionKey: "agent:subagent_check:subagent:worker",
        config: {
          agents: {
            entries: { subagent_check: { tools: { allow: ["ask_user", "read", "exec"] } } },
          },
        },
      });
      expect(unknownWarnings()).toEqual([
        expect.stringContaining(
          "agents.subagent_check.tools.allow allowlist contains unknown entries (ask_user)",
        ),
      ]);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
