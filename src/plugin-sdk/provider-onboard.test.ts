import { assert, expect, it } from "vitest";
import { applyModelDefaults } from "../config/defaults.js";
import { hasDefaultedMaxTokens } from "../config/model-provider-rows.js";
import { projectLegacyRuntimeConfigWrite } from "../config/runtime-source-projection.js";
import { validateConfigObjectRaw } from "../config/validation-core.js";
import { buildCatalogModel } from "./provider-catalog.test-support.js";
import {
  applyOpencodeZenModelDefault,
  applyAgentDefaultMediaModel,
  applyProviderConfigWithDefaultModels,
  applyProviderConnectionConfig,
  createAliasOnlyPresetAppliers,
  OPENCODE_ZEN_DEFAULT_MODEL,
  type OpenClawConfig,
} from "./provider-onboard.js";

function withDefaults(defaults: NonNullable<OpenClawConfig["agents"]>["defaults"]): OpenClawConfig {
  return { agents: { defaults } };
}

it("applyAgentDefaultMediaModel preserves selected media defaults and the original config on no-op", () => {
  const cfg = withDefaults({ mediaModels: { image: { primary: "operator/image" } } });
  expect(applyAgentDefaultMediaModel(cfg, "image", "provider/image")).toBe(cfg);
  const next = applyAgentDefaultMediaModel(cfg, "video", "provider/video");
  expect(next.agents?.defaults?.mediaModels).toEqual({
    image: { primary: "operator/image" },
    video: { primary: "provider/video" },
  });
  expect(cfg.agents?.defaults?.mediaModels).toEqual({ image: { primary: "operator/image" } });
});
const modelRef = "example/default";
const appliers = createAliasOnlyPresetAppliers({ modelRef, alias: "Example" });

it("adds only the alias entry in provider-only mode", () => {
  const other = { "other/model": { alias: "Other" } };
  const cfg = {
    ...withDefaults({ models: structuredClone(other) }),
    models: { mode: "merge" as const, providers: {} },
  };
  const result = appliers.applyProviderConfig(cfg);
  expect(result.models).toBe(cfg.models);
  expect(result.agents?.defaults?.model).toBeUndefined();
  expect(result.agents?.defaults?.models).toEqual({
    ...other,
    [modelRef]: { alias: "Example" },
  });
});

it("preserves entry fields and alias while replacing the primary", () => {
  const entry = { alias: "Custom", params: { temperature: 0.2 } };
  const cfg = withDefaults({
    model: { primary: "old/model", fallbacks: ["fallback/model"] },
    models: { [modelRef]: structuredClone(entry) },
  });

  const result = appliers.applyConfig(cfg);

  expect(result.agents?.defaults?.model).toEqual({
    primary: modelRef,
    fallbacks: ["fallback/model"],
  });
  expect(result.agents?.defaults?.models?.[modelRef]).toEqual(entry);
});
it("applyOpencodeZenModelDefault no-ops when already the legacy default", () => {
  const cfg = withDefaults({ model: "opencode-zen/claude-opus-4-5" });
  expect(applyOpencodeZenModelDefault(cfg)).toEqual({ changed: false, next: cfg });
});

it("preserves fallbacks when setting primary", () => {
  const cfg = withDefaults({
    model: { primary: "anthropic/claude-opus-4-6", fallbacks: ["google/gemini-3-pro"] },
  });
  const applied = applyOpencodeZenModelDefault(cfg);
  expect(applied.changed).toBe(true);
  expect(applied.next.agents?.defaults?.model).toEqual({
    primary: OPENCODE_ZEN_DEFAULT_MODEL,
    fallbacks: ["google/gemini-3.1-pro-preview"],
  });
});

it("writes catalog model rows to config without their catalog family", () => {
  const row = buildCatalogModel("family-model", { name: "Family model", family: "moonshot" });
  const written = applyProviderConfigWithDefaultModels(
    { models: { mode: "replace" } },
    {
      agentModels: {},
      providerId: "family-host",
      api: "openai-completions",
      baseUrl: "https://family.example/v1",
      defaultModels: [row],
    },
  );
  const { family: _family, ...authored } = row;
  expect(written.models?.providers?.["family-host"]?.models).toEqual([authored]);
  const models = structuredClone(written.models);
  expect(validateConfigObjectRaw({ models }).ok).toBe(true);
  models!.providers!["family-host"]!.models[0]!.family = "moonshot";
  expect(validateConfigObjectRaw({ models }).ok).toBe(false);
});

