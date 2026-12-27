import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EffectiveToolInventoryResult } from "../../agents/tools-effective-inventory.types.js";
import type { OpenClawConfig } from "../../config/config.js";
import { decideTurnGrant } from "../../gateway/operator-admission.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { withPluginRuntimeGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import { resolveSkillCommandInvocation } from "../../skills/discovery/chat-command-invocation.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import type { MsgContext } from "../templating.js";
import {
  handleExportSessionCommand,
  handleExportTrajectoryCommand,
  handleSkillCommandUsage,
  handleStatusCommand,
} from "./commands-info.js";
import { buildStatusPluginsReply, buildStatusReply } from "./commands-status.js";
import type { HandleCommandsParams } from "./commands-types.js";
import { handleWhoamiCommand } from "./commands-whoami.js";
import { buildCommandTestParams } from "./commands.test-harness.js";

const buildExportTrajectoryCommandReplyMock = vi.hoisted(() =>
  vi.fn(async () => ({ text: "exported" })),
);
const buildExportSessionReplyMock = vi.hoisted(() =>
  vi.fn(async () => ({ text: "session exported" })),
);
const buildSkillsListChannelData = vi.hoisted(() =>
  vi.fn((): { telegram: { buttons: never[] } } | null => ({ telegram: { buttons: [] } })),
);
const prepareSkillCommandsForAgentsMock = vi.hoisted(() => vi.fn(async () => []));
const buildCommandsMessagePaginatedMock = vi.hoisted(() =>
  vi.fn(() => ({ text: "/commands", currentPage: 1, totalPages: 1 })),
);

vi.mock("./commands-export-trajectory.js", () => ({
  buildExportTrajectoryCommandReply: buildExportTrajectoryCommandReplyMock,
}));

vi.mock("./commands-export-session.js", () => ({
  buildExportSessionReply: buildExportSessionReplyMock,
}));

vi.mock("./commands-status.js", () => ({
  buildStatusPluginsReply: vi.fn(async () => ({ text: "plugins status reply" })),
  buildStatusReply: vi.fn(async () => ({ text: "status reply" })),
}));

vi.mock("../../channels/plugins/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../channels/plugins/index.js")>();
  return {
    ...actual,
    getChannelPlugin: (id: string) =>
      id === "skill-buttons"
        ? { commands: { buildSkillsListChannelData } }
        : actual.getChannelPlugin(id),
  };
});

vi.mock("../../skills/discovery/chat-commands.js", async () => {
  const actual = await vi.importActual<typeof import("../../skills/discovery/chat-commands.js")>(
    "../../skills/discovery/chat-commands.js",
  );
  return {
    ...actual,
    prepareSkillCommandsForAgents: prepareSkillCommandsForAgentsMock,
  };
});

vi.mock("../status.js", async () => {
  const actual = await vi.importActual<typeof import("../status.js")>("../status.js");
  return {
    ...actual,
    buildCommandsMessagePaginated: buildCommandsMessagePaginatedMock,
  };
});

function firstMockArg(mock: { mock: { calls: unknown[][] } }, label: string): unknown {
  expect(mock.mock.calls).toHaveLength(1);
  const [arg] = mock.mock.calls.at(0) ?? [];
  if (!arg) {
    throw new Error(`expected ${label} to receive arguments`);
  }
  return arg;
}

function buildInfoParams(
  commandBodyNormalized: string,
  cfg: OpenClawConfig,
  ctxOverrides?: Partial<MsgContext>,
): HandleCommandsParams {
  return {
    cfg,
    ctx: {
      Provider: "whatsapp",
      Surface: "whatsapp",
      CommandSource: "text",
      ...ctxOverrides,
    },
    command: {
      commandBodyNormalized,
      isAuthorizedSender: true,
      senderIsOwner: true,
      senderId: "12345",
      channel: "whatsapp",
      channelId: "whatsapp",
      surface: "whatsapp",
      ownerList: [],
      from: "12345",
      to: "bot",
    },
    sessionKey: "agent:main:whatsapp:direct:12345",
    agentId: "main",
    workspaceDir: "/tmp",
    provider: "whatsapp",
    model: "test-model",
    contextTokens: 0,
    defaultGroupActivation: () => "mention",
    resolvedVerboseLevel: "off",
    resolvedReasoningLevel: "off",
    resolveDefaultThinkingLevel: async () => undefined,
    isGroup: false,
    directives: {},
    elevated: { enabled: true, allowed: true, failures: [] },
  } as unknown as HandleCommandsParams;
}

