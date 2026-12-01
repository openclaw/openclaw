import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as activeNodeContext from "../infra/active-node-context.js";
import { captureEnv } from "../test-utils/env.js";
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";
import { resolveSessionGitCoauthorPrompt } from "./git-coauthor-prompt.js";
import { resolveAgentRuntimePrompt } from "./runtime-prompt.js";
import { detectRuntimeShell, resolveRuntimeShell } from "./shell-utils.js";
import { buildConfiguredAgentSystemPrompt } from "./system-prompt-config.js";

const {
  resolveChannelCapabilitiesMock,
  getMachineDisplayNameMock,
  resolveChannelMessageToolHintsMock,
  resolveChannelReactionGuidanceMock,
} = vi.hoisted(() => ({
  resolveChannelCapabilitiesMock: vi.fn(() => ["voice"]),
  getMachineDisplayNameMock: vi.fn(async () => "test-host"),
  resolveChannelMessageToolHintsMock: vi.fn(() => ["Use the message tool."]),
  resolveChannelReactionGuidanceMock: vi.fn(() => ({
    level: "minimal" as const,
    channel: "Telegram",
  })),
}));

vi.mock("./channel-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./channel-tools.js")>()),
  resolveChannelMessageToolHints: resolveChannelMessageToolHintsMock,
  resolveChannelPromptCapabilities: vi.fn(() => []),
  resolveChannelReactionGuidance: resolveChannelReactionGuidanceMock,
}));

vi.mock("./model-selection.js", () => ({
  resolveDefaultModelForAgent: vi.fn(() => ({ provider: "openai", model: "gpt-default" })),
}));

vi.mock("../config/channel-capabilities.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/channel-capabilities.js")>()),
  resolveChannelCapabilities: resolveChannelCapabilitiesMock,
}));

// mock-isolation: Fix host shell facts; shell-utils tests cover actual resolution.
vi.mock("./shell-utils.js", () => ({
  detectRuntimeShell: vi.fn(() => "zsh"),
  resolveRuntimeShell: vi.fn(async () => "zsh"),
}));

vi.mock("./git-coauthor-prompt.js", () => ({
  resolveSessionGitCoauthorPrompt: vi.fn(),
}));

vi.mock("../infra/machine-name.js", () => ({
  getMachineDisplayName: getMachineDisplayNameMock,
}));

vi.mock("../infra/os-summary.js", () => ({
  resolveRuntimeOsLabel: vi.fn(() => "TestOS 1.0"),
}));

