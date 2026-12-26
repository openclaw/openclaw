import { afterEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../../test-utils/openclaw-test-state.js";
import { repairGoogleAdaptiveConfig } from "./google-adaptive-config-repair.js";

const states: OpenClawTestState[] = [];

describe("google adaptive config migration", () => {
  afterEach(async () => {
    for (const state of states.splice(0)) {
      await state.cleanup();
    }
  });

  async function makeEnv() {
    const state = await createOpenClawTestState({
      layout: "home",
      prefix: "openclaw-google-adaptive-cfg-",
    });
    states.push(state);
    state.applyEnv();
    return state.env;
  }

  it("preserves prior Interactions high behavior on default google and server defaults on Vertex, Gemini CLI, and custom baseUrl", async () => {
    const env = await makeEnv();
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

    const result = await repairGoogleAdaptiveConfig(cfg, { env });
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

    expect((await repairGoogleAdaptiveConfig(result.config, { env })).changes).toEqual([]);
  });

  it("uses GenerateContent server defaults when google provider opts into custom proxy baseUrl", async () => {
    const env = await makeEnv();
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

    const result = await repairGoogleAdaptiveConfig(cfg, { env });
    const models = result.config.agents?.defaults?.models;
    expect(models?.["google/gemini-4-carbon"]?.params?.thinking).toBe("medium");
    expect(models?.["google/gemini-3.5-flash-lite"]?.params?.thinking).toBe("minimal");
    expect(models?.["google/gemini-4-neon"]?.params?.thinking).toBe("high");
  });

  it("preserves prior lowered high effort on OpenAI-compatible Google routes", async () => {
    const env = await makeEnv();
    const cfg: OpenClawConfig = {
      models: {
        providers: {
          google: {
            baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
            api: "openai-completions",
            models: [],
          },
        },
      },
      agents: {
        defaults: {
          models: {
            "google/gemini-4-carbon": { params: { thinking: "adaptive" } },
            "google/gemini-3.5-flash-lite": { params: { thinking: "adaptive" } },
          },
        },
      },
    };

    const result = await repairGoogleAdaptiveConfig(cfg, { env });
    const models = result.config.agents?.defaults?.models;
    expect(models?.["google/gemini-4-carbon"]?.params?.thinking).toBe("high");
    expect(models?.["google/gemini-3.5-flash-lite"]?.params?.thinking).toBe("high");
    expect((await repairGoogleAdaptiveConfig(result.config, { env })).changes).toEqual([]);
  });

  it("uses GenerateContent for official google-generative-ai when only GEMINI_API_KEY env auth is configured", async () => {
    const apiKeyEnv = { ...(await makeEnv()), GEMINI_API_KEY: "test-api-key" };
    const officialGenerateContentCfg: OpenClawConfig = {
      models: {
        providers: {
          google: {
            baseUrl: "https://generativelanguage.googleapis.com/v1beta",
            api: "google-generative-ai",
            models: [],
          },
        },
      },
      agents: {
        defaults: {
          models: {
            "google/gemini-3.5-flash-lite": { params: { thinking: "adaptive" } },
            "google/gemini-4-carbon": { params: { thinking: "adaptive" } },
          },
        },
      },
    };

    const apiKeyResult = await repairGoogleAdaptiveConfig(officialGenerateContentCfg, {
      env: apiKeyEnv,
    });
    expect(
      apiKeyResult.config.agents?.defaults?.models?.["google/gemini-3.5-flash-lite"]?.params
        ?.thinking,
    ).toBe("minimal");
    expect(
      apiKeyResult.config.agents?.defaults?.models?.["google/gemini-4-carbon"]?.params?.thinking,
    ).toBe("medium");
  });

  it("preserves unaffected models and validates full effective agent scope when migrating agent thinkingDefault", async () => {
    const env = await makeEnv();
    const cfgWithGlobalAdaptive: OpenClawConfig = {
      agents: {
        defaults: {
          model: { primary: "google/gemini-4-neon" },
          thinkingDefault: "adaptive",
          models: {
            "google/gemini-4-carbon": { params: { thinking: "low" } },
          },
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
          inheritedFixedLow: {
            model: "google/gemini-4-carbon",
          },
        },
      },
    };

    const result = await repairGoogleAdaptiveConfig(cfgWithGlobalAdaptive, { env });
    expect(result.config.agents?.defaults?.thinkingDefault).toBe("adaptive");
    expect(result.config.agents?.defaults?.models?.["google/gemini-4-neon"]?.params?.thinking).toBe(
      "high",
    );
    expect(
      result.config.agents?.defaults?.models?.["google/gemini-4-carbon"]?.params?.thinking,
    ).toBe("low");
    expect(
      result.config.agents?.defaults?.models?.["google-vertex/gemini-4-neon"]?.params?.thinking,
    ).toBe("high");
    expect(result.config.agents?.entries?.inheritedFixedLow?.models).toBeUndefined();
    expect(result.config.agents?.entries?.claude?.thinkingDefault).toBeUndefined();
    expect(
      result.config.agents?.entries?.claude?.models?.["google/gemini-4-carbon"]?.params?.thinking,
    ).toBe("high");
    expect(result.config.agents?.entries?.flash25?.thinkingDefault).toBeUndefined();
    expect(result.config.agents?.entries?.lite?.thinkingDefault).toBeUndefined();
    expect(
      result.config.agents?.entries?.lite?.models?.["google-vertex/gemini-3.5-flash-lite"]?.params
        ?.thinking,
    ).toBe("minimal");
    expect((await repairGoogleAdaptiveConfig(result.config, { env })).changes).toEqual([]);

    const cfgWithOnlyNonRemovedModels: OpenClawConfig = {
      agents: {
        defaults: {
          model: { primary: "anthropic/claude-opus-4-7" },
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
        },
      },
    };
    const untouchedResult = await repairGoogleAdaptiveConfig(cfgWithOnlyNonRemovedModels, { env });
    expect(untouchedResult.changes).toEqual([]);
    expect(untouchedResult.config.agents?.entries?.claude?.thinkingDefault).toBe("adaptive");
    expect(untouchedResult.config.agents?.entries?.flash25?.thinkingDefault).toBe("adaptive");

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
    const scopedResult = await repairGoogleAdaptiveConfig(cfgWithoutGlobalAdaptive, { env });
    expect(scopedResult.config.agents?.entries?.unconstrained?.thinkingDefault).toBe("adaptive");
    expect(scopedResult.config.agents?.entries?.claudePrimaryWithGoogleAllow?.thinkingDefault).toBe(
      "adaptive",
    );
    expect(scopedResult.config.agents?.entries?.wildcardAllow?.thinkingDefault).toBe("adaptive");
    expect(scopedResult.config.agents?.entries?.inheritedClaudeFallback?.thinkingDefault).toBe(
      "adaptive",
    );
    expect(scopedResult.config.agents?.entries?.allowlistScoped?.thinkingDefault).toBe("minimal");
    expect((await repairGoogleAdaptiveConfig(scopedResult.config, { env })).changes).toEqual([]);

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
    expect((await repairGoogleAdaptiveConfig(cfgWithoutAnyPrimary, { env })).changes).toEqual([]);
  });

  it("handles auto alias, model aliases, latest aliases, and fallbacks while keeping non-Google untouched", async () => {
    const env = await makeEnv();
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

    const result = await repairGoogleAdaptiveConfig(cfg, { env });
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
    expect((await repairGoogleAdaptiveConfig(result.config, { env })).changes).toEqual([]);
  });
});
