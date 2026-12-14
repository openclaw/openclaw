import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { readGlobalSingleton } from "../../shared/global-singleton.js";

type TestContextFile = { path: string; content: string };

const bootstrapMocks = vi.hoisted(() => ({
  resolveBootstrapContextForRun: vi.fn<
    () => Promise<{ bootstrapFiles: unknown[]; contextFiles: TestContextFile[] }>
  >(async () => ({
    bootstrapFiles: [],
    contextFiles: [
      { path: "AGENTS.md", content: "Agent rules" },
      { path: "SOUL.md", content: "Be concise and helpful." },
      { path: "IDENTITY.md", content: "Name: FinanceBot" },
      { path: "USER.md", content: "User prefers tables." },
      { path: "MEMORY.md", content: "Key fact: Q4 budget is $1M." },
    ],
  })),
  resolveAgentWorkspaceDir: vi.fn(() => "/tmp/workspace-finance"),
}));

const memoryStateMocks = vi.hoisted(() => ({
  prepareMemoryPromptSection: vi.fn(async () => ({
    context: { availableTools: [] },
    lines: [
      "## Compiled Wiki Snapshot",
      "- [[entities/acme|Acme Corp]]: Primary vendor.",
    ] as readonly string[],
  })),
}));

const hookMocks = vi.hoisted(() => ({
  runBeforePromptBuild: vi.fn<
    (
      event: { prompt: string; currentUserMessage?: string; messages: unknown[] },
      ctx: Record<string, unknown>,
    ) => Promise<
      | {
          prependContext?: string;
          appendContext?: string;
          prependSystemContext?: string;
          appendSystemContext?: string;
          toolsAllow?: string[];
        }
      | undefined
    >
  >(async () => undefined),
}));

vi.mock("../../agents/bootstrap-files.js", () => ({
  resolveBootstrapContextForRun: bootstrapMocks.resolveBootstrapContextForRun,
}));

vi.mock("../../agents/agent-scope.js", () => ({
  resolveAgentWorkspaceDir: bootstrapMocks.resolveAgentWorkspaceDir,
}));

vi.mock("../../plugins/memory-state.js", () => ({
  prepareMemoryPromptSection: memoryStateMocks.prepareMemoryPromptSection,
}));

vi.mock("../../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: () => ({
    hasHooks: (name: string) => name === "before_prompt_build",
    runBeforePromptBuild: hookMocks.runBeforePromptBuild,
  }),
}));

import {
  prepareAcpTurnPromptContext,
  readAcpPromptBootstrapFingerprint,
  recordAcpPromptBootstrapFingerprint,
} from "./acp-prompt-bootstrap.js";

function createMeta(overrides: Partial<SessionAcpMeta> = {}): SessionAcpMeta {
  return {
    backend: "acpx",
    agent: "codex",
    runtimeSessionName: "acp-session-1",
    mode: "persistent",
    state: "idle",
    lastActivityAt: 1_000,
    identity: {
      state: "resolved",
      agentSessionId: "agent-session-1",
      source: "status",
      lastUpdatedAt: 1_000,
    },
    ...overrides,
  };
}