describe("resolveAgentRuntimePrompt", () => {
  const gitCoauthorPrompt =
    "Git co-authors: add these exact trailers to every commit you make from this session.\n" +
    "Co-authored-by: ada <20+ada@users.noreply.github.com>";

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(detectRuntimeShell).mockReset().mockReturnValue("zsh");
    vi.mocked(resolveRuntimeShell).mockReset().mockResolvedValue("zsh");
    vi.mocked(resolveSessionGitCoauthorPrompt).mockResolvedValue(gitCoauthorPrompt);
  });

  it("resolves shared runtime and channel prompt facts", async () => {
    const config = {};
    const result = await resolveAgentRuntimePrompt({
      config,
      agentId: "main",
      workspaceDir: "/tmp/workspace",
      cwd: "/tmp/workspace",
      sessionKey: "agent:main:telegram:direct:123",
      sessionId: "session-1",
      model: "openai/gpt-test",
      channel: "Telegram",
      accountId: "work",
      chatType: "group",
    });

    const channelContext = { cfg: config, channel: "telegram", accountId: "work" };
    expect(resolveChannelCapabilitiesMock).toHaveBeenCalledWith(channelContext);
    expect(resolveChannelReactionGuidanceMock).toHaveBeenCalledWith(channelContext);
    expect(resolveChannelMessageToolHintsMock).toHaveBeenCalledWith(channelContext);
    expect(resolveSessionGitCoauthorPrompt).toHaveBeenCalledExactlyOnceWith({
      config,
      agentId: "main",
      sessionKey: "agent:main:telegram:direct:123",
      sessionId: "session-1",
    });
    expect(result.runtimeInfo).toMatchObject({
      agentId: "main",
      host: "test-host",
      os: "TestOS 1.0",
      model: "openai/gpt-test",
      defaultModel: "openai/gpt-default",
      shell: "zsh",
      channel: "telegram",
      chatType: "group",
      capabilities: ["voice"],
      gitCoauthorPrompt,
    });
    expect(result).toEqual(
      expect.objectContaining({
        runtimeChannel: "telegram",
        runtimeCapabilities: ["voice"],
        reactionGuidance: { level: "minimal", channel: "Telegram" },
        messageToolHints: ["Use the message tool."],
      }),
    );
  });

  it.runIf(process.platform !== "win32").each([
    { name: "local exec", expected: "sh" },
    { name: "sandbox", sandboxed: true },
    { name: "node exec", config: { tools: { exec: { host: "node" } } } },
    { name: "remote workspace", remoteWorkspace: true },
  ] as const)("reports the headless shell only for $name", async (scenario) => {
    const keys = [
      "SHELL",
      "PATH",
      "OPENCLAW_SHELL",
      "POWERSHELL_DISTRIBUTION_CHANNEL",
      "BASH_VERSION",
      "ZSH_VERSION",
      "FISH_VERSION",
      "KSH_VERSION",
      "NU_VERSION",
      "NUSHELL_VERSION",
    ];
    const env = captureEnv(keys);
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-headless-shell-"));
    onTestFinished(() => {
      env.restore();
      fs.rmSync(bin, { recursive: true, force: true });
    });
    for (const key of keys) {
      delete process.env[key];
    }
    fs.symlinkSync("/bin/sh", path.join(bin, "sh"));
    process.env.PATH = bin;
    const actual = await vi.importActual<typeof import("./shell-utils.js")>("./shell-utils.js");
    vi.mocked(detectRuntimeShell).mockReturnValueOnce(undefined);
    vi.mocked(resolveRuntimeShell).mockImplementationOnce(actual.resolveRuntimeShell);
    const options: {
      config?: OpenClawConfig;
      sandboxed?: boolean;
      remoteWorkspace?: boolean;
      expected?: string;
    } = scenario;
    const result = await resolveAgentRuntimePrompt({
      ...options,
      agentId: "main",
      model: "openai/gpt-test",
      workspaceDir: "/tmp/workspace",
      preparedGitCoauthorPrompt: null,
    });

    expect(result.runtimeInfo.shell).toBe(options.expected);
    const prompt = await buildConfiguredAgentSystemPrompt({
      ...result,
      workspaceDir: "/tmp/workspace",
    });
    expect(prompt.includes("shell=sh")).toBe(options.expected === "sh");
  });

  it("prepares independent runtime facts before waiting for active-node context", async () => {
    const ready = Promise.withResolvers<void>();
    const preparation = vi
      .spyOn(activeNodeContext, "prepareActiveNodeContext")
      .mockReturnValueOnce(ready.promise);
    const loading = resolveAgentRuntimePrompt({ agentId: "main", model: "openai/gpt-test" });
    try {
      expect(resolveSessionGitCoauthorPrompt).toHaveBeenCalledTimes(1);
      expect(getMachineDisplayNameMock).toHaveBeenCalledTimes(1);
    } finally {
      ready.resolve();
      await loading;
      preparation.mockRestore();
    }
  });

  it.each([
    { delivery: { kind: "internal" as const }, expectedChannel: "webchat" },
    { delivery: { kind: "none" as const }, expectedChannel: undefined },
    {
      delivery: normalizeSessionDeliveryState({
        context: { channel: "telegram", to: "123", accountId: "work", threadId: "4" },
      }),
      expectedChannel: "telegram",
    },
  ])(
    "keeps session presentation for $delivery.kind delivery",
    async ({ delivery, expectedChannel }) => {
      const prompts = [];
      for (const channel of ["webchat", undefined]) {
        const result = await resolveAgentRuntimePrompt({
          config: {},
          agentId: "main",
          workspaceDir: "/tmp/workspace",
          sessionKey: "agent:main:prompt-continuity",
          sessionId: "session-1",
          preparedSessionEntry: { sessionId: "session-1", updatedAt: 1, delivery },
          model: "local/qwen3:8b",
          channel,
        });
        expect(result.runtimeInfo.channel).toBe(expectedChannel);
        expect(result.runtimeChannel).toBe(channel);
        prompts.push(
          await buildConfiguredAgentSystemPrompt({ ...result, workspaceDir: "/tmp/workspace" }),
        );
      }
      expect(prompts[1]).toBe(prompts[0]);
      expect(prompts[0]?.includes("## Control UI Embed")).toBe(delivery.kind === "internal");
    },
  );

  it.each([
    { name: "prepared credit", preparedGitCoauthorPrompt: gitCoauthorPrompt },
    { name: "explicit undefined", preparedGitCoauthorPrompt: undefined },
    { name: "explicit null", preparedGitCoauthorPrompt: null },
  ])("retains $name without refreshing session credit", async ({ preparedGitCoauthorPrompt }) => {
    const result = await resolveAgentRuntimePrompt({
      config: {},
      agentId: "main",
      sessionKey: "agent:main:main",
      model: "openai/gpt-test",
      preparedGitCoauthorPrompt,
    });

    expect(result.runtimeInfo.gitCoauthorPrompt).toBe(preparedGitCoauthorPrompt ?? undefined);
    expect(resolveSessionGitCoauthorPrompt).not.toHaveBeenCalled();
  });
});
