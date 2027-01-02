import fs from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { createDefaultProactiveJob } from "../../cron/default-proactive-job.js";
import { assembleScheduledAdmissionFacts } from "../../cron/execution-context-admission.js";
import { bindScheduledExecutionContext } from "../../cron/execution-context-registry.js";
import { buildScheduledExecutionContext } from "../../cron/execution-context.js";
import type { CronStoredJob } from "../../cron/types.js";
import type { CliBackendPlugin } from "../../plugins/cli-backend.types.js";
import { clearPluginCommands, registerPluginCommand } from "../../plugins/commands.js";
import * as projects from "../../projects/project-registry.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { resolveSessionGitCoauthorPrompt } from "../git-coauthor-prompt.js";
import { createOperationalRunInstanceRef } from "../operational-run-instance.js";
import { withPreparedModelRuntimePluginGenerationScope } from "../prepared-model-runtime-generation-scope.js";
import { prepareAgentPromptRepoRoot, withAgentPromptProjects } from "../prompt-projects.js";
import { createStubTool } from "../test-helpers/agent-tool-stubs.js";
import { buildCliAgentSystemPrompt } from "./helpers.js";
import { prepareCliSystemPrompt } from "./prompt-context.js";

vi.mock("../git-coauthor-prompt.js", () => ({
  resolveSessionGitCoauthorPrompt: vi.fn(),
}));

