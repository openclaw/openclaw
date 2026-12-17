import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { expect, it } from "vitest";
import { OPENAI_IMAGE_MODELS } from "./image-generation-models.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };

it("repairs retired image selections once without losing fallbacks or profile pins", async () => {
  expect(manifest).toMatchObject({ doctorContract: { configRepair: true } });
  const { normalizeCompatibilityConfig } = await import("./doctor-contract-api.js");
  const image = {
    primary: "openai/gpt-image-1",
    fallbacks: ["other/gpt-image-1", "openai/gpt-image-1-mini@openai:work"],
  };
  const cfg: OpenClawConfig = { agents: { defaults: { mediaModels: { image } } } };
  const { config, changes } = normalizeCompatibilityConfig({ cfg });
  expect(config.agents?.defaults?.mediaModels?.image).toEqual({
    primary: "openai/gpt-image-2",
    fallbacks: ["other/gpt-image-1", "openai/gpt-image-2@openai:work"],
  });
  expect(changes).toHaveLength(2);
  expect(image.primary).toBe("openai/gpt-image-1");
  expect(normalizeCompatibilityConfig({ cfg: config }).config).toBe(config);
  expect(OPENAI_IMAGE_MODELS).toContain("gpt-image-1");
  expect(OPENAI_IMAGE_MODELS).toContain("gpt-image-1-mini");
});

it("leaves custom image endpoints unchanged", async () => {
  const { normalizeCompatibilityConfig } = await import("./doctor-contract-api.js");
  const cfg: OpenClawConfig = {
    agents: { defaults: { mediaModels: { image: "gpt-image-1" } } },
    models: { providers: { openai: { baseUrl: "https://images.example/v1", models: [] } } },
  };
  expect(normalizeCompatibilityConfig({ cfg }).config).toBe(cfg);
});

it.each(["openai/gpt-image-1", "gpt-image-2"])("preserves a custom route for %s", async (id) => {
  const { normalizeCompatibilityConfig } = await import("./doctor-contract-api.js");
  const cfg: OpenClawConfig = {
    agents: { defaults: { mediaModels: { image: "openai/gpt-image-1@openai:work" } } },
    models: {
      providers: {
        openai: {
          baseUrl: "https://api.openai.com/v1",
          models: [
            {
              id,
              name: id,
              baseUrl: "https://images.example/v1",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              maxTokens: 4096,
            },
          ],
        },
      },
    },
  };
  const result = normalizeCompatibilityConfig({ cfg });
  expect(result.config).toBe(cfg);
  expect(result.changes).toEqual([]);
});

it.each([
  ["https://api.openai.com/v1///", "openai/gpt-image-2@openai:work"],
  ["https://api.openai.com./v1", "gpt-image-1-mini@openai:work"],
])("uses the image provider's route identity for %s", async (baseUrl, expected) => {
  const { normalizeCompatibilityConfig } = await import("./doctor-contract-api.js");
  const cfg: OpenClawConfig = {
    agents: { defaults: { mediaModels: { image: "gpt-image-1-mini@openai:work" } } },
    models: { providers: { openai: { baseUrl, models: [] } } },
  };
  expect(normalizeCompatibilityConfig({ cfg }).config.agents?.defaults?.mediaModels?.image).toBe(
    expected,
  );
});
