import { expect, it } from "vitest";
import {
  findModelByNativeAlias,
  findModelCatalogEntry,
  findModelInCatalog,
  resolvePreparedModelThinkingCompat,
} from "./model-catalog-lookup.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";

const upper: ModelCatalogEntry = { provider: "custom", id: "Reader", name: "Uppercase reader" };
const lower: ModelCatalogEntry = { provider: "custom", id: "reader", name: "Lowercase reader" };

it("prefers exact identity when models differ only by case", () => {
  const catalog = [upper, lower];
  for (const entry of catalog) {
    expect(findModelInCatalog(catalog, " Custom ", ` ${entry.id} `)).toBe(entry);
    expect(findModelCatalogEntry(catalog, { modelId: ` ${entry.id} ` })).toBe(entry);
  }
  expect(findModelInCatalog(catalog, "custom", "READER")).toBeUndefined();
  expect(findModelCatalogEntry(catalog, { modelId: "READER" })).toBeUndefined();
});

it("finds nothing for a session without a model instead of loading provider policy", () => {
  expect(findModelInCatalog([upper], "", "")).toBeUndefined();
  expect(findModelInCatalog([upper], "custom", " ")).toBeUndefined();
});

it("prefers a literal catalog row over provider equivalence", () => {
  const rows = [
    { provider: "arcee", id: "arcee-ai/trinity-large-thinking" },
    { provider: "arcee", id: "trinity-large-thinking" },
  ];
  for (const row of rows) {
    expect(findModelInCatalog(rows, row.provider, row.id)).toBe(row);
  }
});

it("keeps unique case-insensitive SDK matches and providerless ambiguity", () => {
  const other = { ...lower, provider: "other" };
  expect(findModelInCatalog([upper], "CUSTOM", " reader ")).toBe(upper);
  expect(findModelCatalogEntry([upper], { modelId: " reader " })).toBe(upper);
  expect(findModelInCatalog([upper, other], "custom", "reader")).toBe(upper);
  expect(findModelInCatalog([upper, other], "missing", "Reader")).toBeUndefined();
  expect(findModelCatalogEntry([upper, other], { modelId: "Reader" })).toBe(upper);
  expect(findModelCatalogEntry([upper, other], { modelId: "READER" })).toBeUndefined();
  expect(findModelCatalogEntry([lower, other], { modelId: "reader" })).toBeUndefined();
  expect(
    findModelInCatalog([{ ...upper, id: "team/Reader" }], "custom/team", "Reader"),
  ).toBeUndefined();
});

it("retains the first exact qualified row without resolving providerless duplicates", () => {
  const duplicate = { ...upper, name: "Another route" };
  expect(findModelInCatalog([upper, duplicate], "custom", "Reader")).toBe(upper);
  expect(findModelCatalogEntry([upper, duplicate], { modelId: "Reader" })).toBeUndefined();
  expect(findModelCatalogEntry([upper], { modelId: " " })).toBeUndefined();
});

it("uses provider-owned canonical aliases without applying them to other providers", () => {
  const canonical = { provider: "openai", id: "gpt-5.4", name: "GPT-5.4" };
  const unrelated = { ...canonical, provider: "custom" };
  expect(findModelInCatalog([unrelated, canonical], "openai", "gpt-5.4-codex")).toBe(canonical);
  const modelId = "gpt-5.4-codex";
  expect(findModelCatalogEntry([unrelated, canonical], { modelId })).toBe(canonical);
  expect(findModelInCatalog([unrelated], "custom", "gpt-5.4-codex")).toBeUndefined();
});
it.each([
  ["nullable route", null, ["none", "max"], ["max"], false],
  ["unknown enabled tiers", ["none", "low"], null, ["none"], false],
  ["absent overlay", ["none", "high"], undefined, undefined, false],
  ["exact physical route", undefined, ["none", "high"], ["none", "high"], true],
] as const)("resolves disablement for %s", (_name, selected, prepared, expected, routeBound) => {
  const route = { api: "openai-responses", baseUrl: "https://reasoning.example/v1" } as const;
  const model = {
    provider: "reasoning-provider",
    id: "reasoning-model",
    ...route,
    compat: { supportedReasoningEfforts: selected },
  };
  const result = resolvePreparedModelThinkingCompat({
    model,
    agentRuntime: "native-harness",
    capability: {
      provider: model.provider,
      modelId: model.id,
      agentRuntime: "native-harness",
      ...(routeBound ? { route } : {}),
      compat: { thinkingFormat: "openai", supportedReasoningEfforts: prepared },
    },
  });

  expect(result).toEqual({ thinkingFormat: "openai", supportedReasoningEfforts: expected });
  expect({ ...model.compat, ...result }.supportedReasoningEfforts).toEqual(
    prepared === undefined ? selected : expected,
  );
});

it("prefers the runtime model's refreshed efforts for catalog-derived capabilities", () => {
  const route = { api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1" } as const;
  const model = {
    provider: "openrouter",
    id: "acme/effort-model",
    ...route,
    compat: { supportedReasoningEfforts: ["none", "low", "medium", "high"] },
  };
  const result = resolvePreparedModelThinkingCompat({
    model,
    agentRuntime: "native-harness",
    capability: {
      provider: model.provider,
      modelId: model.id,
      agentRuntime: "native-harness",
      route,
      catalogReasoningEfforts: true,
      compat: { supportedReasoningEfforts: ["xhigh", "high", "medium", "low"] },
    },
  });

  expect(result).toEqual({
    supportedReasoningEfforts: ["none", "low", "medium", "high"],
  });
});

it("keeps a cold runtime model's frozen efforts for catalog-derived capabilities", () => {
  const route = { api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1" } as const;
  const model = {
    provider: "openrouter",
    id: "acme/effort-model",
    ...route,
    compat: {},
  };
  const result = resolvePreparedModelThinkingCompat({
    model,
    agentRuntime: "native-harness",
    capability: {
      provider: model.provider,
      modelId: model.id,
      agentRuntime: "native-harness",
      route,
      catalogReasoningEfforts: true,
      compat: { supportedReasoningEfforts: ["xhigh", "high", "medium", "low"] },
    },
  });

  expect(result).toEqual({
    supportedReasoningEfforts: ["xhigh", "high", "medium", "low"],
  });
});

it("resolves a CLI-native alias only through the menu-published row", () => {
  const catalog = [
    { provider: "claude-cli", id: "claude-fable-5-1", params: { nativeModelAliases: ["fable"] } },
    { provider: "claude-cli", id: "claude-fable-5-2" },
    { provider: "anthropic", id: "claude-fable-5-2", params: { nativeModelAliases: ["fable"] } },
  ];
  expect(findModelByNativeAlias(catalog, "claude-cli", "fable")?.id).toBe("claude-fable-5-1");
  expect(findModelByNativeAlias(catalog, "claude-cli", "opus")).toBeUndefined();
  // Ambiguous menus resolve nothing rather than guessing.
  expect(
    findModelByNativeAlias(
      [...catalog, { provider: "claude-cli", id: "x", params: { nativeModelAliases: ["fable"] } }],
      "claude-cli",
      "fable",
    ),
  ).toBeUndefined();
});
