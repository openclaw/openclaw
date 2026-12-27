import assert from "node:assert/strict";
import type { CliBackendPrepareExecutionContext } from "openclaw/plugin-sdk/cli-backend";
import { expect, it } from "vitest";
import { buildAnthropicCliBackend } from "./cli-backend.js";
import { prepareClaudeCliTransportArgs } from "./cli-runtime-args.js";

const modelId = "claude-sonnet-4-6";
const workspaceDir = "/fixture/workspace";

it("carries the admitted Claude route into resumed stdio preparation", async () => {
  const backend = buildAnthropicCliBackend({ supportsDynamicSystemPromptSections: () => true });
  const sessionId = "a3bf2d58-820d-48b8-bad2-529c3377c2df";
  const context = {
    workspaceDir,
    provider: "claude-cli",
    modelId,
    contextWindow: "200k",
    contextTokenBudget: 100_000.9,
    thinkingLevel: "high",
    authProfileId: "anthropic:fixture-subscription",
    executionMode: "agent",
    toolAvailability: { native: ["Read"], discovery: ["ToolSearch"], openClaw: ["memory_search"] },
    authCredential: { type: "token", token: "synthetic-subscription-token" },
  } satisfies CliBackendPrepareExecutionContext & {
    authCredential: { type: "token"; token: string };
  };

  const prepared = await backend.prepareExecution?.(context);
  try {
    expect(prepared?.env).toStrictEqual({
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: "100000",
      CLAUDE_CODE_DISABLE_1M_CONTEXT: "1",
      CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING: "1",
      CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
      CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
      CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3",
      ENABLE_TOOL_SEARCH: "true",
      MAX_THINKING_TOKENS: "16384",
    });
    expect(prepared?.executeV2).toBeTypeOf("function");

    const args = backend.resolveExecutionArgs?.({
      ...context,
      hostOwnedTools: ["exec"],
      useResume: true,
      baseArgs: ["--resume", "stale-session", "--append-system-prompt-file", "/fixture/stale.md"],
    });
    assert(args);
    assert(prepared?.env);
    const transport = prepareClaudeCliTransportArgs({
      command: backend.config.command,
      args,
      cwd: workspaceDir,
      env: prepared.env,
      prompt: "Continue the fixture turn.",
      systemPrompt: "Fixture system prompt.",
      modelId,
      sessionId,
      useResume: true,
      toolAvailability: context.toolAvailability,
      timeoutMs: 1_000,
      worktrees: {
        bindMcpToolCall: async ({ input }) => input,
        create: async () => {
          throw new Error("No worktrees in this probe.");
        },
        remove: async () => {
          throw new Error("No worktrees in this probe.");
        },
      },
      requestToolPermission: async () => ({ behavior: "deny", message: "Fixture." }),
      requestUserInput: async () => ({ status: "cancelled", message: "Fixture." }),
    });

    expect(transport).toMatchObject({ excludeDynamicSections: true });
    expect(transport.args.slice(-2)).toStrictEqual(["--resume", sessionId]);
    expect(transport.args).not.toContain("stale-session");
    expect(transport.args).not.toContain("/fixture/stale.md");
    expect(transport.args[transport.args.indexOf("--model") + 1]).toBe(modelId);
    expect(transport.args[transport.args.indexOf("--permission-mode") + 1]).toBe("default");
    expect(transport.args[transport.args.indexOf("--tools") + 1]).toBe("Read,ToolSearch");
    expect(transport.args[transport.args.indexOf("--allowedTools") + 1]).toBe(
      "mcp__openclaw__memory_search",
    );
    expect(transport.args[transport.args.indexOf("--disallowedTools") + 1]).toBe("Bash");
  } finally {
    await prepared?.cleanup?.();
  }
});

it("leaves native login and an omitted compaction budget with Claude Code", async () => {
  const backend = buildAnthropicCliBackend();
  const selected = backend.resolveModelId?.({ modelId, contextWindow: "1m" });
  expect(selected).toBe("claude-sonnet-4-6[1m]");
  assert(selected);
  const prepared = await backend.prepareExecution?.({
    workspaceDir,
    provider: "claude-cli",
    modelId: selected,
    contextWindow: "1m",
    thinkingLevel: "adaptive",
  });

  expect(prepared?.env).toStrictEqual({
    CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
    CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
  });
  expect(backend).toMatchObject({ ownsNativeCompaction: true });
  expect(backend.manualCompaction?.buildPrompt("  Keep pending work.  ")).toBe(
    "/compact Keep pending work.",
  );
  expect(backend.manualCompaction?.systemPromptFileArg).toBe("--system-prompt-file");
});