it.each([
  { all: false, defaulted: true, materialized: false, limit: 32_768 },
  { all: true, defaulted: true, materialized: false, limit: 32_768 },
  { all: false, defaulted: false, materialized: false, limit: 32_768 },
  { all: false, defaulted: true, materialized: true, limit: undefined },
  { all: false, defaulted: false, materialized: true, limit: 32_768 },
  { all: false, defaulted: false, materialized: true, limit: 65_536 },
])(
  "keeps live catalog facts out of replace mode config ($all, defaulted: $defaulted, materialized: $materialized, limit: $limit)",
  ({ all, defaulted, materialized, limit }) => {
    const authored = buildCatalogModel("small", {
      maxTokens: limit ?? 32_768,
      ...(materialized ? { api: "openai-completions" as const } : {}),
    });
    const catalogRow = Object.freeze({
      ...authored,
      maxTokensDefaulted: defaulted,
      ...(all
        ? {
            parameterCount: 8_000_000_000,
            family: "local",
            inference: { chat: true },
            catalogReasoningEfforts: true,
          }
        : {}),
    });
    const source = validateConfigObjectRaw({
      models: {
        mode: "replace",
        providers: {
          "local-host": {
            api: "openai-completions",
            baseUrl: "http://localhost:8080/v1",
            models: [{ ...authored, maxTokens: limit }],
          },
        },
      },
    });
    assert(source.ok);
    const runtime = applyModelDefaults(source.config, { manifestRegistry: { plugins: [] } });
    const row = materialized ? runtime.models?.providers?.["local-host"]?.models[0] : catalogRow;
    assert(row);
    Object.freeze(row);
    const before = JSON.stringify(row);
    if (materialized) {
      expect(hasDefaultedMaxTokens(row)).toBe(defaulted);
      expect(row).not.toHaveProperty("maxTokensDefaulted");
    }
    const config = applyProviderConnectionConfig(
      materialized ? runtime : { models: { mode: "replace" } },
      {
        providerId: "local-host",
        api: "openai-completions",
        baseUrl: "http://localhost:8080/v1",
        catalogModels: [catalogRow],
      },
    );
    const { maxTokens: _maxTokens, ...withoutLimit } = authored;
    expect
      .soft(config.models?.providers?.["local-host"]?.models[0]?.maxTokens)
      .toBe(defaulted ? undefined : limit);
    expect
      .soft(config.models?.providers?.["local-host"]?.models)
      .toStrictEqual([defaulted ? withoutLimit : authored]);
    if (materialized) {
      const projected = projectLegacyRuntimeConfigWrite(config, runtime, source.config);
      expect(projected.models?.providers?.["local-host"]?.models[0]?.maxTokens).toBe(limit);
    }
    expect(validateConfigObjectRaw({ models: config.models }).ok).toBe(true);
    expect(
      validateConfigObjectRaw({
        models: {
          providers: { "local-host": { baseUrl: "http://localhost:8080/v1", models: [row] } },
        },
      }).ok,
    ).toBe(materialized);
    if (all) {
      expect(row.parameterCount).toBe(8_000_000_000);
    }
    expect(row.maxTokensDefaulted).toBe(materialized ? undefined : defaulted);
    expect(row.maxTokens).toBe(limit ?? 32_768);
    expect(JSON.stringify(row)).toBe(before);
  },
);

it.each([{ chat: false }, { chat: true, chatEvidence: "unlikely" }] as const)(
  "rejects a mixed catalog before erasing chat evidence %j",
  (inference) => {
    const config = { models: { mode: "replace" as const } };
    expect(() =>
      applyProviderConnectionConfig(config, {
        providerId: "local-host",
        api: "openai-completions",
        baseUrl: "http://localhost:8080/v1",
        catalogModels: [buildCatalogModel("chat"), buildCatalogModel("other", { inference })],
      }),
    ).toThrow("Cannot seed local-host/other");
    expect(config.models).toStrictEqual({ mode: "replace" });
  },
);
