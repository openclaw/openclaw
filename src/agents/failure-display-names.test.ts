import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { setCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata.test-support.js";
import { resolveInstalledPluginIndexPolicyHash } from "../plugins/installed-plugin-index-policy.js";
import { loadPluginManifest } from "../plugins/manifest.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { resolveFailureDisplayNames } from "./failure-display-names.js";
import { configForProviders, modelDefinition } from "./model-auth.fixtures.test-support.js";

const EXTENSIONS_DIR = fileURLToPath(new URL("../../extensions", import.meta.url));

/** The shipped manifest, so the test fails if a provider stops declaring its names. */
function bundledManifest(id: string) {
  const loaded = loadPluginManifest(path.join(EXTENSIONS_DIR, id), false);
  if (!loaded.ok) {
    throw new Error(loaded.error);
  }
  return loaded.manifest;
}

function publishBundledSnapshot(config: OpenClawConfig, ids = ["openai", "anthropic"]) {
  setCurrentPluginMetadataSnapshot(
    createPluginMetadataSnapshotFixture(
      {
        plugins: ids.map((id) => {
          const { providers, providerNames, modelCatalog, providerAuthChoices } =
            bundledManifest(id);
          return {
            id,
            origin: "bundled",
            enabledByDefault: true,
            providers,
            providerNames,
            modelCatalog,
            providerAuthChoices,
          };
        }),
      },
      resolveInstalledPluginIndexPolicyHash(config),
    ),
    { config },
  );
}

/** A catalog row whose manifest name differs from its id. */
function namedBundledModel(pluginId: string) {
  const model = bundledManifest(pluginId).modelCatalog?.providers?.[pluginId]?.models.find(
    (row) => row.name && row.name !== row.id,
  );
  if (!model?.name) {
    throw new Error(`${pluginId} manifest has no named model`);
  }
  return { id: model.id, name: model.name };
}

describe("resolveFailureDisplayNames", () => {
  beforeEach(clearPluginMetadataLifecycleCaches);
  afterEach(() => setCurrentPluginMetadataSnapshot(undefined));

  it("names bundled providers and models from their manifests", () => {
    const cfg: OpenClawConfig = {};
    publishBundledSnapshot(cfg);
    const openai = namedBundledModel("openai");
    const claude = namedBundledModel("anthropic");

    expect(resolveFailureDisplayNames({ cfg, provider: "openai", model: openai.id })).toEqual({
      provider: "OpenAI",
      model: openai.name,
    });
    expect(resolveFailureDisplayNames({ cfg, provider: "anthropic", model: claude.id })).toEqual({
      provider: "Anthropic",
      model: claude.name,
    });
  });

  it("does not borrow the bundled model name for a replaced catalog or a custom endpoint", () => {
    const { id } = namedBundledModel("openai");
    for (const cfg of [
      { models: { mode: "replace", providers: {} } },
      configForProviders({ openai: { baseUrl: "https://custom.example/v1", models: [] } }),
    ] satisfies OpenClawConfig[]) {
      publishBundledSnapshot(cfg, ["openai"]);
      expect(resolveFailureDisplayNames({ cfg, provider: "openai", model: id })).toEqual({
        provider: "OpenAI",
      });
    }
  });

  it("names a routed model with its router, once", () => {
    const cfg: OpenClawConfig = {};
    publishBundledSnapshot(cfg, ["clawrouter", "venice"]);

    for (const [pluginId, router] of [
      ["clawrouter", "ClawRouter"],
      ["venice", "Venice"],
    ] as const) {
      const routed = namedBundledModel(pluginId);
      const names = resolveFailureDisplayNames({ cfg, provider: pluginId, model: routed.id });
      expect(names).toEqual({ provider: router, model: routed.name });
    }
  });

  it("leaves ids without an authored name undefined", () => {
    const cfg: OpenClawConfig = {};
    publishBundledSnapshot(cfg);

    for (const provider of ["unknown-provider", "MiXeD-Private-Route"]) {
      expect(resolveFailureDisplayNames({ cfg, provider, model: "unknown-model" })).toEqual({});
    }
    expect(resolveFailureDisplayNames({ cfg, provider: "openai", model: "unknown-model" })).toEqual(
      { provider: "OpenAI" },
    );
    expect(resolveFailureDisplayNames({ cfg })).toEqual({});
  });

  it("names configured providers and models, and not a model named by its id", () => {
    const cfg: OpenClawConfig = configForProviders({
      acme: {
        baseUrl: "https://acme.example/v1",
        name: "Acme AI",
        models: [modelDefinition("acme-large", { name: "Acme Large" })],
      },
      ollama: {
        baseUrl: "http://127.0.0.1:11434",
        models: [modelDefinition("qwen3:8b")],
      },
    });
    publishBundledSnapshot(cfg);

    expect(resolveFailureDisplayNames({ cfg, provider: "acme", model: "acme-large" })).toEqual({
      provider: "Acme AI",
      model: "Acme Large",
    });
    expect(resolveFailureDisplayNames({ cfg, provider: "ollama", model: "qwen3:8b" })).toEqual({
      provider: "Ollama",
    });
  });

  it("does not start plugin discovery when no snapshot is published", () => {
    const cfg: OpenClawConfig = configForProviders({
      acme: {
        baseUrl: "https://acme.example/v1",
        name: "Acme AI",
        models: [modelDefinition("acme-large", { name: "Acme Large" })],
      },
    });

    expect(
      resolveFailureDisplayNames({
        cfg,
        provider: "openai",
        model: namedBundledModel("openai").id,
      }),
    ).toEqual({ provider: "OpenAI" });
    expect(resolveFailureDisplayNames({ cfg, provider: "acme", model: "acme-large" })).toEqual({
      provider: "Acme AI",
      model: "Acme Large",
    });
  });

  it("returns no names when a name owner throws", () => {
    const cfg: OpenClawConfig = {
      get models(): never {
        throw new Error("config read failed");
      },
    };

    expect(resolveFailureDisplayNames({ cfg, provider: "openai", model: "gpt-5.5" })).toEqual({});
  });
});