vi.mock("../../tts/tts-settings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../tts/tts-settings.js")>()),
  buildTtsSystemPromptHintAsync: vi.fn(async () => undefined),
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("buildCliAgentSystemPrompt", () => {
  afterEach(() => {
    clearPluginCommands();
    vi.restoreAllMocks();
    vi.mocked(resolveSessionGitCoauthorPrompt).mockReset();
  });

  it("prepares repository and session credit before rendering the CLI system prompt", async () => {
    const workspaceDir = tempDirs.make("openclaw-cli-prompt-repo-");
    await fs.mkdir(path.join(workspaceDir, ".git"));
    const gitCoauthorPrompt =
      "Git co-authors: add these exact trailers to every commit you make from this session.\n" +
      "Co-authored-by: ada <20+ada@users.noreply.github.com>";
    vi.mocked(resolveSessionGitCoauthorPrompt).mockResolvedValue(gitCoauthorPrompt);
    const config = {};
    const stat = vi.spyOn(fs, "stat");
    const prompt = await withAgentPromptProjects(async () => {
      const params = {
        workspaceDir,
        cwd: workspaceDir,
        config,
        agentId: "main",
        sessionKey: "agent:main:shared",
        sessionId: "shared-session",
        tools: [],
        modelDisplay: "test/model",
      };
      await prepareAgentPromptRepoRoot(params);
      return prepareCliSystemPrompt(params);
    });
    expect(
      stat.mock.calls.filter(([file]) => file === path.join(workspaceDir, ".git")),
    ).toHaveLength(1);

    expect(prompt).toContain(gitCoauthorPrompt);
    expect(prompt).toContain(`repo=${workspaceDir}`);
    expect(resolveSessionGitCoauthorPrompt).toHaveBeenCalledExactlyOnceWith({
      config,
      agentId: "main",
      sessionKey: "agent:main:shared",
      sessionId: "shared-session",
    });
  });

  it("activates the workspace project key for project-tagged CLI bootstrap memory", async () => {
    const workspaceDir = tempDirs.make("openclaw-cli-prompt-projects-");
    await fs.mkdir(path.join(workspaceDir, ".git"));
    vi.mocked(resolveSessionGitCoauthorPrompt).mockResolvedValue(undefined);
    const workspaceKey = `path:${workspaceDir}`;
    const contextFiles = [
      {
        path: "MEMORY.md",
        content: [
          `- Workspace fact. <!-- project: ${workspaceKey} -->`,
          "- Foreign fact. <!-- project: path:/somewhere/else -->",
          "- Global fact.",
        ].join("\n"),
      },
    ];
    const prompt = await prepareCliSystemPrompt({
      workspaceDir,
      cwd: workspaceDir,
      config: {},
      agentId: "main",
      sessionKey: "agent:main:direct:projects",
      sessionId: "cli-project-session",
      tools: [],
      modelDisplay: "test/model",
      contextFiles,
    });

    expect(prompt).toContain("Workspace fact.");
    expect(prompt).toContain("Global fact.");
    expect(prompt).not.toContain("Foreign fact.");
  });

  it("renders skills and the turn's model aliases when the run config is a clone", async () => {
    const isCurrent = vi.fn(() => true);
    const turnConfig = { agents: { defaults: { model: "fixture/current" } } };
    const configuredModelAliases = [{ alias: "Current", provider: "fixture", model: "current" }];
    const snapshot = { config: turnConfig, agentId: "main", workspaceDir: "/tmp", isCurrent };
    const prepare = (config = structuredClone(turnConfig)) =>
      withPreparedModelRuntimePluginGenerationScope(
        { remoteCatalog: null } as never,
        () =>
          prepareCliSystemPrompt({
            workspaceDir: "/tmp",
            agentId: "main",
            config,
            tools: [],
            modelDisplay: "claude-cli/sonnet",
            skillsPrompt: "<available_skills><name>weather</name></available_skills>",
          }),
        () => ({ ...snapshot, configuredModelAliases }) as never,
      );
    const systemPrompt = await prepare();
    expect(systemPrompt).toContain("<name>weather</name>");
    expect(systemPrompt).toContain("- Current: fixture/current");
    isCurrent.mockReturnValue(false);
    expect(await prepare()).toBe(systemPrompt);
    const otherConfig = { agents: { defaults: { model: "fixture/other" } } };
    expect(await prepare(otherConfig)).not.toContain("- Current: fixture/current");
  });

  it("keeps the project list on the owner's automations in their own chats", async () => {
    const workspaceDir = "/workspace";
    const config = { agents: { entries: { main: { workspace: workspaceDir } } } };
    vi.spyOn(projects, "listProjectRegistry").mockResolvedValue([
      { id: "website", displayName: "Website", source: "registered", repoRoot: "/website" },
    ]);
    const home = "agent:main:main";
    const chat = "agent:main:telegram:direct:1001";
    const turn = (
      sessionKey: string,
      requester: Parameters<typeof prepareCliSystemPrompt>[0]["requester"],
      chatType: "direct" | "group" = "direct",
    ) =>
      prepareCliSystemPrompt({
        workspaceDir,
        config,
        agentId: "main",
        sessionKey,
        sessionId: "chat",
        preparedSessionEntry: { sessionId: "chat", updatedAt: 1, chatType },
        tools: [createStubTool("session_project")],
        modelDisplay: "claude-cli/opus",
        requester,
      });
    const heartbeat = createDefaultProactiveJob(config, "main", 0);
    const madeInChat: CronStoredJob = {
      ...heartbeat,
      sessionTarget: `session:${chat}`,
      sessionKey: chat,
      sourceConversation: { sessionKey: chat, sessionId: "chat" },
      toolsAllowProvenance: {
        version: 1,
        source: "authenticated-requester",
        channelRequester: {
          version: 1,
          channel: "telegram",
          accountId: "default",
          senderId: "1001",
        },
      },
    };
    const automation = (job: CronStoredJob, runSessionKey: string, owner?: boolean) => {
      const facts = assembleScheduledAdmissionFacts(
        { cfg: config, job, trigger: "cron", runId: "run", agentId: "main", runSessionKey },
        { sessionId: "chat", archived: false, sandboxRequired: false },
        owner,
      );
      const result = buildScheduledExecutionContext(job, facts);
      if (result.status !== "ready") {
        throw new Error(result.status);
      }
      const operationalRunInstance = createOperationalRunInstanceRef("run");
      bindScheduledExecutionContext(operationalRunInstance, {
        ...result.facts,
        assertCurrent: () => {},
      });
      return { operationalRunInstance };
    };

    const ownerHome = await turn(home, { senderIsOwner: true });
    const ownerChat = await turn(chat, { senderIsOwner: true });
    expect(ownerHome).toContain('{"id":"website","name":"Website"}');
    expect(ownerChat).toContain('{"id":"website","name":"Website"}');
    expect(await turn(home, automation(heartbeat, home))).toBe(ownerHome);
    expect(await turn(chat, automation(madeInChat, chat, true))).toBe(ownerChat);

    const other = "agent:main:telegram:direct:2002";
    const unchecked: CronStoredJob = {
      ...madeInChat,
      toolsAllowProvenance: undefined,
      scheduledToolPolicy: { version: 1, mode: "trusted" },
    };
    const fromElsewhere = { ...heartbeat, owner: { agentId: "main", sessionKey: chat } };
    for (const prompt of [
      await turn(chat, automation(madeInChat, chat, false)),
      await turn(chat, automation(madeInChat, chat, true), "group"),
      await turn(other, automation(madeInChat, other, true)),
      await turn(other, automation(heartbeat, other)),
      await turn(chat, automation(unchecked, chat)),
      await turn(home, automation(fromElsewhere, home)),
      await turn(
        home,
        automation({ ...fromElsewhere, scheduledToolPolicy: unchecked.scheduledToolPolicy }, home),
      ),
      await turn(chat, {}),
    ]) {
      expect(prompt).not.toContain("Website");
    }
  });

  it.each([true, false])(
    "gates ClawHub guidance on the CLI tool schema (available=%s)",
    async (available) => {
      const message = createStubTool("message");
      message.parameters = Type.Object(
        available ? { clawhub: Type.Object({ query: Type.String() }) } : {},
      );
      const prompt = await buildCliAgentSystemPrompt({
        workspaceDir: "/tmp/openclaw",
        tools: [message],
        runtimeChannel: "webchat",
        modelDisplay: "test/model",
      });

      expect(prompt.includes("follow the ClawHub skill when available")).toBe(available);
    },
  );

  it("uses CLI backend tool fallback instead of OpenClaw tool assumptions", async () => {
    const prompt = await buildCliAgentSystemPrompt({
      workspaceDir: "/tmp/openclaw",
      docsPath: "/tmp/openclaw/docs",
      tools: [],
      modelDisplay: "test/model",
    });

    expect(prompt).toContain("No OpenClaw tool list is injected");
    expect(prompt).not.toContain("## Exec Approvals");
  });

  it("tells Claude CLI the callable tool names before the Tooling exact-name rule", async () => {
    const { buildAnthropicCliBackend } = await loadBundledPluginFacade<{
      buildAnthropicCliBackend: () => CliBackendPlugin;
    }>({ pluginId: "anthropic", artifactBasename: "api.js" });
    const tools = ["read", "memory_get"].map((name) => createStubTool(name));
    const builtPrompt = await buildCliAgentSystemPrompt({
      workspaceDir: "/tmp/openclaw",
      tools,
      modelDisplay: "claude-cli/sonnet",
    });
    const prompt = buildAnthropicCliBackend().transformSystemPrompt?.({
      provider: "claude-cli",
      modelId: "sonnet",
      modelDisplay: "claude-cli/sonnet",
      systemPrompt: builtPrompt,
      openClawMcpToolNames: tools.map((tool) => tool.name),
    });
    const lines = prompt?.split("\n") ?? [];
    const tooling = lines.indexOf("## Tooling");

    expect(lines.slice(tooling, tooling + 4)).toEqual([
      "## Tooling",
      expect.stringContaining("For OpenClaw tools, call `mcp__openclaw__<name>`"),
      "Tools allowed by policy. Call each by its exact name.",
      "- read: Read files",
    ]);
    expect(lines).not.toContain("- memory_get");
  });

  it("distinguishes the CLI working directory from the agent workspace", async () => {
    const prompt = await buildCliAgentSystemPrompt({
      workspaceDir: "/tmp/openclaw-agent",
      cwd: "/tmp/task-repo",
      tools: [],
      modelDisplay: "test/model",
    });

    expect(prompt).toContain("Working directory: /tmp/task-repo");
    expect(prompt).toContain("Agent workspace: /tmp/openclaw-agent");
    expect(prompt).not.toContain("Working directory: /tmp/openclaw-agent");
  });

  it("renders the Bootstrap Pending gate for full bootstrap mode", async () => {
    const prompt = await buildCliAgentSystemPrompt({
      workspaceDir: "/tmp/openclaw",
      tools: [],
      contextFiles: [
        {
          path: "/tmp/openclaw/BOOTSTRAP.md",
          content: "Figure out who you are, then delete this file.",
        },
      ],
      bootstrap: { bootstrapMode: "full", bootstrapCompleted: false },
      modelDisplay: "test/model",
    });

    expect(prompt).toContain("## Bootstrap Pending");
    expect(prompt).toContain("If you can finish BOOTSTRAP.md in this run, do it.");
  });

  it("renders limited bootstrap guidance when the run cannot complete bootstrap", async () => {
    const prompt = await buildCliAgentSystemPrompt({
      workspaceDir: "/tmp/openclaw",
      tools: [],
      bootstrap: { bootstrapMode: "limited", bootstrapCompleted: false },
      modelDisplay: "test/model",
    });

    expect(prompt).toContain("this run cannot safely finish full BOOTSTRAP.md");
  });

  it("includes CLI-scoped plugin command guidance", async () => {
    registerPluginCommand("demo-plugin", {
      name: "demo_cli",
      description: "Demo CLI command",
      agentPromptGuidance: [
        {
          text: "CLI-only command guidance.",
          surfaces: ["cli_backend"],
        },
        {
          text: "OpenClaw-only command guidance.",
          surfaces: ["openclaw_main"],
        },
      ],
      handler: async () => ({ text: "ok" }),
    });

    const prompt = await buildCliAgentSystemPrompt({
      workspaceDir: "/tmp/openclaw",
      tools: [{ name: "exec" } as never],
      modelDisplay: "test/model",
    });

    expect(prompt).toContain("CLI-only command guidance.");
    expect(prompt).not.toContain("OpenClaw-only command guidance.");
  });

  it("includes Telegram channel context for CLI final replies without core rich guidance", async () => {
    const prompt = await buildCliAgentSystemPrompt({
      workspaceDir: "/tmp/openclaw",
      tools: [],
      modelDisplay: "anthropic/claude-opus-4-8",
      runtimeChannel: "telegram",
      runtimeChatType: "direct",
    });

    expect(prompt).toContain("channel=telegram");
    expect(prompt).not.toContain("Telegram rich ON");
    expect(prompt).not.toContain("### message tool");
  });

  it.each(["mattermost", "slack"])(
    "preserves %s channel-owned button guidance",
    async (channel) => {
      const prompt = await buildCliAgentSystemPrompt({
        workspaceDir: "/tmp/openclaw",
        tools: [createStubTool("message")],
        modelDisplay: "test/model",
        runtimeChannel: channel,
        runtimeCapabilities: ["inlineButtons"],
        customInlineButtonHint: true,
        messageToolHints: ["- Use the channel's supported button shape."],
      });

      expect(prompt).toContain("- Use the channel's supported button shape.");
      expect(prompt).not.toContain('"action":{"type":"callback"');
      expect(prompt).not.toContain("Inline buttons OFF");
    },
  );

  it("requires an explicit message target when the CLI turn policy requires one", async () => {
    const prompt = await buildCliAgentSystemPrompt({
      workspaceDir: "/tmp/openclaw",
      tools: [{ name: "message" } as never],
      modelDisplay: "test/model",
      sourceReplyDeliveryMode: "message_tool_only",
      requireExplicitMessageTarget: true,
    });

    expect(prompt).toContain("`send`: `target` + `message`; target required this turn");
    expect(prompt).not.toContain("current source is default target");
  });

  it("uses the scheduled exec target when choosing CLI docs guidance", async () => {
    const base = {
      workspaceDir: "/workspace",
      config: {
        tools: {
          fs: { workspaceOnly: true },
          exec: { host: "auto", mode: "allowlist" },
        },
      },
      docsPath: "/opt/openclaw/docs",
      docsPathCandidates: ["/opt/openclaw/docs"],
      sourcePath: "/opt/openclaw",
      tools: [createStubTool("read"), createStubTool("exec")],
      modelDisplay: "test/model",
    } as const;
    const unscheduled = await buildCliAgentSystemPrompt(base);
    expect(unscheduled).not.toContain("/opt/openclaw/docs");
    expect(unscheduled).toContain("say the docs could not be checked");
    const scheduled = await buildCliAgentSystemPrompt({
      ...base,
      scheduledExecTarget: { host: "gateway", ask: "always" },
    });
    expect(scheduled).toContain("Docs: /opt/openclaw/docs");
    expect(scheduled).toContain("read docs first via `exec` shell commands");
  });
});
