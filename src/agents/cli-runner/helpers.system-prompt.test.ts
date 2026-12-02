import fs from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
// Verifies CLI system-prompt construction without loading the full runner.
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { SecretInput } from "../../config/types.secrets.js";
import { clearPluginCommands, registerPluginCommand } from "../../plugins/commands.js";
import { resolveSessionGitCoauthorPrompt } from "../git-coauthor-prompt.js";
import * as preparedModelCatalog from "../prepared-model-catalog.js";
import { withPreparedModelRuntimePluginGenerationScope } from "../prepared-model-runtime-generation-scope.js";
import { preparedModelRuntimeConfigsMatch } from "../prepared-model-runtime.owner.js";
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

  it("renders skills and the turn's model aliases when the run config is a clone", async () => {
    const isCurrent = vi.fn(() => true);
    const keyRef = { source: "env" as const, provider: "default", id: "FIXTURE_KEY" };
    const keys = (webKey: SecretInput, modelKey: SecretInput = keyRef): OpenClawConfig => ({
      plugins: { entries: { brave: { config: { webSearch: { apiKey: webKey } } } } },
      models: {
        providers: { fixture: { baseUrl: "https://fixture.test", models: [], apiKey: modelKey } },
      },
    });
    const turnConfig: OpenClawConfig = {
      agents: { defaults: { model: "fixture/current" } },
      ...keys(keyRef),
    };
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
    // Reply runs resolve web tool keys the published config keeps as SecretRefs.
    expect(await prepare({ ...turnConfig, ...keys("resolved") })).toBe(systemPrompt);
    // Only the alias lookup relaxes: lease borrowing, which picks the run's config, stays exact.
    expect(
      preparedModelRuntimeConfigsMatch(turnConfig, { ...turnConfig, ...keys("resolved") }),
    ).toBe(false);
    const otherModelKey = await prepare({ ...turnConfig, ...keys("resolved", "literal") });
    expect(otherModelKey).not.toContain("- Current: fixture/current");
    isCurrent.mockReturnValue(false);
    expect(await prepare()).toBe(systemPrompt);
    const otherConfig = { ...turnConfig, agents: { defaults: { model: "fixture/other" } } };
    expect(await prepare(otherConfig)).not.toContain("- Current: fixture/current");
  });

  it("keeps the model aliases on queued follow-ups, which run outside any generation", async () => {
    const keyRef = { source: "env" as const, provider: "default", id: "FIXTURE_KEY" };
    const turnConfig = (webKey: SecretInput, modelKey: SecretInput = keyRef): OpenClawConfig => ({
      agents: { defaults: { model: "fixture/current" } },
      plugins: { entries: { brave: { config: { webSearch: { apiKey: webKey } } } } },
      models: {
        providers: { fixture: { baseUrl: "https://fixture.test", models: [], apiKey: modelKey } },
      },
    });
    vi.spyOn(preparedModelCatalog, "getPublishedPreparedModelCatalogOwnerSnapshot").mockReturnValue(
      {
        config: turnConfig(keyRef),
        agentId: "main",
        workspaceDir: "/tmp",
        configuredModelAliases: [{ alias: "Current", provider: "fixture", model: "current" }],
      } as never,
    );
    const prepare = (config: OpenClawConfig) =>
      prepareCliSystemPrompt({
        workspaceDir: "/tmp",
        agentId: "main",
        config,
        tools: [],
        modelDisplay: "claude-cli/sonnet",
      });
    expect(await prepare(turnConfig("resolved"))).toContain("- Current: fixture/current");
    // Any other difference, such as a model key, still keeps the published owner's aliases out.
    expect(await prepare(turnConfig("resolved", "literal"))).not.toContain("- Current:");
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

      expect(
        prompt.includes("For explicit plugin/skill search/install or missing capability"),
      ).toBe(available);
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
    expect(prompt).not.toContain("Approval-pending:");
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
    // CLI-backend runs must gate the first reply on a pending BOOTSTRAP.md the
    // same way the embedded runner does, not just inject the file as context.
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
    expect(prompt).toContain("Can finish BOOTSTRAP.md here: do it.");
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
    // Plugin command guidance is surface-filtered; CLI prompts must not leak
    // OpenClaw-main command text into external CLI backends.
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
});