describe("info command handlers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    buildExportSessionReplyMock.mockResolvedValue({ text: "session exported" });
    buildExportTrajectoryCommandReplyMock.mockResolvedValue({ text: "exported" });
    buildCommandsMessagePaginatedMock.mockReturnValue({
      text: "/commands",
      currentPage: 1,
      totalPages: 1,
    });
  });

  it.each([["authorized non-owner", true, false]])(
    "blocks %s from exporting a session",
    async (_label, isAuthorizedSender, senderIsOwner) => {
      const params = buildInfoParams("/export-session", {
        commands: { text: true },
      } as OpenClawConfig);
      params.command.isAuthorizedSender = isAuthorizedSender;
      params.command.senderIsOwner = senderIsOwner;

      const result = await handleExportSessionCommand(params, true);

      expect(result).toEqual({
        shouldContinue: false,
        ...(isAuthorizedSender
          ? { reply: { text: expect.stringContaining("commands.ownerAllowFrom") } }
          : {}),
      });
      expect(buildExportSessionReplyMock).not.toHaveBeenCalled();
    },
  );

  it("allows the owner to export a session", async () => {
    const params = buildInfoParams("/export-session", {
      commands: { text: true },
    } as OpenClawConfig);

    const result = await handleExportSessionCommand(params, true);

    expect(result).toEqual({
      shouldContinue: false,
      reply: { text: "session exported" },
    });
    expect(buildExportSessionReplyMock).toHaveBeenCalledWith(params);
  });

  it("ignores trajectory export requests from unauthorized senders", async () => {
    const params = buildInfoParams("/export-trajectory", {
      commands: { text: true },
    } as OpenClawConfig);
    params.command.isAuthorizedSender = false;

    const result = await handleExportTrajectoryCommand(params, true);

    expect(result).toEqual({ shouldContinue: false });
    expect(buildExportTrajectoryCommandReplyMock).not.toHaveBeenCalled();
  });

  it("blocks authorized non-owners from exporting trajectory bundles", async () => {
    const params = buildInfoParams("/export-trajectory", {
      commands: { text: true },
    } as OpenClawConfig);
    params.command.senderIsOwner = false;

    const result = await handleExportTrajectoryCommand(params, true);

    expect(result).toEqual({
      shouldContinue: false,
      reply: { text: expect.stringContaining("commands.ownerAllowFrom") },
    });
    expect(buildExportTrajectoryCommandReplyMock).not.toHaveBeenCalled();
  });

  it("returns usage for bare /skill without continuing to the agent", async () => {
    const params = buildInfoParams("/skill", {
      commands: { text: true },
    } as OpenClawConfig);
    params.skillCommands = [
      {
        name: "demo_skill",
        skillName: "demo-skill",
        description: "Demo skill",
      },
    ];

    const result = await handleSkillCommandUsage(params, true);

    expect(result?.shouldContinue).toBe(false);
    expect(result?.reply?.text).toContain("Usage: /skill <name> [input]");
    expect(result?.reply?.text).toContain("Available: demo-skill");
  });

  it("lists and searches skills with channel buttons", async () => {
    const cfg = { commands: { text: true } } as OpenClawConfig;
    const skillCommands = ["email-plan", "trip-draft", "trip-plan"].map((skillName) => ({
      name: skillName.replace("-", "_"),
      skillName,
      description: `Handles ${skillName}`,
    }));
    const run = async (body: string) => {
      const params = buildInfoParams(body, cfg, { Surface: "skill-buttons" });
      params.skillCommands = skillCommands;
      return (await handleSkillCommandUsage(params, true))?.reply?.text;
    };

    expect(await run("/skill")).toContain("Skills (1/1)");
    expect(buildSkillsListChannelData).toHaveBeenLastCalledWith(
      expect.objectContaining({
        skills: skillCommands.map(({ name, skillName }) => ({ name, label: skillName })),
      }),
    );
    const search = await run("/skill plan trip");
    expect(search).toContain("matching “plan trip” (1)");
    expect(await run("/skill /plan trip")).toBe(search);
    expect(buildSkillsListChannelData).toHaveBeenLastCalledWith(
      expect.objectContaining({ skills: [{ name: "trip_plan", label: "trip-plan" }] }),
    );
    const missing = await run("/skill nothing");
    expect(missing).toContain("No skills match “nothing”");
    expect(await run("/skill /nothing")).toBe(missing);
    expect(await run("/skill trip_plan to Goa")).toBeUndefined();
  });

  it("lists every skill as text when the chat cannot use buttons", async () => {
    buildSkillsListChannelData.mockReturnValueOnce(null);
    const params = buildInfoParams("/skill", { commands: { text: true } } as OpenClawConfig, {
      Surface: "skill-buttons",
    });
    params.skillCommands = Array.from({ length: 9 }, (_, index) => ({
      name: `demo_${index}`,
      skillName: `demo-${index}`,
      description: "Demo",
    }));

    const reply = (await handleSkillCommandUsage(params, true))?.reply;

    expect(reply?.text).toContain("Skills (1/1)");
    expect(reply?.text).toContain("demo-8");
    expect(reply?.text).not.toContain("Tap a skill");
    expect(reply?.channelData).toBeUndefined();
  });

  it("shows commands that select spaced skills instead of their namesakes when buttons are off", async () => {
    const skillCommands = [
      { name: "daily_brief", skillName: "Daily Brief", description: "Sums up the day" },
      { name: "daily_brief_2", skillName: "daily_brief", description: "Literal namesake" },
      { name: "trip_plan", skillName: "trip-plan", description: "Plans a trip" },
    ];
    const run = async (body: string) => {
      buildSkillsListChannelData.mockReturnValueOnce(null);
      const params = buildInfoParams(body, { commands: { text: true } } as OpenClawConfig, {
        Surface: "skill-buttons",
      });
      params.skillCommands = skillCommands;
      return (await handleSkillCommandUsage(params, true))?.reply?.text;
    };

    const list = await run("/skill");
    const row = list?.split("\n").find((line) => line.includes("Daily Brief"));
    const shown = row
      ?.match(/^• (?:`([^`]+)`|(\S+))/u)
      ?.slice(1)
      .find(Boolean);
    expect(shown).toBeDefined();
    expect(
      resolveSkillCommandInvocation({
        commandBodyNormalized: shown!.startsWith("/skill ") ? shown! : `/skill ${shown}`,
        skillCommands,
      })?.command.skillName,
    ).toBe("Daily Brief");
    expect(list).toContain("• `/skill /daily_brief` Daily Brief - Sums up the day");
    expect(list).toContain("• `/skill /daily_brief_2` daily_brief - Literal namesake");
    expect(list).toContain("• `/skill /trip_plan` trip-plan - Plans a trip");
    expect(await run("/skill brief")).toContain("`/skill /daily_brief` Daily Brief");
    expect(await run("/skill skill")).toContain("No skills match");
  });

  it("loads skills when named /skill receives an empty precomputed command list", async () => {
    const params = buildInfoParams("/skill demo_skill input", {
      commands: { text: true },
    } as OpenClawConfig);
    params.skillCommands = [];
    params.loadSkillCommands = vi.fn(async () => [
      {
        name: "demo_skill",
        skillName: "demo-skill",
        description: "Demo skill",
      },
    ]);

    const result = await handleSkillCommandUsage(params, true);

    expect(result).toBeNull();
    expect(params.loadSkillCommands).toHaveBeenCalledOnce();
    expect(prepareSkillCommandsForAgentsMock).not.toHaveBeenCalled();
  });

  it("keeps an empty precomputed /skill command list authoritative without a loader", async () => {
    const params = buildInfoParams("/skill demo_skill input", {
      commands: { text: true },
    } as OpenClawConfig);
    params.skillCommands = [];

    const result = await handleSkillCommandUsage(params, true);

    expect(result?.shouldContinue).toBe(false);
    expect(result?.reply?.text).toContain("Unknown skill: demo_skill");
    expect(prepareSkillCommandsForAgentsMock).not.toHaveBeenCalled();
  });

  it("uses the canonical command sender identity for /whoami AllowFrom", async () => {
    const params = buildInfoParams(
      "/whoami",
      {
        commands: { text: true },
        channels: { whatsapp: { allowFrom: ["*"] } },
      } as OpenClawConfig,
      {
        SenderId: "123@lid",
        SenderUsername: "TestUser",
        SenderE164: "+15551234567",
        ChatType: "direct",
      },
    );
    params.command.senderId = "+15551234567";

    const result = await handleWhoamiCommand(params, true);

    expect(result?.shouldContinue).toBe(false);
    expect(result?.reply?.text).toContain("Channel: whatsapp");
    expect(result?.reply?.text).toContain("Username: @TestUser");
    expect(result?.reply?.text).toContain("User id: 123@lid");
    expect(result?.reply?.text).toContain("AllowFrom: +15551234567");
  });

  it("preserves the shared session store path when routing /status", async () => {
    const params = buildInfoParams("/status", {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as OpenClawConfig);
    params.storePath = "/tmp/target-session-store.json";
    params.resolvedFastMode = true;

    const statusResult = await handleStatusCommand(params, true);

    expect(statusResult?.shouldContinue).toBe(false);
    const statusReplyParams = firstMockArg(
      vi.mocked(buildStatusReply),
      "buildStatusReply",
    ) as Parameters<typeof buildStatusReply>[0];
    expect(statusReplyParams.storePath).toBe("/tmp/target-session-store.json");
    expect(statusReplyParams.resolvedFastMode).toBe(true);
  });

  it("prefers the target session entry when routing /status", async () => {
    const params = buildInfoParams("/status", {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as OpenClawConfig);
    params.sessionEntry = {
      sessionId: "wrapper-session",
      updatedAt: Date.now(),
      parentSessionKey: "wrapper-parent",
    } as HandleCommandsParams["sessionEntry"];
    params.sessionStore = {
      "agent:main:whatsapp:direct:12345": {
        sessionId: "target-session",
        updatedAt: Date.now(),
        parentSessionKey: "target-parent",
      },
    };

    const statusResult = await handleStatusCommand(params, true);

    expect(statusResult?.shouldContinue).toBe(false);
    const statusReplyParams = firstMockArg(
      vi.mocked(buildStatusReply),
      "buildStatusReply",
    ) as Parameters<typeof buildStatusReply>[0];
    expect(statusReplyParams.sessionEntry?.sessionId).toBe("target-session");
    expect(statusReplyParams.sessionEntry?.parentSessionKey).toBe("target-parent");
    expect(statusReplyParams.parentSessionKey).toBe("target-parent");
  });

  it("routes /status plugins to the plugin health summary", async () => {
    const params = buildInfoParams("/status plugins", {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as OpenClawConfig);

    const statusResult = await handleStatusCommand(params, true);

    expect(statusResult).toEqual({
      shouldContinue: false,
      reply: { text: "plugins status reply" },
    });
    expect(buildStatusPluginsReply).toHaveBeenCalledWith(
      expect.objectContaining({
        cfg: params.cfg,
        command: params.command,
        workspaceDir: params.workspaceDir,
      }),
    );
    expect(buildStatusReply).not.toHaveBeenCalled();
  });

  it("uses the canonical target session agent when listing /commands", async () => {
    const { handleCommandsListCommand } = await import("./commands-info.js");
    const params = buildInfoParams("/commands", {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as OpenClawConfig);
    params.agentId = "target";
    params.sessionKey = "agent:target:whatsapp:direct:12345";

    const result = await handleCommandsListCommand(params, true);

    expect(result?.shouldContinue).toBe(false);
    const listParams = firstMockArg(
      prepareSkillCommandsForAgentsMock,
      "prepareSkillCommandsForAgents",
    ) as { agentIds?: string[] };
    expect(listParams.agentIds).toEqual(["target"]);
  });
});

function makeInventoryEntry(params: {
  id: string;
  label: string;
  description: string;
  source: "core" | "plugin" | "channel";
  pluginId?: string;
  channelId?: string;
}) {
  return {
    ...params,
    rawDescription: params.description,
  };
}

function makeDefaultInventory(): EffectiveToolInventoryResult {
  return {
    agentId: "main",
    profile: "coding",
    groups: [
      {
        id: "core",
        label: "Built-in tools",
        source: "core",
        tools: [
          makeInventoryEntry({
            id: "exec",
            label: "Exec",
            description: "Run shell commands",
            source: "core",
          }),
        ],
      },
      {
        id: "plugin",
        label: "Connected tools",
        source: "plugin",
        tools: [
          makeInventoryEntry({
            id: "docs_lookup",
            label: "Docs Lookup",
            description: "Search internal documentation",
            source: "plugin",
            pluginId: "docs",
          }),
        ],
      },
    ],
  };
}

const toolsTestState = vi.hoisted(() => {
  const defaultResolveTools = (): EffectiveToolInventoryResult => makeDefaultInventory();

  return {
    releaseRuntimeModel: vi.fn(async () => {}),
    readAcpSessionMeta: vi.fn<
      typeof import("../../acp/runtime/session-meta-readonly.js").readAcpSessionMetaForEntryAsync
    >(async () => undefined),
    resolveToolsMock: vi.fn<
      typeof import("../../agents/tools-effective-inventory.js").resolveEffectiveToolInventory
    >(async () => defaultResolveTools()),
    resolveRuntimeModelContextMock: vi.fn(async (_params: unknown) => ({})),
    threadingContext: {
      currentChannelId: "channel-123",
      currentMessageId: "message-456",
    },
    replyToMode: "all" as const,
  };
});

vi.mock("../../acp/runtime/session-meta-readonly.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../acp/runtime/session-meta-readonly.js")>()),
  readAcpSessionMetaForEntryAsync: toolsTestState.readAcpSessionMeta,
}));

vi.mock("../../agents/tools-effective-inventory.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/tools-effective-inventory.js")>()),
  resolveEffectiveToolInventory: toolsTestState.resolveToolsMock,
  acquireEffectiveToolInventoryRuntimeModelContext: async (params: unknown) => {
    const context = await toolsTestState.resolveRuntimeModelContextMock(params);
    return {
      run: <T>(project: (value: typeof context) => T): T => project(context),
      [Symbol.asyncDispose]: toolsTestState.releaseRuntimeModel,
    };
  },
}));

vi.mock("./agent-runner-utils.js", () => ({
  buildThreadingToolContext: () => toolsTestState.threadingContext,
}));

vi.mock("./reply-threading.js", () => ({
  resolveReplyToMode: () => toolsTestState.replyToMode,
}));

let buildCommandTestParamsImpl: typeof import("./commands.test-harness.js").buildCommandTestParams;
let handleToolsCommandImpl: typeof import("./commands-info.js").handleToolsCommand;

function buildConfig() {
  return {
    commands: { text: true },
    channels: { whatsapp: { allowFrom: ["*"] } },
  } as OpenClawConfig;
}

function resolveToolsArg(resolveToolsMock: { mock: { calls: unknown[][] } }, index = 0) {
  const [arg] = resolveToolsMock.mock.calls[index] ?? [];
  if (!arg || typeof arg !== "object") {
    throw new Error(`expected resolve tools call ${index + 1}`);
  }
  return arg as Record<string, unknown>;
}

describe("handleToolsCommand", () => {
  beforeAll(async () => {
    ({ buildCommandTestParams: buildCommandTestParamsImpl } =
      await import("./commands.test-harness.js"));
    ({ handleToolsCommand: handleToolsCommandImpl } = await import("./commands-info.js"));
  });

  beforeEach(() => {
    toolsTestState.releaseRuntimeModel.mockClear();
    toolsTestState.readAcpSessionMeta.mockReset().mockResolvedValue(undefined);
    toolsTestState.resolveToolsMock
      .mockReset()
      .mockImplementation(async () => makeDefaultInventory());
    toolsTestState.resolveRuntimeModelContextMock.mockReset();
    toolsTestState.resolveRuntimeModelContextMock.mockResolvedValue({});
    setActivePluginRegistry(createTestRegistry([]));
  });

  it("uses the target session sandbox policy in the direct tool list", async () => {
    const { resolveEffectiveToolInventory } = await vi.importActual<
      typeof import("../../agents/tools-effective-inventory.js")
    >("../../agents/tools-effective-inventory.js");
    toolsTestState.resolveToolsMock.mockImplementation(resolveEffectiveToolInventory);
    for (const required of [false, true]) {
      const params = buildCommandTestParamsImpl(
        "/tools",
        {
          ...buildConfig(),
          agents: { defaults: { sandbox: { mode: "off" } } },
          tools: { web: { search: { enabled: true, provider: "brave" } } },
        },
        undefined,
        { workspaceDir: "/tmp" },
      );
      params.sessionEntry = { sessionId: "wrapper", updatedAt: 1, sandboxMode: "off" };
      params.sessionStore = {
        [params.sessionKey]: {
          sessionId: "target",
          updatedAt: 1,
          sandboxMode: "off",
          sandbox: required ? "required" : undefined,
        },
      };
      const result = await handleToolsCommandImpl(params, true);
      expect(result?.reply?.text).toContain("Available tools");
      expect(result?.reply?.text?.includes("web_search")).toBe(!required);
      expect(result?.reply?.text).toContain("read");
    }
  });

  it("lists brokered GitHub tools only for eligible command sessions through the real inventory", async () => {
    const { resolveEffectiveToolInventory } = await vi.importActual<
      typeof import("../../agents/tools-effective-inventory.js")
    >("../../agents/tools-effective-inventory.js");
    toolsTestState.resolveToolsMock.mockImplementation(resolveEffectiveToolInventory);
    for (const scenario of [
      { runtime: "openclaw", expected: true },
      { runtime: "codex", expected: true },
      { runtime: "codex", requiredTarget: true, expected: true, expectedIdentity: false },
      { runtime: "openclaw", excludesGitHub: true, expected: true },
      { runtime: "codex", excludesGitHub: true, expected: false },
      { runtime: "copilot", expected: true },
      { runtime: "external", expected: false },
      { runtime: "openclaw", localEmbedded: true, expected: false },
      { runtime: "openclaw", unbound: true, expected: false },
      { runtime: "openclaw", denied: true, expected: false },
      { runtime: "openclaw", acp: true, expected: false },
    ]) {
      const cfg: OpenClawConfig = {
        ...buildConfig(),
        ...(scenario.excludesGitHub
          ? {
              plugins: {
                entries: {
                  codex: {
                    config: {
                      codexDynamicToolsExclude: ["github_publish", "github_identity_status"],
                    },
                  },
                },
              },
            }
          : {}),
        agents: {
          defaults: {
            ...(scenario.requiredTarget ? { sandbox: { mode: "off" as const } } : {}),
            models: { "openai/gpt-4.1": { agentRuntime: { id: scenario.runtime } } },
          },
        },
        tools: {
          deny: [
            "gateway",
            "nodes",
            ...(scenario.denied ? ["github_publish", "github_identity_status"] : []),
          ],
        },
      };
      const params = buildCommandTestParamsImpl("/tools", cfg, undefined, {
        workspaceDir: "/tmp",
      });
      params.provider = "openai";
      params.model = "gpt-4.1";
      params.sessionEntry = { sessionId: "tools-session", updatedAt: 1 };
      if (scenario.requiredTarget) {
        params.command.senderIsOwner = true;
        params.sessionEntry = { sessionId: "wrapper-session", updatedAt: 1, sandboxMode: "off" };
        params.sessionStore = {
          [params.sessionKey]: {
            sessionId: "tools-session",
            updatedAt: 1,
            sandboxMode: "off",
            sandbox: "required",
          },
        };
      }
      toolsTestState.readAcpSessionMeta.mockResolvedValue(
        scenario.acp
          ? {
              backend: "acpx",
              agent: "main",
              runtimeSessionName: params.sessionKey,
              mode: "persistent",
              state: "idle",
              lastActivityAt: 1,
            }
          : undefined,
      );
      const gateway = { localEmbedded: scenario.localEmbedded } as GatewayRequestContext;
      const result = await withPluginRuntimeGatewayContextResolver(
        scenario.unbound ? undefined : () => gateway,
        () => handleToolsCommandImpl(params, true),
      );
      expect(result?.reply?.text).toContain("Available tools");
      for (const [name, expected] of [
        ["github_publish", scenario.expected],
        ["github_identity_status", scenario.expectedIdentity ?? scenario.expected],
      ] as const) {
        expect(result?.reply?.text?.includes(name), JSON.stringify(scenario)).toBe(expected);
      }
    }
  });

  it("renders a product-facing tool list", async () => {
    const params = buildCommandTestParamsImpl("/tools", buildConfig(), undefined, {
      workspaceDir: "/tmp",
    });
    params.agentId = "main";
    params.provider = "openai";
    params.model = "gpt-4.1";
    params.ctx = {
      ...params.ctx,
      From: "telegram:group:abc123",
      GroupChannel: "#ops",
      GroupSpace: "workspace-1",
      SenderName: "User Name",
      SenderUsername: "user_name",
      SenderE164: "+1000",
      MessageThreadId: 99,
      AccountId: "acct-1",
      Provider: "telegram",
      ChatType: "group",
    };

    const result = await handleToolsCommandImpl(params, true);

    expect(result?.reply?.text).toContain("Available tools");
    expect(result?.reply?.text).toContain("Profile: coding");
    expect(result?.reply?.text).toContain("Built-in tools");
    expect(result?.reply?.text).toContain("exec");
    expect(result?.reply?.text).toContain("Connected tools");
    expect(result?.reply?.text).toContain("docs_lookup (docs)");
    expect(result?.reply?.text).not.toContain("unavailable right now");
    const toolsArg = resolveToolsArg(toolsTestState.resolveToolsMock);
    expect(toolsArg).not.toHaveProperty("senderIsOwner");
    expect(toolsArg.senderId).toBeUndefined();
    expect(toolsArg.senderName).toBe("User Name");
    expect(toolsArg.senderUsername).toBe("user_name");
    expect(toolsArg.senderE164).toBe("+1000");
    expect(toolsArg.accountId).toBe("acct-1");
    expect(toolsArg.currentChannelId).toBe("channel-123");
    expect(toolsArg.currentThreadTs).toBe("99");
    expect(toolsArg.currentMessageId).toBe("message-456");
    expect(toolsArg.groupId).toBe("abc123");
    expect(toolsArg.groupChannel).toBe("#ops");
    expect(toolsArg.groupSpace).toBe("workspace-1");
    expect(toolsArg.replyToMode).toBe("all");
    expect(toolsTestState.releaseRuntimeModel).toHaveBeenCalledOnce();
  });

  it("returns usage when arguments are provided", async () => {
    const result = await handleToolsCommandImpl(
      buildCommandTestParamsImpl("/tools extra", buildConfig(), undefined, {
        workspaceDir: "/tmp",
      }),
      true,
    );

    expect(result).toEqual({
      shouldContinue: false,
      reply: { text: "Usage: /tools [compact|verbose]" },
    });
  });

  it("does not synthesize group ids for direct-chat sender ids", async () => {
    const params = buildCommandTestParamsImpl("/tools", buildConfig(), undefined, {
      workspaceDir: "/tmp",
    });
    params.ctx = {
      ...params.ctx,
      From: "telegram:8231046597",
      Provider: "telegram",
      ChatType: "dm",
    };

    await handleToolsCommandImpl(params, true);

    expect(resolveToolsArg(toolsTestState.resolveToolsMock).groupId).toBeUndefined();
  });

  it("prefers the target session entry for tool inventory group metadata", async () => {
    const params = buildCommandTestParamsImpl("/tools", buildConfig(), undefined, {
      workspaceDir: "/tmp",
    });
    params.sessionEntry = {
      sessionId: "wrapper-session",
      updatedAt: Date.now(),
      groupId: "wrapper-group",
      groupChannel: "#wrapper",
      space: "wrapper-space",
    };
    params.sessionStore = {
      [params.sessionKey]: {
        sessionId: "target-session",
        updatedAt: Date.now(),
        groupId: "target-group",
        groupChannel: "#target",
        space: "target-space",
      },
    };
    params.ctx = {
      ...params.ctx,
      From: "telegram:group:abc123",
      Provider: "telegram",
      Surface: "telegram",
      GroupChannel: "#ctx",
      GroupSpace: "ctx-space",
    };

    await handleToolsCommandImpl(params, true);

    const toolsArg = resolveToolsArg(toolsTestState.resolveToolsMock);
    expect(toolsArg.groupId).toBe("target-group");
    expect(toolsArg.groupChannel).toBe("#target");
    expect(toolsArg.groupSpace).toBe("target-space");
  });

  it("renders the detailed tool list in verbose mode", async () => {
    const result = await handleToolsCommandImpl(
      buildCommandTestParamsImpl("/tools verbose", buildConfig(), undefined, {
        workspaceDir: "/tmp",
      }),
      true,
    );

    expect(result?.reply?.text).toContain("What this agent can use right now:");
    expect(result?.reply?.text).toContain("Profile: coding");
    expect(result?.reply?.text).toContain("Exec - Run shell commands");
    expect(result?.reply?.text).toContain("Docs Lookup - Search internal documentation");
  });

  it("releases the model context when tools projection fails", async () => {
    toolsTestState.resolveToolsMock.mockImplementation(() => {
      expect(toolsTestState.releaseRuntimeModel).not.toHaveBeenCalled();
      throw new Error("inventory projection failed");
    });
    const result = await handleToolsCommandImpl(
      buildCommandTestParamsImpl("/tools", buildConfig(), undefined, { workspaceDir: "/tmp" }),
      true,
    );
    expect(result).toEqual({
      shouldContinue: false,
      reply: { text: "Couldn't load available tools right now. Try again in a moment." },
    });
    expect(toolsTestState.releaseRuntimeModel).toHaveBeenCalledOnce();
  });

  it("ignores unauthorized senders", async () => {
    const params = buildCommandTestParamsImpl("/tools", buildConfig(), undefined, {
      workspaceDir: "/tmp",
    });
    params.command = {
      ...params.command,
      isAuthorizedSender: false,
      senderId: "unauthorized",
    };

    const result = await handleToolsCommandImpl(params, true);

    expect(result).toEqual({ shouldContinue: false });
  });

  it("uses the configured default account when /tools omits AccountId", async () => {
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "telegram",
          source: "test",
          plugin: {
            ...createChannelTestPluginBase({
              id: "telegram",
              label: "Telegram",
              config: {
                listAccountIds: () => ["default", "work"],
                defaultAccountId: () => "work",
                resolveAccount: (_cfg, accountId) => ({ accountId: accountId ?? "work" }),
              },
            }),
          },
        },
      ]),
    );

    const params = buildCommandTestParamsImpl(
      "/tools",
      {
        commands: { text: true },
        channels: { telegram: { defaultAccount: "work" } },
      } as OpenClawConfig,
      undefined,
      { workspaceDir: "/tmp" },
    );
    params.agentId = "main";
    params.provider = "openai";
    params.model = "gpt-4.1";
    params.ctx = {
      ...params.ctx,
      OriginatingChannel: "telegram",
      Provider: "telegram",
      Surface: "telegram",
      ChatType: "group",
      AccountId: undefined,
    };
    params.command = {
      ...params.command,
      channel: "telegram",
    };

    await handleToolsCommandImpl(params, true);

    expect(resolveToolsArg(toolsTestState.resolveToolsMock).accountId).toBe("work");
  });
});

describe("denied /status", () => {
  const controlUiOwner: Partial<MsgContext> = {
    Provider: "webchat",
    Surface: "webchat",
    GatewayClientScopes: ["operator.admin"],
    TurnGrant: decideTurnGrant(["operator.admin"]),
  };

  it.each<{
    name: string;
    ctx: Partial<MsgContext>;
    allowFrom: Record<string, string[]>;
    reply: unknown;
  }>([
    {
      name: "runs for an admitted operator.admin Control UI turn outside commands.allowFrom",
      ctx: controlUiOwner,
      allowFrom: { "*": ["someone-else"] },
      reply: { text: "status reply" },
    },
    {
      name: "names the policy for a non-admin Control UI turn outside commands.allowFrom",
      ctx: {
        ...controlUiOwner,
        GatewayClientScopes: ["operator.write"],
        TurnGrant: decideTurnGrant(["operator.write"]),
      },
      allowFrom: { "*": ["someone-else"] },
      reply: {
        text: expect.stringContaining("`commands.allowFrom` does not include this Gateway client"),
      },
    },
    {
      name: "runs for a Control UI owner when commands.allowFrom only lists other channels",
      ctx: controlUiOwner,
      allowFrom: { whatsapp: ["someone-else"] },
      reply: { text: "status reply" },
    },
    {
      name: "refuses a native command from a denied channel sender",
      ctx: { CommandSource: "native" },
      allowFrom: { "*": ["someone-else"] },
      reply: { text: "You are not authorized to use this command." },
    },
    {
      name: "stays silent for a denied channel text sender",
      ctx: {},
      allowFrom: { "*": ["someone-else"] },
      reply: undefined,
    },
  ])("$name", async ({ ctx, allowFrom, reply }) => {
    const params = buildCommandTestParams(
      "/status",
      { commands: { text: true, allowFrom }, channels: { whatsapp: { allowFrom: ["*"] } } },
      ctx,
    );

    const result = await handleStatusCommand(params, true);

    expect(result).toEqual({ shouldContinue: false, ...(reply ? { reply } : {}) });
  });
});
