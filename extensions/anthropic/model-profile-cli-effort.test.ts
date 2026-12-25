import assert from "node:assert/strict";
import { resolveThinkingDefault } from "openclaw/plugin-sdk/agent-runtime";
import type { CliBackendThinkingLevel } from "openclaw/plugin-sdk/cli-backend";
import { describe, expect, it } from "vitest";
import { buildAnthropicCliBackend } from "./cli-backend.js";
import { prepareClaudeCliTransportArgs } from "./cli-runtime-args.js";
import { createAnthropicProvider } from "./provider-contract-api.js";
import { resolveThinkingProfile } from "./provider-policy-api.js";

const backend = buildAnthropicCliBackend();
const policy = {
  agentRuntime: backend.id,
  providerPolicySource: {
    providers: [{ provider: { ...createAnthropicProvider(), resolveThinkingProfile } }],
  },
};
const sessionId = "378ccdf7-e762-4f67-9442-b986c7635d92";

async function prepareCli(
  modelId: string,
  thinkingLevel?: CliBackendThinkingLevel,
  { useResume = false, configured = [] }: { useResume?: boolean; configured?: string[] } = {},
) {
  const context = {
    workspaceDir: "/fixture/workspace",
    provider: backend.id,
    modelId,
    executionMode: "agent" as const,
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
    ...(useResume
      ? {
          authProfileId: "anthropic:fixture-subscription",
          authCredential: { type: "token", token: "synthetic-subscription-token" },
        }
      : {}),
  };
  const prepared = await backend.prepareExecution?.(context);
  try {
    assert(prepared?.env);
    const env = prepared.env;
    const base = useResume ? backend.config.resumeArgs : backend.config.args;
    assert(base);
    const args = backend.resolveExecutionArgs?.({
      ...context,
      useResume,
      baseArgs: [...base, ...configured],
    });
    assert(args);
    const transport = prepareClaudeCliTransportArgs({
      command: backend.config.command,
      args,
      cwd: context.workspaceDir,
      env,
      prompt: "Continue.",
      systemPrompt: "Fixture.",
      modelId,
      sessionId,
      useResume,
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
    expect(transport.args.slice(-2)).toEqual([useResume ? "--resume" : "--session-id", sessionId]);
    expect(transport.args[transport.args.indexOf("--model") + 1]).toBe(modelId);
    expect(env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR).toBe(useResume ? "3" : undefined);
    const effort = transport.args.filter(
      (arg, index) => arg.startsWith("--effort") || transport.args[index - 1] === "--effort",
    );
    const display = transport.args.filter(
      (arg, index) =>
        arg.startsWith("--thinking-display") || transport.args[index - 1] === "--thinking-display",
    );
    return { display, effort, env };
  } finally {
    await prepared?.cleanup?.();
  }
}

describe.each([
  ["anthropic", true],
  ["claude-cli", false],
] as const)("%s through Claude CLI (resume=%s)", (provider, useResume) => {
  it.each(["claude-opus-5-6", "claude-sonnet-5-6"])(
    "passes %s effort without disabling adaptive thinking",
    async (model) => {
      const catalog = useResume ? [] : [{ provider, id: model, name: model, reasoning: true }];
      const level = resolveThinkingDefault({ ...policy, cfg: {}, provider, model, catalog });
      assert(level === "medium");
      const { effort, env } = await prepareCli(model, level, { useResume });
      expect(effort).toEqual(["--effort", "medium"]);
      expect(env).not.toHaveProperty("MAX_THINKING_TOKENS");
      expect(env).not.toHaveProperty("CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING");
    },
  );

  it.each([
    ["claude-opus-5", "high", "16384"],
    ["claude-sonnet-5", "high", "16384"],
    ["claude-opus-5-5", "medium", "8192"],
    ["claude-sonnet-5-5", "high", "16384"],
    ["claude-haiku-5-5", "medium", "8192"],
  ] as const)("carries the %s default into stdio", async (model, expected, budget) => {
    const catalog = useResume ? [] : [{ provider, id: model, name: model, reasoning: true }];
    const level = resolveThinkingDefault({ ...policy, cfg: {}, provider, model, catalog });
    assert(level === expected);
    const { effort, env } = await prepareCli(model, level, { useResume });
    expect(effort).toEqual(["--effort", expected]);
    expect(env.MAX_THINKING_TOKENS).toBe(budget);
    expect(env.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING).toBe("1");
  });
});

it.each(["claude-opus-5", "claude-sonnet-5"])(
  "keeps the embedded profile out of native %s effort",
  async (modelId) => {
    const profile = resolveThinkingProfile({
      provider: "anthropic",
      modelId,
      agentRuntime: backend.id,
      modelProfileId: "openclaw/anthropic-opus-sonnet-5",
      modelProfileDefaultThinkingLevel: "low",
    });
    expect(profile).not.toHaveProperty("requestedDefaultLevel");
    assert(profile?.defaultLevel === "high");
    const { effort, env } = await prepareCli(modelId, profile.defaultLevel);
    expect(effort).toEqual(["--effort", "high"]);
    expect(env.MAX_THINKING_TOKENS).toBe("16384");
    expect(env.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING).toBe("1");
  },
);

const model = "claude-sonnet-5-5";
const provider = "anthropic";
const row = { provider, id: model, name: model, reasoning: true };

it("uses a supported effort when the native menu excludes high", async () => {
  const catalog = [{ ...row, thinkingLevelMap: { high: null } }];
  const level = resolveThinkingDefault({ ...policy, cfg: {}, provider, model, catalog });
  assert(level === "medium");
  const { effort, env } = await prepareCli(model, level);
  expect(effort).toEqual(["--effort", "medium"]);
  expect(env.MAX_THINKING_TOKENS).toBe("8192");
});

it("applies per-model effort over the global default and both configured flag forms", async () => {
  const defaults = {
    thinkingDefault: "max" as const,
    models: { "anthropic/claude-sonnet-5-5": { params: { thinking: "low" } } },
  };
  const cfg = { agents: { defaults } };
  const level = resolveThinkingDefault({ ...policy, cfg, provider, model, catalog: [row] });
  assert(level === "low");
  const { effort, env } = await prepareCli(model, level, {
    useResume: true,
    configured: ["--effort", "high", "--effort=xhigh"],
  });
  expect(effort).toEqual(["--effort", "low"]);
  expect(env.MAX_THINKING_TOKENS).toBe("2048");
});

it.each([
  [undefined, [], [], undefined],
  [undefined, ["--effort=xhigh"], ["--effort=xhigh"], undefined],
  ["adaptive", ["--effort=xhigh"], [], undefined],
  ["off", ["--effort=xhigh"], ["--effort=xhigh"], "0"],
] as const)("prepares direct %s with %j", async (level, configured, expected, budget) => {
  const { effort, env } = await prepareCli(model, level, { configured: [...configured] });
  expect(effort).toEqual(expected);
  expect(env).not.toHaveProperty("CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING");
  if (budget === undefined) {
    expect(env).not.toHaveProperty("MAX_THINKING_TOKENS");
  } else {
    expect(env.MAX_THINKING_TOKENS).toBe(budget);
  }
});

it.each([[["--thinking-display", "omitted"]], [["--thinking-display=highlights"]]])(
  "keeps a backend's own thinking display %j",
  async (configured) => {
    const { display } = await prepareCli("claude-opus-5-5", undefined, { configured });
    expect(display).toEqual(configured);
  },
);
