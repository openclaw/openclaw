import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "../../packages/ai/src/utils/system-prompt-cache-boundary.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { buildAgentRuntimePlan } from "./runtime-plan/build.js";
import { buildAgentSystemPrompt } from "./system-prompt.js";
import { resolveAgentToolSurfacePlan } from "./tool-surface-plan.js";
import { prepareUtilityCompletionForAgent } from "./utility-completion.js";

// SHA-256 of the complete UTF-8 provider blocks at the frozen baseline. The
// expectations are independent of the constants used to render today's prompt.
const behaviorBytes = "7aa45cf5d1085928271c571a6f9c412e1f9c40650e0a7eed28bb4081d89c4b78";
const friendlyBytes = "422408d5a57f46c94354f8cdc86e2ea2ca562179e8ba430985709bac29738ba3";
const digest = (text: string | undefined) =>
  text === undefined ? undefined : createHash("sha256").update(text, "utf8").digest("hex");

const routes = [
  {
    name: "OpenAI Responses API key",
    provider: "openai",
    modelId: "gpt-5.4",
    api: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    runtime: "openclaw",
    authMode: "api-key",
    authRequirement: "api-key",
    personality: "friendly",
    behavior: behaviorBytes,
    style: friendlyBytes,
    extra: { parallel_tool_calls: true, text_verbosity: "low" },
  },
  {
    name: "OpenAI subscription with style disabled",
    provider: "openai",
    modelId: "gpt-5.4",
    api: "openai-chatgpt-responses",
    baseUrl: "https://chatgpt.com/backend-api/codex",
    runtime: "codex",
    authMode: "oauth",
    authRequirement: "subscription",
    personality: "off",
    behavior: behaviorBytes,
    style: undefined,
    extra: { parallel_tool_calls: true, text_verbosity: "low" },
  },
  {
    name: "OpenRouter GPT-5",
    provider: "openrouter",
    modelId: "openai/gpt-5.4",
    api: "openai-completions",
    baseUrl: "https://openrouter.ai/api/v1",
    runtime: "openclaw",
    authMode: "api-key",
    authRequirement: "api-key",
    personality: "off",
    behavior: behaviorBytes,
    style: friendlyBytes,
    extra: {},
  },
  {
    name: "OpenAI GPT-6",
    provider: "openai",
    modelId: "gpt-6-luna",
    api: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    runtime: "openclaw",
    authMode: "api-key",
    authRequirement: "api-key",
    personality: "friendly",
    behavior: undefined,
    style: undefined,
    extra: {},
  },
] as const;

