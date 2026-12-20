import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it } from "vitest";
import { legacyConfigRules, normalizeCompatibilityConfig } from "./doctor-contract-api.js";

describe("google doctor contract adaptive migration", () => {
  it("preserves prior Interactions high behavior on default google and server defaults on Vertex, Gemini CLI, and explicit GenerateContent", () => {
    const cfg: OpenClawConfig = {
      agents: {
        defaults: {
          models: {
            "google/gemini-4-neon": { params: { thinking: "adaptive" } },
            "google/gemini-4-hydrogen": { params: { thinking: "adaptive" } },
            "google/gemini-helium": { params: { thinking: "adaptive" } },
            "google/gemini-4-helium": { params: { thinking: "adaptive" } },
            "google/gemini-4-carbon": { params: { thinking: "adaptive" } },
            "google/gemini-3.5-flash-lite": { params: { thinking: "adaptive" } },
            "google/gemini-3.1-pro-preview": { params: { thinking: "adaptive" } },
            "google/gemini-3-flash-preview": { params: { thinking: "adaptive" } },
            "google/gemma-4-26b-a4b-it": { params: { thinking: "adaptive" } },
            "google-vertex/gemini-4-neon": { params: { thinking: "adaptive" } },
            "google-vertex/gemini-4-carbon": { params: { thinking: "adaptive" } },
            "google-vertex/gemini-3.5-flash-lite": { params: { thinking: "adaptive" } },
            "google-gemini-cli/gemini-3.8-flash": { params: { thinking: "adaptive" } },
            "google/gemini-2.5-flash": { params: { thinking: "adaptive" } },
            "google/gemini-2.5-pro": { params: { thinking: "adaptive" } },
            "anthropic/claude-opus-4-7": { params: { thinking: "adaptive" } },
          },
        },
      },
    };

    expect(legacyConfigRules[0]?.match(cfg.agents)).toBe(true);
    const result = normalizeCompatibilityConfig({ cfg });
    expect(result.changes).toHaveLength(13);
    const models = result.config.agents?.defaults?.models;
    expect(models?.["google/gemini-4-neon"]?.params?.thinking).toBe("high");
    expect(models?.["google/gemini-4-hydrogen"]?.params?.thinking).toBe("high");
    expect(models?.["google/gemini-helium"]?.params?.thinking).toBe("high");
    expect(models?.["google/gemini-4-helium"]?.params?.thinking).toBe("high");
    expect(models?.["google/gemini-4-carbon"]?.params?.thinking).toBe("high");
    expect(models?.["google/gemini-3.5-flash-lite"]?.params?.thinking).toBe("high");
    expect(models?.["google/gemini-3.1-pro-preview"]?.params?.thinking).toBe("high");
    expect(models?.["google/gemini-3-flash-preview"]?.params?.thinking).toBe("high");
    expect(models?.["google/gemma-4-26b-a4b-it"]?.params?.thinking).toBe("high");
    expect(models?.["google-vertex/gemini-4-neon"]?.params?.thinking).toBe("high");
    expect(models?.["google-vertex/gemini-4-carbon"]?.params?.thinking).toBe("medium");
    expect(models?.["google-vertex/gemini-3.5-flash-lite"]?.params?.thinking).toBe("minimal");
    expect(models?.["google-gemini-cli/gemini-3.8-flash"]?.params?.thinking).toBe("medium");
    expect(models?.["google/gemini-2.5-flash"]?.params?.thinking).toBe("adaptive");
    expect(models?.["google/gemini-2.5-pro"]?.params?.thinking).toBe("adaptive");
    expect(models?.["anthropic/claude-opus-4-7"]?.params?.thinking).toBe("adaptive");

    expect(legacyConfigRules[0]?.match(result.config.agents)).toBe(false);
    expect(normalizeCompatibilityConfig({ cfg: result.config }).changes).toEqual([]);
  });

  it("uses GenerateContent server defaults when google provider opts into google-generative-ai or custom baseUrl", () => {
    const cfg: OpenClawConfig = {
      models: {
        providers: {
          google: {
            baseUrl: "https://proxy.example/v1beta",
            api: "google-generative-ai",
            models: [],
          },
        },
      },
      agents: {
        defaults: {
          models: {
            "google/gemini-4-carbon": { params: { thinking: "adaptive" } },
            "google/gemini-3.5-flash-lite": { params: { thinking: "adaptive" } },
            "google/gemini-4-neon": { params: { thinking: "adaptive" } },
          },
        },
      },
    };

    const result = normalizeCompatibilityConfig({ cfg });
    const models = result.config.agents?.defaults?.models;
    expect(models?.["google/gemini-4-carbon"]?.params?.thinking).toBe("medium");
    expect(models?.["google/gemini-3.5-flash-lite"]?.params?.thinking).toBe("minimal");
    expect(models?.["google/gemini-4-neon"]?.params?.thinking).toBe("high");
  });

  it("preserves unaffected models when migrating agent thinkingDefault", () => {
    const cfgWithGlobalAdaptive: OpenClawConfig = {
      agents: {
        defaults: {
          model: { primary: "google/gemini-4-neon" },
          thinkingDefault: "adaptive",
        },
        entries: {
          claude: {
            model: "anthropic/claude-opus-4-7",
            thinkingDefault: "adaptive",
          },
          flash25: {
            model: "google/gemini-2.5-flash",
            thinkingDefault: "adaptive",
          },
          lite: {
            model: "google-vertex/gemini-3.5-flash-lite",
            thinkingDefault: "adaptive",
          },
          inheritedVertex: {
            model: "google-vertex/gemini-4-neon",
          },
        },
      },
    };

    expect(legacyConfigRules[0]?.match(cfgWithGlobalAdaptive.agents)).toBe(true);
    const result = normalizeCompatibilityConfig({ cfg: cfgWithGlobalAdaptive });
    expect(result.config.agents?.defaults?.thinkingDefault).toBe("adaptive");
    expect(result.config.agents?.defaults?.models?.["google/gemini-4-neon"]?.params?.thinking).toBe(
      "high",
    );
    expect(
      result.config.agents?.defaults?.models?.["google-vertex/gemini-4-neon"]?.params?.thinking,
    ).toBe("high");
    expect(result.config.agents?.entries?.claude?.thinkingDefault).toBe("adaptive");
    expect(result.config.agents?.entries?.flash25?.thinkingDefault).toBe("adaptive");
    expect(result.config.agents?.entries?.lite?.thinkingDefault).toBeUndefined();
    expect(
      result.config.agents?.entries?.lite?.models?.["google-vertex/gemini-3.5-flash-lite"]?.params
        ?.thinking,
    ).toBe("minimal");
    expect(legacyConfigRules[0]?.match(result.config.agents)).toBe(false);
    expect(normalizeCompatibilityConfig({ cfg: result.config }).changes).toEqual([]);

    const cfgWithoutGlobalAdaptive: OpenClawConfig = {
      agents: {
        defaults: {
          model: {
            primary: "google-vertex/gemini-3.5-flash-lite",
            fallbacks: ["anthropic/claude-opus-4-7"],
          },
        },
        entries: {
          unconstrained: {
            model: "google-vertex/gemini-3.5-flash-lite",
            thinkingDefault: "adaptive",
          },
          claudePrimaryWithGoogleAllow: {
            model: "anthropic/claude-opus-4-7",
            thinkingDefault: "adaptive",
            modelPolicy: {
              allow: ["google-vertex/gemini-3.5-flash-lite"],
            },
          },
          wildcardAllow: {
            model: { primary: "google-vertex/gemini-4-carbon", fallbacks: [] },
            thinkingDefault: "adaptive",
            modelPolicy: {
              allow: ["google-vertex/gemini-4-*"],
            },
          },
          inheritedClaudeFallback: {
            model: "google-vertex/gemini-3.5-flash-lite",
            thinkingDefault: "adaptive",
            modelPolicy: {
              allow: ["google-vertex/gemini-3.5-flash-lite"],
            },
          },
          allowlistScoped: {
            model: { primary: "google-vertex/gemini-3.5-flash-lite", fallbacks: [] },
            thinkingDefault: "adaptive",
            modelPolicy: {
              allow: ["google-vertex/gemini-3.5-flash-lite"],
            },
          },
        },
      },
    };
    const scopedResult = normalizeCompatibilityConfig({ cfg: cfgWithoutGlobalAdaptive });
    expect(scopedResult.config.agents?.entries?.unconstrained?.thinkingDefault).toBe("adaptive");
    expect(scopedResult.config.agents?.entries?.claudePrimaryWithGoogleAllow?.thinkingDefault).toBe(
      "adaptive",
    );
    expect(scopedResult.config.agents?.entries?.wildcardAllow?.thinkingDefault).toBe("adaptive");
    expect(scopedResult.config.agents?.entries?.inheritedClaudeFallback?.thinkingDefault).toBe(
      "adaptive",
    );
    expect(scopedResult.config.agents?.entries?.allowlistScoped?.thinkingDefault).toBe("minimal");
    expect(legacyConfigRules[0]?.match(scopedResult.config.agents)).toBe(false);

    const cfgWithoutAnyPrimary: OpenClawConfig = {
      agents: {
        entries: {
          implicitBuiltInDefault: {
            thinkingDefault: "adaptive",
            modelPolicy: {
              allow: ["google-vertex/gemini-3.5-flash-lite"],
            },
          },
        },
      },
    };
    expect(legacyConfigRules[0]?.match(cfgWithoutAnyPrimary.agents)).toBe(false);
    expect(normalizeCompatibilityConfig({ cfg: cfgWithoutAnyPrimary }).changes).toEqual([]);
  });

  it("handles auto alias, model aliases, latest aliases, and fallbacks while keeping non-Google untouched", () => {
    const cfg: OpenClawConfig = {
      agents: {
        defaults: {
          model: {
            primary: "neon",
            fallbacks: [
              "google/gemini-pro-latest",
              "google/gemini-flash-latest",
              "google-vertex/gemini-4-argon",
              "google/gemini-2.5-pro",
            ],
          },
          thinkingDefault: "auto" as never,
          models: {
            "google/gemini-4-neon": { alias: "neon" },
            "google-vertex/gemini-4-argon": { params: { thinking: "auto" } },
          },
        },
        entries: {
          aliasAgent: {
            model: "neon",
            thinkingDefault: "auto" as never,
          },
        },
      },
    };

    expect(legacyConfigRules[0]?.match(cfg.agents)).toBe(true);
    const result = normalizeCompatibilityConfig({ cfg });
    const models = result.config.agents?.defaults?.models;
    expect(models?.["google/gemini-4-neon"]?.params?.thinking).toBe("high");
    expect(models?.["google/gemini-pro-latest"]?.params?.thinking).toBe("high");
    expect(models?.["google/gemini-flash-latest"]?.params?.thinking).toBe("high");
    expect(models?.["google-vertex/gemini-4-argon"]?.params?.thinking).toBe("medium");
    expect(models?.["google/gemini-2.5-pro"]).toBeUndefined();
    expect(result.config.agents?.entries?.aliasAgent?.thinkingDefault).toBeUndefined();
    expect(
      result.config.agents?.entries?.aliasAgent?.models?.["google/gemini-4-neon"]?.params?.thinking,
    ).toBe("high");
    expect(legacyConfigRules[0]?.match(result.config.agents)).toBe(false);
    expect(normalizeCompatibilityConfig({ cfg: result.config }).changes).toEqual([]);
  });
});
