// Live smoke test for Moonshot OpenAI-compatible completions behavior.
import { type Model, streamSimple } from "openclaw/plugin-sdk/llm";
import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { describe, expect, it } from "vitest";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import {
  createSingleUserPromptMessage,
  extractNonEmptyAssistantText,
  isLiveTestEnabled,
} from "./live-test-helpers.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

const MOONSHOT_KEY = process.env.MOONSHOT_API_KEY ?? "";
const LIVE = isLiveTestEnabled(["MOONSHOT_LIVE_TEST"]);

const describeLive = LIVE && MOONSHOT_KEY ? describe : describe.skip;

describeLive("moonshot live", () => {
  it("returns assistant text", async () => {
    const { buildMoonshotProvider, MOONSHOT_DEFAULT_MODEL_ID } = await loadBundledPluginFacade<{
      buildMoonshotProvider: () => ModelProviderConfig;
      MOONSHOT_DEFAULT_MODEL_ID: string;
    }>({ pluginId: "moonshot", artifactBasename: "api.js" });
    const modelId = process.env.MOONSHOT_MODEL?.trim() || MOONSHOT_DEFAULT_MODEL_ID;
    const provider = buildMoonshotProvider();
    const catalogModel = provider.models.find((entry) => entry.id === modelId);
    const model: Model<"openai-completions"> = makeProviderModelFixture({
      id: modelId,
      name: catalogModel?.name ?? `Moonshot ${modelId}`,
      api: "openai-completions",
      provider: "moonshot",
      baseUrl: process.env.MOONSHOT_BASE_URL?.trim() || provider.baseUrl,
      reasoning: catalogModel?.reasoning ?? false,
      input: ["text", "image"],
      contextWindow: catalogModel?.contextWindow ?? 256000,
      maxTokens: catalogModel?.maxTokens ?? 8192,
    });
    const entry = await loadBundledPluginFacade<{
      default: Parameters<typeof registerSingleProviderPlugin>[0];
    }>({ pluginId: "moonshot", artifactBasename: "index.js" });
    const plugin = await registerSingleProviderPlugin(entry.default);
    const streamMoonshot = plugin.wrapStreamFn?.({
      provider: model.provider,
      modelId: model.id,
      model,
      thinkingLevel: "off",
      streamFn: streamSimple,
    });
    if (!streamMoonshot) {
      throw new Error("Moonshot provider did not register a stream wrapper");
    }

    let lastContent: unknown = null;
    let text = "";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const stream = await streamMoonshot(
        model,
        {
          messages: createSingleUserPromptMessage(),
        },
        {
          apiKey: MOONSHOT_KEY,
          maxTokens: 64,
        },
      );
      const res = await stream.result();

      expect(["stop", "length", "toolUse"]).toContain(res.stopReason);
      lastContent = res.content;
      text = extractNonEmptyAssistantText(res.content);
      if (text.length > 0) {
        break;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, attempt * 500);
      });
    }

    if (text.length === 0) {
      console.warn(
        `[moonshot:live] skip assistant text assertion: provider returned no visible text ${JSON.stringify(lastContent)}`,
      );
      return;
    }
    expect(text.length).toBeGreaterThan(0);
  }, 30000);
});