describe("model profile parity at attempt preparation", () => {
  it.each(routes)("preserves the prepared $name route and provider defaults", (row) => {
    const { provider, modelId, api, baseUrl, runtime, authMode, authRequirement, personality } =
      row;
    const config: OpenClawConfig = {
      plugins: { enabled: false, entries: { openai: { config: { personality } } } },
    };
    const modelRoute = {
      provider,
      modelId,
      api,
      baseUrl,
      authRequirement,
      requestTransportOverrides: "none",
    } as const;
    const sessionAuthProfileId = `${provider}:parity-fixture`;
    const plan = buildAgentRuntimePlan({
      provider,
      modelId,
      modelApi: api,
      modelRoute,
      config,
      harnessId: runtime,
      harnessRuntime: runtime,
      authProfileMode: authMode,
      sessionAuthProfileId,
      sessionAuthProfileSource: "user",
      // The attempt has already selected its route. Disable plugin discovery so
      // this captures the host preparation shared by embedded and native routes.
      providerRuntimeHandle: { provider, modelId, prepared: true },
    });

    expect(plan.resolvedRef).toStrictEqual({
      provider,
      modelId,
      modelApi: api,
      harnessId: runtime,
    });
    expect(plan.auth).toMatchObject({
      modelRoute,
      selectedAuthMode: authMode,
      forwardedAuthProfileId: sessionAuthProfileId,
      forwardedAuthProfileSource: "user",
    });
    const sampling = ({ parallel_tool_calls, text_verbosity }: Record<string, unknown>) => ({
      ...(parallel_tool_calls !== undefined ? { parallel_tool_calls } : {}),
      ...(text_verbosity !== undefined ? { text_verbosity } : {}),
    });
    expect(sampling(plan.transport.extraParams)).toStrictEqual(row.extra);
    if (row.behavior) {
      expect(
        sampling(
          plan.transport.resolveExtraParams({
            extraParamsOverride: { parallel_tool_calls: false, text_verbosity: "high" },
          }),
        ),
      ).toStrictEqual({ parallel_tool_calls: false, text_verbosity: "high" });
    }

    const promptContribution = plan.prompt.resolveSystemPromptContribution({
      config,
      provider,
      modelId,
      promptMode: "full",
    });
    const behavior = promptContribution?.stablePrefix;
    const style = promptContribution?.sectionOverrides?.interaction_style;
    expect(digest(behavior)).toBe(row.behavior);
    expect(digest(style)).toBe(row.style);
    expect(promptContribution?.dynamicSuffix).toBeUndefined();

    const render = (activeNode: string) =>
      buildAgentSystemPrompt({
        workspaceDir: "/workspace/parity-fixture",
        promptContribution,
        runtimeInfo: { activeNode },
      }).split(SYSTEM_PROMPT_CACHE_BOUNDARY);
    const [stable, dynamic] = render("fixture-node-1");
    const [nextStable, nextDynamic] = render("fixture-node-2");
    expect(dynamic).toContain("fixture-node-1");
    expect(nextDynamic).toContain("fixture-node-2");
    expect(nextStable).toBe(stable);
    if (behavior) {
      expect(stable).toContain(behavior);
      expect(dynamic).not.toContain(behavior);
    }
    if (style && behavior) {
      expect(stable).toContain(style);
      expect(stable.indexOf(style)).toBeLessThan(stable.indexOf(behavior));
    }
  });

  it("keeps tool defaults sensitive to absence, model preference, and explicit settings", () => {
    const prepare = (
      tools?: OpenClawConfig["tools"],
      model?: Parameters<typeof resolveAgentToolSurfacePlan>[0]["model"],
    ) => {
      const plan = resolveAgentToolSurfacePlan({
        config: tools === undefined ? undefined : { tools },
        model,
        forceDirectMessageTool: false,
        isRawModelRun: false,
        toolsEnabled: true,
      });
      return {
        codeModePolicy: plan.codeModeConfig.enabled,
        codeMode: plan.codeModeControlsEnabled,
        toolSearch: plan.toolSearchControlsEnabled,
        limits: [plan.toolSearchConfig.searchDefaultLimit, plan.toolSearchConfig.maxSearchLimit],
      };
    };

    const compact = { toolSearchMode: "tools", compat: { codeMode: "preferred" } } as const;
    expect(prepare()).toStrictEqual({
      codeModePolicy: "auto",
      codeMode: false,
      toolSearch: true,
      limits: [8, 20],
    });
    expect(prepare(undefined, compact)).toStrictEqual({
      codeModePolicy: "auto",
      codeMode: true,
      toolSearch: false,
      limits: [5, 10],
    });
    expect(prepare({ codeMode: {}, toolSearch: {} }, compact)).toStrictEqual({
      codeModePolicy: false,
      codeMode: false,
      toolSearch: false,
      limits: [8, 20],
    });
    expect(
      prepare(
        { codeMode: false, toolSearch: { searchDefaultLimit: 4, maxSearchLimit: 6 } },
        compact,
      ),
    ).toStrictEqual({
      codeModePolicy: false,
      codeMode: false,
      toolSearch: true,
      limits: [4, 6],
    });
  });

  it("prepares an explicit utility completion with its selected model and profile", async () => {
    const result = await prepareUtilityCompletionForAgent({
      cfg: {
        agents: {
          defaults: { model: "openai/gpt-5.4", utilityModel: "anthropic/claude-haiku-5-5" },
        },
      },
      agentId: "main",
      useUtilityModel: true,
      preferredProfile: "anthropic:parity-fixture",
      manifestPlugins: [],
    });

    expect(result).toMatchObject({
      provider: "anthropic",
      model: "claude-haiku-5-5",
      authProfileId: "anthropic:parity-fixture",
      outputTextPolicy: "strict-visible",
      thinkLevel: "off",
    });
    expect(result).not.toHaveProperty("agentHarnessRuntimeOverride");
  });
});