describe("prepareAcpTurnPromptContext", () => {
  const cfg = {} as OpenClawConfig;

  beforeEach(() => {
    vi.clearAllMocks();
    const fingerprints = readGlobalSingleton(
      Symbol.for("openclaw.acpPromptBootstrapFingerprints"),
    );
    if (fingerprints instanceof Map) {
      fingerprints.clear();
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("injects workspace persona files and memory-wiki digest on turn 1 while keeping transcriptPromptText clean", async () => {
    const result = await prepareAcpTurnPromptContext({
      cfg,
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      sessionId: "sess-1",
      promptText: "Summarize Q4 spend.",
      meta: createMeta(),
    });

    expect(result.injectedBootstrap).toBe(true);
    expect(result.bootstrapFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(result.transcriptPromptText).toBe("Summarize Q4 spend.");
    expect(result.promptText).toContain("<openclaw-agent-persona>");
    expect(result.promptText).toContain("SOUL.md");
    expect(result.promptText).toContain("Be concise and helpful.");
    expect(result.promptText).toContain("MEMORY.md");
    expect(result.promptText).toContain("## Compiled Wiki Snapshot");
    expect(result.promptText).toContain("Summarize Q4 spend.");
    expect(result.promptText.indexOf("<openclaw-agent-persona>")).toBeLessThan(
      result.promptText.indexOf("Summarize Q4 spend."),
    );
    expect(memoryStateMocks.prepareMemoryPromptSection).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "finance",
        agentSessionKey: "agent:finance:acp:1",
      }),
    );
  });

  it("skips static persona and memory digest on turn 2 when bootstrapFingerprint matches", async () => {
    const turn1 = await prepareAcpTurnPromptContext({
      cfg,
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      promptText: "Turn 1",
      meta: createMeta(),
    });

    const turn2 = await prepareAcpTurnPromptContext({
      cfg,
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      promptText: "Turn 2",
      meta: createMeta(),
      previousBootstrapFingerprint: turn1.bootstrapFingerprint,
    });

    expect(turn2.injectedBootstrap).toBe(false);
    expect(turn2.bootstrapFingerprint).toBe(turn1.bootstrapFingerprint);
    expect(turn2.promptText).toBe("Turn 2");
    expect(turn2.transcriptPromptText).toBe("Turn 2");
  });

  it("re-injects persona when workspace files change or agentSessionId changes", async () => {
    const turn1 = await prepareAcpTurnPromptContext({
      cfg,
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      promptText: "Turn 1",
      meta: createMeta(),
    });

    bootstrapMocks.resolveBootstrapContextForRun.mockResolvedValueOnce({
      bootstrapFiles: [],
      contextFiles: [{ path: "SOUL.md", content: "Updated persona instructions." }],
    });
    const afterEdit = await prepareAcpTurnPromptContext({
      cfg,
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      promptText: "Turn 2",
      meta: createMeta(),
      previousBootstrapFingerprint: turn1.bootstrapFingerprint,
    });
    expect(afterEdit.injectedBootstrap).toBe(true);
    expect(afterEdit.bootstrapFingerprint).not.toBe(turn1.bootstrapFingerprint);
    expect(afterEdit.promptText).toContain("Updated persona instructions.");

    const afterSessionChange = await prepareAcpTurnPromptContext({
      cfg,
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      promptText: "Turn 3",
      meta: createMeta({
        identity: {
          state: "resolved",
          agentSessionId: "agent-session-2",
          source: "status",
          lastUpdatedAt: 2_000,
        },
      }),
      previousBootstrapFingerprint: turn1.bootstrapFingerprint,
    });
    expect(afterSessionChange.injectedBootstrap).toBe(true);
    expect(afterSessionChange.bootstrapFingerprint).not.toBe(turn1.bootstrapFingerprint);
  });

  it("applies before_prompt_build hook outputs and fails closed on toolsAllow", async () => {
    hookMocks.runBeforePromptBuild.mockResolvedValueOnce({
      prependSystemContext: "SYS_PRE",
      appendSystemContext: "SYS_APP",
      prependContext: "CTX_PRE",
      appendContext: "CTX_APP",
    });

    const result = await prepareAcpTurnPromptContext({
      cfg,
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      promptText: "User question",
      meta: createMeta(),
      previousBootstrapFingerprint: "force-skip-mismatch",
      channelId: "telegram",
    });

    expect(result.transcriptPromptText).toBe("User question");
    expect(result.promptText).toContain("SYS_PRE");
    expect(result.promptText).toContain("SYS_APP");
    expect(result.promptText).toContain("CTX_PRE");
    expect(result.promptText).toContain("User question");
    expect(result.promptText).toContain("CTX_APP");
    expect(hookMocks.runBeforePromptBuild).toHaveBeenCalledWith(
      {
        prompt: "User question",
        currentUserMessage: "User question",
        messages: [],
      },
      expect.objectContaining({
        agentId: "finance",
        sessionKey: "agent:finance:acp:1",
        channelId: "telegram",
      }),
    );

    hookMocks.runBeforePromptBuild.mockResolvedValueOnce({
      toolsAllow: ["read"],
    });
    await expect(
      prepareAcpTurnPromptContext({
        cfg,
        agentId: "finance",
        sessionKey: "agent:finance:acp:1",
        promptText: "User question",
      }),
    ).rejects.toThrow("ACP cannot enforce this prompt-hook tool restriction");
  });

  it("scopes Telegram file-link formatting and dynamic MCP runtime notes cleanly", async () => {
    const telegramWithMcp = await prepareAcpTurnPromptContext({
      cfg,
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      promptText: "Check config",
      channelId: "telegram",
      hasLoopbackMcp: true,
    });

    expect(telegramWithMcp.injectedBootstrap).toBe(true);
    expect(telegramWithMcp.promptText).toContain("NEVER as `file://` markdown links");
    expect(telegramWithMcp.promptText).toContain("Current reply channel: `telegram`");
    expect(telegramWithMcp.promptText).toContain("`openclaw` MCP server dynamically");

    const telegramWithoutMcp = await prepareAcpTurnPromptContext({
      cfg,
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      promptText: "Check config",
      channelId: "telegram",
      hasLoopbackMcp: false,
    });
    expect(telegramWithoutMcp.promptText).toContain("NEVER as `file://` markdown links");
    expect(telegramWithoutMcp.promptText).not.toContain("`openclaw` MCP server dynamically");
    expect(telegramWithoutMcp.bootstrapFingerprint).not.toBe(telegramWithMcp.bootstrapFingerprint);

    const telegramDefaultMcp = await prepareAcpTurnPromptContext({
      cfg,
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      promptText: "Check config",
      channelId: "telegram",
    });
    expect(telegramDefaultMcp.promptText).toContain("NEVER as `file://` markdown links");
    expect(telegramDefaultMcp.promptText).not.toContain("`openclaw` MCP server dynamically");
    expect(telegramDefaultMcp.bootstrapFingerprint).toBe(telegramWithoutMcp.bootstrapFingerprint);

    const discordResult = await prepareAcpTurnPromptContext({
      cfg,
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      promptText: "Check config",
      channelId: "discord",
      hasLoopbackMcp: true,
    });
    expect(discordResult.promptText).not.toContain("NEVER as `file://` markdown links");
    expect(discordResult.promptText).toContain("`openclaw` MCP server dynamically");
    expect(discordResult.bootstrapFingerprint).not.toBe(telegramWithMcp.bootstrapFingerprint);

    const webchatNoMcp = await prepareAcpTurnPromptContext({
      cfg,
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      promptText: "Check config",
      channelId: "webchat",
      hasLoopbackMcp: false,
    });
    expect(webchatNoMcp.promptText).not.toContain("NEVER as `file://` markdown links");
    expect(webchatNoMcp.promptText).not.toContain("`openclaw` MCP server dynamically");
    expect(webchatNoMcp.promptText).not.toContain("Channel Formatting & Runtime Notes");
  });

  it("tracks in-memory bootstrap fingerprints per session lifecycle identity", () => {
    const baseIdentity = {
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      sessionId: "sess-1",
      lifecycleRevision: "rev-1",
      runtimeSessionName: "acp-session-1",
      agentSessionId: "agent-session-1",
    };

    expect(readAcpPromptBootstrapFingerprint(baseIdentity)).toBeUndefined();

    recordAcpPromptBootstrapFingerprint(baseIdentity, "fp-1");
    expect(readAcpPromptBootstrapFingerprint(baseIdentity)).toBe("fp-1");
    expect(
      readAcpPromptBootstrapFingerprint({
        ...baseIdentity,
        lifecycleRevision: "rev-2",
      }),
    ).toBeUndefined();
    expect(
      readAcpPromptBootstrapFingerprint({
        ...baseIdentity,
        agentSessionId: "agent-session-2",
      }),
    ).toBeUndefined();
  });
});
