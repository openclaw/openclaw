import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveGatewayStartupPluginPlanFromRegistry } from "./gateway-startup-plugin-plan.js";
import { createInstalledPluginIndexFixture } from "./gateway-startup.test-helpers.js";
import type { PluginManifestRegistry } from "./manifest-registry.js";
import { loadPluginManifest } from "./manifest.js";
import { createPluginManifestRecordFixture } from "./plugin-metadata.test-support.js";
import type { PluginOrigin } from "./plugin-origin.types.js";

function loadBundledManifest(pluginId: string) {
  const result = loadPluginManifest(
    fileURLToPath(new URL(`../../extensions/${pluginId}/`, import.meta.url)),
  );
  if (!result.ok) {
    throw new Error(result.error);
  }
  return result.manifest;
}
const llmmanManifest = loadBundledManifest("llmman");

const EXTERNAL_ORIGINS: PluginOrigin[] = ["global", "workspace", "config"];

function registry(): PluginManifestRegistry {
  return {
    plugins: [
      ...EXTERNAL_ORIGINS.map((origin) =>
        createPluginManifestRecordFixture({
          id: `installed-${origin}`,
          rootDir: `/fixture/installed-${origin}`,
          source: `/fixture/installed-${origin}/index.ts`,
          origin,
          providers: ["acme"],
          activation: { onStartup: false, onProviders: ["acme"] },
          enabledByDefault: true,
        }),
      ),
      createPluginManifestRecordFixture({
        rootDir: "/fixture/llmman",
        source: "/fixture/llmman/index.ts",
        ...llmmanManifest,
      }),
      createPluginManifestRecordFixture({
        id: "other",
        rootDir: "/fixture/other",
        source: "/fixture/other/index.ts",
        providers: ["other"],
        activation: { onStartup: false },
        enabledByDefault: true,
      }),
    ],
    diagnostics: [],
  };
}

function startupPluginIds(config: OpenClawConfig): string[] {
  const manifestRegistry = registry();
  return [
    ...resolveGatewayStartupPluginPlanFromRegistry({
      config,
      env: {},
      index: createInstalledPluginIndexFixture(manifestRegistry),
      manifestRegistry,
    }).pluginIds,
  ];
}

const savedAccount = (id: string, provider: string): OpenClawConfig => ({
  auth: { profiles: { [id]: { provider, mode: "api_key" } } },
});

describe("bundled llmman startup activation", () => {
  it.each<{ name: string; config: OpenClawConfig; expected: string[] }>([
    { name: "nothing is configured", config: {}, expected: [] },
    {
      name: "only another provider has a saved account",
      config: savedAccount("openai:manual", "openai"),
      expected: [],
    },
    {
      name: "only another provider has a connection block",
      config: {
        models: { providers: { other: { baseUrl: "http://127.0.0.1:1/v1", models: [] } } },
      },
      expected: [],
    },
    {
      name: "only another provider's model is selected",
      config: { agents: { defaults: { model: "openai/gpt-5" } } },
      expected: [],
    },
    {
      name: "an account was saved from Models without any other llmman setting",
      config: savedAccount("llmman:manual", "llmman"),
      expected: ["llmman"],
    },
    {
      name: "the saved account was renamed",
      config: savedAccount("lab-server", "llmman"),
      expected: ["llmman"],
    },
    {
      name: "the saved account names the provider in other letters",
      config: savedAccount("llmman:manual", " LLMMAN "),
      expected: ["llmman"],
    },
    {
      name: "a connection block exists",
      config: {
        models: { providers: { llmman: { baseUrl: "http://127.0.0.1:17434/v1", models: [] } } },
      },
      expected: ["llmman"],
    },
    {
      name: "the default agent model is an llmman model",
      config: { agents: { defaults: { model: "llmman/qwen3" } } },
      expected: ["llmman"],
    },
    {
      name: "an llmman model is in the model allowlist",
      config: { agents: { defaults: { models: { "llmman/qwen3": {} } } } },
      expected: ["llmman"],
    },
    {
      name: "the plugin entry is disabled and an account is saved",
      config: {
        ...savedAccount("llmman:manual", "llmman"),
        plugins: { entries: { llmman: { enabled: false } } },
      },
      expected: [],
    },
    {
      name: "the plugin entry is disabled and a connection block exists",
      config: {
        models: { providers: { llmman: { baseUrl: "http://127.0.0.1:17434/v1", models: [] } } },
        plugins: { entries: { llmman: { enabled: false } } },
      },
      expected: [],
    },
    {
      name: "the plugin is denied and an account is saved",
      config: { ...savedAccount("llmman:manual", "llmman"), plugins: { deny: ["llmman"] } },
      expected: [],
    },
    {
      name: "an allowlist leaves the plugin out and an account is saved",
      config: { ...savedAccount("llmman:manual", "llmman"), plugins: { allow: ["other"] } },
      expected: [],
    },
    {
      name: "an allowlist names the plugin and an account is saved",
      config: { ...savedAccount("llmman:manual", "llmman"), plugins: { allow: ["llmman"] } },
      expected: ["llmman"],
    },
    {
      name: "plugins are turned off and an account is saved",
      config: { ...savedAccount("llmman:manual", "llmman"), plugins: { enabled: false } },
      expected: [],
    },
  ])("starts the plugin only when $name", ({ config, expected }) => {
    expect(startupPluginIds(config)).toEqual(expected);
  });

  it("does not start a plugin that has no provider activation hint when an account is saved", () => {
    expect(startupPluginIds(savedAccount("other:manual", "other"))).toEqual([]);
  });
});

describe("installed plugins that declare activation.onProviders", () => {
  const acmeAccount = savedAccount("acme:manual", "acme");
  const acmeBlock: OpenClawConfig = {
    models: { providers: { acme: { baseUrl: "http://127.0.0.1:1/v1", models: [] } } },
  };
  const enabledEverywhere: OpenClawConfig["plugins"] = {
    entries: Object.fromEntries(
      EXTERNAL_ORIGINS.map((origin) => [`installed-${origin}`, { enabled: true }]),
    ),
  };

  it.each([
    ["a saved account", acmeAccount],
    ["a connection block", acmeBlock],
    ["a saved account and an explicit enable", { ...acmeAccount, plugins: enabledEverywhere }],
    ["a connection block and an explicit enable", { ...acmeBlock, plugins: enabledEverywhere }],
  ] satisfies Array<[string, OpenClawConfig]>)(
    "keeps them out of Gateway startup with %s for their provider",
    (_name, config) => {
      expect(startupPluginIds(config)).toEqual([]);
    },
  );

  it("still starts them when an agent model names the provider they own", () => {
    expect(
      startupPluginIds({
        agents: { defaults: { model: "acme/model-one" } },
        plugins: enabledEverywhere,
      }).toSorted(),
    ).toEqual(EXTERNAL_ORIGINS.map((origin) => `installed-${origin}`).toSorted());
  });

  it("starts only the bundled plugin when both kinds match the same saved account", () => {
    expect(startupPluginIds(savedAccount("llmman:manual", "llmman"))).toEqual(["llmman"]);
  });
});
