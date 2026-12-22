import { resolveAgentModelPrimaryValue } from "openclaw/plugin-sdk/provider-onboard";
import { describe, expect, it } from "vitest";
import { applyKimiCodeConfig, KIMI_CODING_MODEL_REF, KIMI_MODEL_REF } from "./onboard.js";

describe("kimi coding onboard", () => {
  it("keeps the historical Kimi model ref alias pointed at the coding default", () => {
    expect(KIMI_MODEL_REF).toBe("kimi/kimi-for-coding");
    expect(KIMI_CODING_MODEL_REF).toBe(KIMI_MODEL_REF);
  });

  it("adds the Kimi coding provider defaults in replace mode", () => {
    const cfg = applyKimiCodeConfig({ models: { mode: "replace" } });
    const provider = cfg.models?.providers?.kimi;

    expect(provider).toEqual({
      api: "anthropic-messages",
      baseUrl: "https://api.kimi.com/coding/",
      models: [
        {
          id: "kimi-for-coding",
          name: "Kimi K2.8 Preview",
          reasoning: true,
          thinkingLevelMap: {
            off: null,
            minimal: "low",
            low: "low",
            medium: "high",
            high: "high",
            xhigh: "max",
            max: "max",
          },
          input: ["text", "image"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 1_048_576,
          maxTokens: 32768,
          compat: {
            supportedReasoningEfforts: ["low", "high", "max"],
            defaultThinkingLevel: "high",
            adaptiveThinking: true,
            thinkingRequired: true,
          },
        },
      ],
    });
    expect(cfg.agents?.defaults?.models?.[KIMI_MODEL_REF]?.alias).toBe("Kimi");
  });

  it("leaves ordinary catalogs runtime-owned", () => {
    const cfg = applyKimiCodeConfig({});

    expect(cfg.models?.providers?.kimi?.models).toEqual([]);
    expect(cfg.agents?.defaults?.models?.[KIMI_MODEL_REF]).toEqual({ alias: "Kimi" });
    expect(applyKimiCodeConfig(cfg)).toEqual(cfg);
  });

  it("sets the agent primary model when applying the full Kimi coding preset", () => {
    const cfg = applyKimiCodeConfig({});

    expect(resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model)).toBe(KIMI_MODEL_REF);
  });
});
