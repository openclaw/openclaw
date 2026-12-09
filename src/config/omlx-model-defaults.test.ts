import { assert, describe, expect, it } from "vitest";
import { materializeConfiguredProviderCatalogModels } from "../agents/models-config.providers.catalog.js";
import { buildOpenAICompatibleLiveModels } from "../plugin-sdk/provider-catalog-live-normalize.internal.js";
import { applyModelDefaults } from "./defaults.js";
import { projectOmlxModelDefaults } from "./omlx-model-defaults.js";
import { cloneConfigWithResolutionFacts } from "./resolution-facts.js";
import { captureRuntimeConfigWithSource } from "./runtime-config-capture-state.js";
import type { OpenClawConfig } from "./types.openclaw.js";
import { ModelsConfigSchema } from "./zod-schema.core.js";

function read(id = "oMLX", mode: "replace" | "merge" = "merge", cap?: number) {
  const models = ModelsConfigSchema.parse({
    mode,
    providers: {
      [id]: {
        baseUrl: "http://localhost:8000/v1",
        ...(cap ? { maxTokens: cap } : {}),
        models: [
          { id: "one", name: "One", input: ["text"] },
          { id: "one", name: "Later", reasoning: false },
          { id: "one-v2", name: "Two", maxTokens: 777 },
        ],
      },
    },
  });
  // The config IO's source view precedes the defaults required by runtime config types.
  const source = { models } as OpenClawConfig;
  const runtime = applyModelDefaults(source);
  const clone = captureRuntimeConfigWithSource(cloneConfigWithResolutionFacts(runtime), source);
  const provider = clone.models?.providers?.[id];
  assert(provider);
  return { provider, projected: projectOmlxModelDefaults(id, provider, mode !== "replace") };
}

describe("oMLX authored listing overrides", () => {
  it("preserves exact duplicate fields, keeps siblings independent and never changes runtime rows", () => {
    const { provider, projected } = read();
    const [one, two] = projected.models;
    expect(one).toMatchObject({ id: "one", input: ["text"], reasoning: false });
    expect(one).not.toHaveProperty("maxTokens");
    expect(two).toMatchObject({ id: "one-v2", maxTokens: 777 });
    expect(two).not.toHaveProperty("reasoning");
    expect(two).not.toHaveProperty("input");
    expect(provider.models[0]?.maxTokens).toBeGreaterThan(0);
    expect(provider.models[1]?.input).toEqual(["text"]);
  });
  it("retains an authored provider limit", () => {
    expect(read("omlx", "merge", 900).projected.models[0]?.maxTokens).toBe(900);
  });
  it.each([
    ["omlx", "replace"],
    ["google", "merge"],
  ] as const)("leaves %s %s models unchanged", (id, mode) => {
    const { provider, projected } = read(id, mode);
    expect(projected).toBe(provider);
  });
});

const endpoint = "http://127.0.0.1:8000/v1";
const api = "openai-completions";

function selectListed(source: unknown, modelId: string) {
  const models = ModelsConfigSchema.parse({ mode: "merge", providers: { omlx: source } });
  // SAFETY: materialize the parsed source with the same defaults used by config reads.
  const config = applyModelDefaults({ models } as OpenClawConfig, {
    manifestRegistry: { plugins: [] },
  });
  const provider = materializeConfiguredProviderCatalogModels(config.models?.providers, {
    useListing: config.models?.mode !== "replace",
  })?.omlx;
  assert(provider);
  return buildOpenAICompatibleLiveModels(
    [
      {
        id: modelId,
        input_modalities: ["text", "image"],
        reasoning: true,
        max_output_tokens: 2048,
      },
    ],
    { ...provider, api },
    undefined,
    undefined,
    "configured",
  )[0];
}

describe("oMLX exact-row listing precedence", () => {
  it("uses the listing with an implicit provider API and an explicit matching row API", () => {
    for (const provider of [{}, { api }]) {
      expect(
        selectListed(
          { ...provider, baseUrl: endpoint, models: [{ id: "m", name: "m", api }] },
          "m",
        ),
      ).toMatchObject({ input: ["text", "image"], reasoning: true, maxTokens: 2048 });
    }
  });
  it("uses the selected alias row without letting a losing alias override the canonical row", () => {
    const alias = { id: "google/gemini-3-pro-preview", name: "alias" };
    const canonical = { id: "google/gemini-3.1-pro-preview", name: "canonical" };
    for (const models of [[alias], [canonical], [{ ...alias, reasoning: false }, canonical]]) {
      expect(selectListed({ api, baseUrl: endpoint, models }, canonical.id)).toMatchObject({
        id: canonical.id,
        input: ["text", "image"],
        reasoning: true,
        maxTokens: 2048,
      });
    }
  });
  it("uses a raw provider cap on an exact row without overriding a model pin", () => {
    const definition = { id: "m", name: "M" };
    for (const maxTokens of [undefined, 777]) {
      // SAFETY: exercise sparse model input before runtime config defaulting.
      const model = { ...definition, maxTokens } as NonNullable<
        NonNullable<OpenClawConfig["models"]>["providers"]
      >[string]["models"][number];
      expect(
        buildOpenAICompatibleLiveModels(
          [{ id: "m", max_output_tokens: 2048 }],
          {
            api,
            baseUrl: endpoint,
            maxTokens: 900,
            models: [model],
          },
          undefined,
          undefined,
          "configured",
        )[0]?.maxTokens,
      ).toBe(maxTokens ?? 900);
    }
  });
  it("keeps the explicit inventory complete when a replace config reuses merge-mode rows", () => {
    const provider = read("omlx").provider;
    const rows = materializeConfiguredProviderCatalogModels(
      { omlx: provider },
      { useListing: false },
    )?.omlx?.models;
    expect(rows).toEqual(read("omlx", "replace").provider.models);
    expect(rows).toEqual(provider.models);
  });
});
