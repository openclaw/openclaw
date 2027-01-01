import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "../../packages/ai/src/utils/system-prompt-cache-boundary.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { buildAgentRuntimePlan } from "./runtime-plan/build.js";
import { buildAgentSystemPrompt } from "./system-prompt.js";
import { resolveAgentToolSurfacePlan } from "./tool-surface-model-plan.js";
import { prepareUtilityCompletionForAgent } from "./utility-completion.js";

const behaviorBytes = "6a9e3320e15d6d58960e695dc21aae290a69a7af0301d18de3cbd2e371cb8800";
const friendlyBytes = "422408d5a57f46c94354f8cdc86e2ea2ca562179e8ba430985709bac29738ba3";
const digest = (text: string | undefined) =>
  text === undefined ? undefined : createHash("sha256").update(text, "utf8").digest("hex");

const renderedBehaviorMarker = "<persona_latch>";
const renderedStyleMarker = "Warm, collaborative, quietly supportive teammate.";

function readRenderedProviderBlocks(stable: string, style?: string, behavior?: string) {
  const styleIndex = stable.indexOf(style ?? renderedStyleMarker);
  const behaviorIndex = stable.indexOf(behavior ?? renderedBehaviorMarker);
  return {
    style: styleIndex >= 0,
    behavior: behaviorIndex >= 0,
    ordered: styleIndex < behaviorIndex || behaviorIndex === -1,
  };
}

function preparedToolSettings(
  tools?: OpenClawConfig["tools"],
  model?: Parameters<typeof resolveAgentToolSurfacePlan>[0]["model"],
) {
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
}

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
    extra: [true, "low"],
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
    extra: [true, "low"],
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
    extra: [undefined, undefined],
  },
  {
    name: "Venice GPT-5.6 Sol",
    provider: "venice",
    modelId: "openai-gpt-56-sol",
    api: "openai-completions",
    baseUrl: "https://api.venice.ai/api/v1",
    runtime: "openclaw",
    authMode: "api-key",
    authRequirement: "api-key",
    personality: "off",
    behavior: behaviorBytes,
    style: friendlyBytes,
    extra: [undefined, undefined],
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
    extra: [true, "low"],
  },
  {
    name: "ClawRouter GPT-5",
    provider: "clawrouter",
    modelId: "openai/gpt-5.5",
    api: "openai-responses",
    baseUrl: "https://clawrouter.openclaw.ai/v1",
    runtime: "openclaw",
    authMode: "api-key",
    authRequirement: "api-key",
    personality: "off",
    behavior: behaviorBytes,
    style: friendlyBytes,
    extra: [undefined, "low"],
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
    const defaults = plan.transport.extraParams;
    expect([defaults.parallel_tool_calls, defaults.text_verbosity]).toStrictEqual(row.extra);
    expect(
      plan.transport.resolveExtraParams({
        extraParamsOverride: { parallel_tool_calls: false, text_verbosity: "high" },
      }),
    ).toMatchObject({ parallel_tool_calls: false, text_verbosity: "high" });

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
    const [stable = "", dynamic] = render("fixture-node-1");
    const [nextStable, nextDynamic] = render("fixture-node-2");
    expect(dynamic).toContain("fixture-node-1");
    expect(nextDynamic).toContain("fixture-node-2");
    expect(nextStable).toBe(stable);
    expect(stable).toContain("Before finishing, check each deliverable against the request");
    expect(readRenderedProviderBlocks(stable, style, behavior)).toStrictEqual({
      style: row.style !== undefined,
      behavior: row.behavior !== undefined,
      ordered: true,
    });
    expect(dynamic).not.toContain(renderedBehaviorMarker);
    expect(dynamic).not.toContain(renderedStyleMarker);
  });

  it("keeps tool defaults sensitive to absence, model preference, and explicit settings", () => {
    const compact = { toolSearchMode: "tools", compat: { codeMode: "preferred" } } as const;
    expect(preparedToolSettings()).toStrictEqual({
      codeModePolicy: "auto",
      codeMode: false,
      toolSearch: true,
      limits: [8, 20],
    });
    expect(preparedToolSettings(undefined, compact)).toStrictEqual({
      codeModePolicy: "auto",
      codeMode: true,
      toolSearch: false,
      limits: [5, 10],
    });
    expect(preparedToolSettings({ codeMode: {}, toolSearch: {} }, compact)).toStrictEqual({
      codeModePolicy: false,
      codeMode: false,
      toolSearch: false,
      limits: [8, 20],
    });
    expect(
      preparedToolSettings(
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
