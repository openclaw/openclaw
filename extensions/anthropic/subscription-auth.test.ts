import {
  createRuntimeEnv,
  createTestWizardPrompter,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, it, vi } from "vitest";

// mock-isolation: Native status and model-menu I/O are fixed; the provider auth result is real.
vi.mock("./cli-auth-seam.js", () => ({
  probeClaudeCliAuthStatus: async () => ({
    status: "available",
    authMethod: "claude.ai",
    email: "demo@example.test",
    orgId: "demo-org",
    configDirectory: "/fixture/claude",
  }),
}));
vi.mock("./cli-model-discovery.js", () => ({
  discoverClaudeCliModels: async () => [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }],
}));

import { runClaudeSubscriptionAuth } from "./subscription-auth.js";

it("hands new chats a canonical model with an explicit native runtime and account", async () => {
  const result = await runClaudeSubscriptionAuth({
    config: {},
    env: {},
    runtime: createRuntimeEnv(),
    prompter: createTestWizardPrompter({
      select: async ({ options }) => options[0]!.value,
    }),
    isRemote: true,
    openUrl: async () => {
      throw new Error("Existing confirmed login needs no browser");
    },
    oauth: { createVpsAwareHandlers: vi.fn() },
  });
  expect(result.defaultModel).toBe("anthropic/claude-sonnet-4-5");
  expect(result.agentRuntimeId).toBe("claude-cli");
  expect(result.configPatch).toBeUndefined();
  expect(result.profiles[0]?.credential).toMatchObject({
    provider: "claude-cli",
    email: "demo@example.test",
    metadata: { claudeConfigDirectory: "/fixture/claude", modelFallback: "stop" },
  });
});
