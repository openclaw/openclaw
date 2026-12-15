import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { generateModelProfileModules } from "../../scripts/generate-model-profile-base.mjs";

const root = path.resolve(import.meta.dirname, "../..");

it("reproduces every checked-in profile and defaults module byte for byte", async () => {
  const outputs = await generateModelProfileModules();
  const files = globSync(
    [
      "src/agents/model-profiles/*.generated.ts",
      "src/plugins/provider-manifest-defaults.generated.ts",
      "extensions/*/model-profiles/defaults.generated.ts",
    ],
    { cwd: root },
  );
  expect([...outputs.keys()].toSorted()).toEqual(
    files.map((file) => file.split(path.sep).join("/")).toSorted(),
  );
  for (const [file, content] of outputs) {
    expect(content, file).toBe(readFileSync(path.join(root, file), "utf8"));
  }
});

function generateInterleavedDefaults(opusModel = "claude-opus-5-5") {
  return generateModelProfileModules([
    [
      "ANTHROPIC_SONNET_55",
      "extensions/anthropic/model-profiles/sonnet-5-5.yml",
      { provider: "anthropic", model: "claude-sonnet-5-5" },
    ],
    [
      "DEEPSEEK_V4_FLASH",
      "extensions/deepseek/model-profiles/v4-flash.yml",
      { provider: "deepseek", model: "deepseek-v4-flash" },
    ],
    [
      "ANTHROPIC_OPUS_55",
      "extensions/anthropic/model-profiles/opus-5-5.yml",
      { provider: "anthropic", model: opusModel },
    ],
  ]);
}

it("keeps declaration order in the shared manifest table and each plugin's defaults", async () => {
  const outputs = await generateInterleavedDefaults();
  expect(outputs.get("src/plugins/provider-manifest-defaults.generated.ts")).toContain(
    `export const PROVIDER_MANIFEST_MODEL_DEFAULTS = [
  {
    profileId: "openclaw/anthropic-sonnet-5-5",
    pluginId: "anthropic",
    providerCatalogEntry: "./provider-discovery.ts",
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    defaultThinkingLevel: "high",
  },
  {
    profileId: "openclaw/deepseek-v4-flash",
    pluginId: "deepseek",
    providerCatalogEntry: "./provider-discovery.ts",
    provider: "deepseek",
    model: "deepseek-v4-flash",
    defaultThinkingLevel: "high",
  },
  {
    profileId: "openclaw/anthropic-opus-5-5",
    pluginId: "anthropic",
    providerCatalogEntry: "./provider-discovery.ts",
    provider: "anthropic",
    model: "claude-opus-5-5",
    defaultThinkingLevel: "medium",
  },
] as const;`,
  );
  expect(outputs.get("extensions/anthropic/model-profiles/defaults.generated.ts")).toContain(
    `export const ANTHROPIC_MODEL_DEFAULTS = [
  { id: "claude-sonnet-5-5", compat: { defaultThinkingLevel: "high" } },
  { id: "claude-opus-5-5", compat: { defaultThinkingLevel: "medium" } },
] as const;`,
  );
  expect(outputs.get("extensions/deepseek/model-profiles/defaults.generated.ts")).toContain(
    `export const DEEPSEEK_MODEL_DEFAULTS = [
  { id: "deepseek-v4-flash", compat: { defaultThinkingLevel: "high" } },
] as const;`,
  );
});

it("rejects distinct profiles targeting the same plugin output and model", async () => {
  await expect(generateInterleavedDefaults("claude-sonnet-5-5")).rejects.toThrow(
    "Duplicate manifest default for claude-sonnet-5-5 in extensions/anthropic/model-profiles/defaults.generated.ts",
  );
});

it("rejects a default for a model absent from the owning manifest", async () => {
  const source = "extensions/deepseek/model-profiles/v4-flash.yml";
  await expect(
    generateModelProfileModules([
      ["DEEPSEEK_V4_FLASH", source, { provider: "deepseek", model: "unknown" }],
    ]),
  ).rejects.toThrow("Invalid profile-to-manifest default association: " + source);
});
